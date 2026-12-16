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

/** Resolve reported paths against one Java project, including linked source folders. */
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
        String uri = context.requireStringArg(0, "projectUri");
        Set<String> paths = parsePaths(context.requireStringArg(1, "sourcePaths"));
        boolean runtimeOnly = isRuntimeOnly(context);

        Map<String, String> resolved = new LinkedHashMap<>();
        if (paths.isEmpty()) return CommandResponse.success(List.of(resolved), null);

        IJavaProject javaProject = ProjectCommand.getJavaProjectFromUri(uri);
        IProject project = javaProject.getProject();
        Path unmanagedRoot = validateProjectLocation(project, Path.of(URI.create(uri)), runtimeOnly);

        IWorkspaceRoot workspace = project.getWorkspace().getRoot();
        List<IPath> roots = new ArrayList<>();
        for (IClasspathEntry entry : javaProject.getRawClasspath()) {
            if (entry.getEntryKind() == IClasspathEntry.CPE_SOURCE) roots.add(entry.getPath());
        }
        for (String path : paths) {
            Path match = findUniqueSource(javaProject, workspace, roots, path, runtimeOnly, context);
            if (match != null && isWithinSourceBoundary(match, unmanagedRoot)) {
                resolved.put(path, match.toString());
            }
        }
        return CommandResponse.success(List.of(resolved), null);
    }

    static boolean isRuntimeOnly(ActionContext context) throws CommandActionException {
        String scope = context.hasArg(2) ? context.requireStringArg(2, "scope") : "all";
        if ("all".equals(scope)) return false;
        if ("runtime".equals(scope)) return true;
        throw new CommandActionException("INVALID_ARGUMENT", "Expected source lookup scope 'all' or 'runtime'");
    }

    /** Returns null for managed projects, which can register external source folders. */
    private static Path validateProjectLocation(IProject project, Path requested, boolean runtimeOnly)
            throws IOException, CommandActionException {
        URI location = project.getLocationURI();
        if (location != null && Files.isSameFile(Path.of(location), requested)) return null;

        // JDT LS lists unmanaged folders by their linked workspace location.
        IPath folder = runtimeOnly ? ProjectUtils.getProjectRealFolder(project) : null;
        if (folder == null || !Files.isSameFile(folder.toFile().toPath(), requested)) {
            throw new CommandActionException("JAVA_PROJECT_METADATA_MISMATCH", "Unexpected Java project");
        }
        return requested.toRealPath();
    }

    static boolean isWithinSourceBoundary(Path source, Path unmanagedRoot) throws IOException {
        return unmanagedRoot == null || source.toRealPath().startsWith(unmanagedRoot);
    }

    Path findUniqueSource(IJavaProject javaProject, IWorkspaceRoot workspace, List<IPath> roots,
            String path, boolean runtimeOnly, ActionContext context) throws CommandActionException, IOException {
        Path match = null;
        List<IClasspathEntry> owners = new ArrayList<>();
        for (IPath root : roots) {
            context.checkCanceled(cancellationErrorCode());
            IFile file = workspace.getFile(root.append(path));
            if (!file.exists()) continue;

            // A nested source root may own this file even when its parent excludes it.
            IClasspathEntry owner = javaProject.findContainingClasspathEntry(file);
            if (owner == null || !owner.getPath().equals(root)) continue;

            IPath fileLocation = file.getLocation();
            if (fileLocation == null) continue;
            Path candidate = fileLocation.toFile().toPath();
            if (!Files.isRegularFile(candidate)) continue;
            if (match != null && !Files.isSameFile(match, candidate)) {
                return null;
            }
            match = candidate;
            owners.add(owner);
        }
        // A test source can make a runtime source ambiguous. Check scope only after resolving the file.
        if (runtimeOnly && owners.stream().allMatch(IClasspathEntry::isTest)) return null;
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
}
