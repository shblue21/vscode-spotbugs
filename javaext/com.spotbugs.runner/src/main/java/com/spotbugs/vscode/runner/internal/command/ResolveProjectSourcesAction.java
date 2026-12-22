package com.spotbugs.vscode.runner.internal.command;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

import org.eclipse.core.resources.IFile;
import org.eclipse.core.resources.IProject;
import org.eclipse.core.resources.IWorkspaceRoot;
import org.eclipse.core.runtime.IPath;
import org.eclipse.jdt.core.IClasspathEntry;
import org.eclipse.jdt.core.IJavaProject;
import org.eclipse.jdt.ls.core.internal.ProjectUtils;
import org.eclipse.jdt.ls.core.internal.commands.ProjectCommand;

import com.google.gson.JsonElement;
import com.google.gson.JsonParser;
import com.spotbugs.vscode.runner.api.CommandResponse;
import com.spotbugs.vscode.runner.internal.SourcePathPolicy;

/** Resolve reported paths across Java projects, including linked source folders. */
public final class ResolveProjectSourcesAction extends AbstractCommandAction {
    @Override
    public String id() {
        return "java.spotbugs.resolveProjectSources";
    }

    @Override
    protected String cancellationErrorCode() {
        return "ANALYSIS_CANCELLED";
    }

    @Override
    protected CommandResponse run(ActionContext context) throws Exception {
        Object target = context.get(0);
        boolean workspaceLookup = target instanceof List<?>;
        Set<String> uris = workspaceLookup
                ? parseProjectUris((List<?>) target)
                : Set.of(context.requireStringArg(0, "projectUri"));
        Set<String> paths = parsePaths(context.requireStringArg(1, "sourcePaths"));
        boolean runtimeOnly = isRuntimeOnly(context);

        Map<String, String> resolved = new LinkedHashMap<>();
        if (paths.isEmpty() || uris.isEmpty()) return CommandResponse.success(List.of(resolved), null);

        // Workspace lookups may include unmanaged folders even when test sources are allowed.
        boolean allowLinkedFolder = workspaceLookup || runtimeOnly;
        List<ProjectSources> projects = loadProjectSources(uris, allowLinkedFolder, context);
        for (String path : paths) {
            context.checkCanceled(cancellationErrorCode());
            Path match = findUniqueSource(projects, path, runtimeOnly, context);
            if (match != null) resolved.put(path, match.toString());
        }
        return CommandResponse.success(List.of(resolved), null);
    }

    static Set<String> parseProjectUris(List<?> values) throws CommandActionException {
        // Stable traversal keeps the returned path consistent for aliases of the same file.
        Set<String> uris = new TreeSet<>();
        for (Object item : values) {
            if (!(item instanceof String) || ((String) item).isBlank()) {
                throw new CommandActionException("INVALID_ARGUMENT", "Expected project URI strings");
            }
            uris.add((String) item);
        }
        return uris;
    }

    private List<ProjectSources> loadProjectSources(Set<String> uris, boolean allowLinkedFolder,
            ActionContext context) throws Exception {
        List<ProjectSources> projects = new ArrayList<>();
        for (String uri : uris) {
            context.checkCanceled(cancellationErrorCode());
            IJavaProject javaProject = ProjectCommand.getJavaProjectFromUri(uri);
            IProject project = javaProject.getProject();
            Path unmanagedRoot = validateProjectLocation(project, Path.of(URI.create(uri)), allowLinkedFolder);
            List<IPath> roots = new ArrayList<>();
            for (IClasspathEntry entry : javaProject.getRawClasspath()) {
                if (entry.getEntryKind() == IClasspathEntry.CPE_SOURCE) roots.add(entry.getPath());
            }
            projects.add(new ProjectSources(javaProject, project.getWorkspace().getRoot(), roots, unmanagedRoot));
        }
        return projects;
    }

    static boolean isRuntimeOnly(ActionContext context) throws CommandActionException {
        String scope = context.hasArg(2) ? context.requireStringArg(2, "scope") : "all";
        if ("all".equals(scope)) return false;
        if ("runtime".equals(scope)) return true;
        throw new CommandActionException("INVALID_ARGUMENT", "Expected source lookup scope 'all' or 'runtime'");
    }

    /** Returns null for managed projects, which can register external source folders. */
    private static Path validateProjectLocation(IProject project, Path requested, boolean allowLinkedFolder)
            throws IOException, CommandActionException {
        URI location = project.getLocationURI();
        if (location != null && Files.isSameFile(Path.of(location), requested)) return null;

        // JDT LS lists unmanaged folders by their linked workspace location.
        IPath folder = allowLinkedFolder ? ProjectUtils.getProjectRealFolder(project) : null;
        if (folder == null || !Files.isSameFile(folder.toFile().toPath(), requested)) {
            throw new CommandActionException("JAVA_PROJECT_METADATA_MISMATCH", "Unexpected Java project");
        }
        return requested.toRealPath();
    }

    static boolean isWithinSourceBoundary(Path source, Path unmanagedRoot) throws IOException {
        return unmanagedRoot == null || source.toRealPath().startsWith(unmanagedRoot);
    }

    Path findUniqueSource(List<ProjectSources> projects, String path, boolean runtimeOnly, ActionContext context)
            throws CommandActionException, IOException {
        Path match = null;
        boolean hasRuntimeSource = false;
        for (ProjectSources sources : projects) {
            boolean matchedInProject = false;
            for (IPath root : sources.roots) {
                context.checkCanceled(cancellationErrorCode());
                IFile file = sources.workspace.getFile(root.append(path));
                if (!file.exists()) continue;

                // A nested source root may own this file even when its parent excludes it.
                IClasspathEntry owner = sources.project.findContainingClasspathEntry(file);
                if (owner == null || !owner.getPath().equals(root)) continue;

                IPath fileLocation = file.getLocation();
                if (fileLocation == null) continue;
                Path candidate = fileLocation.toFile().toPath();
                if (!Files.isRegularFile(candidate)) continue;
                if (match != null && !Files.isSameFile(match, candidate)) return null;
                match = candidate;
                matchedInProject = true;
                if (runtimeOnly && !owner.isTest()) hasRuntimeSource = true;
            }
            if (matchedInProject && !isWithinSourceBoundary(match, sources.unmanagedRoot)) return null;
        }
        // Test sources participate in ambiguity even during runtime lookup.
        if (runtimeOnly && !hasRuntimeSource) return null;
        return match;
    }

    private static Set<String> parsePaths(String json) throws CommandActionException {
        Set<String> paths = new LinkedHashSet<>();
        try {
            for (JsonElement item : JsonParser.parseString(json).getAsJsonArray()) {
                if (!item.isJsonPrimitive() || !item.getAsJsonPrimitive().isString()) {
                    throw new IllegalArgumentException();
                }
                String path = SourcePathPolicy.relativeSourcePath(item.getAsString());
                if (path != null) paths.add(path);
            }
        } catch (RuntimeException error) {
            throw new CommandActionException("INVALID_ARGUMENT", "Expected an array of source paths");
        }
        return paths;
    }

    static final class ProjectSources {
        final IJavaProject project;
        final IWorkspaceRoot workspace;
        final List<IPath> roots;
        final Path unmanagedRoot;

        ProjectSources(IJavaProject project, IWorkspaceRoot workspace, List<IPath> roots, Path unmanagedRoot) {
            this.project = project;
            this.workspace = workspace;
            this.roots = roots;
            this.unmanagedRoot = unmanagedRoot;
        }
    }
}
