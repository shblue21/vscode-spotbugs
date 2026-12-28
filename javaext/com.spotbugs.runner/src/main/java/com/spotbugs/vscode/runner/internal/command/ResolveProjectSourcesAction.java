package com.spotbugs.vscode.runner.internal.command;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.CancellationException;

import org.eclipse.core.resources.IFile;
import org.eclipse.core.resources.IProject;
import org.eclipse.core.resources.IWorkspaceRoot;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.OperationCanceledException;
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
        boolean runtimeOnly = isRuntimeOnly(context);

        boolean allowFallback = workspaceLookup && !runtimeOnly;
        Map<String, JarMethodCheck> paths = parsePaths(context.requireStringArg(1, "sourcePaths"), allowFallback);
        List<Path> fallbackRoots = parseFallbackRoots(context, 3, allowFallback);
        Set<Path> preferredRoots = Set.of();
        if (context.hasArg(4)) {
            preferredRoots = Set.copyOf(parseFallbackRoots(context, 4, allowFallback && uris.isEmpty()));
            if (!fallbackRoots.containsAll(preferredRoots)) {
                throw new CommandActionException("INVALID_ARGUMENT", "Unknown preferred fallback root");
            }
        }
        Map<String, String> resolved = new LinkedHashMap<>();
        if (paths.isEmpty()) return CommandResponse.success(List.of(resolved), null);

        // Workspace lookups may include unmanaged folders even when test sources are allowed.
        boolean allowLinkedFolder = workspaceLookup || runtimeOnly;
        List<ProjectSources> projects = loadProjectSources(uris, allowLinkedFolder, !fallbackRoots.isEmpty(), context);
        for (var request : paths.entrySet()) {
            context.checkCanceled(cancellationErrorCode());
            String path = request.getKey();
            Path match = findUniqueSource(projects, path, runtimeOnly, context, fallbackRoots, preferredRoots);
            if (match == null) continue;

            // A declaration can veto a unique match, never select a different candidate.
            JarMethodCheck check = request.getValue();
            try {
                if (check != null && check.conflictsWith(match, path, context.monitor())) continue;
            } catch (OperationCanceledException | CancellationException cancelled) {
                throw new CommandActionException(cancellationErrorCode(), "Analysis cancelled");
            }
            resolved.put(path, match.toString());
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

    private static List<Path> parseFallbackRoots(ActionContext context, int index, boolean allowed)
            throws CommandActionException {
        if (!context.hasArg(index)) return List.of();
        Object value = context.get(index);
        if (!allowed || !(value instanceof List<?>)) {
            throw new CommandActionException("INVALID_ARGUMENT", "Expected workspace fallback folders");
        }
        Set<String> uris = parseProjectUris((List<?>) value);
        try {
            List<Path> roots = new ArrayList<>();
            for (String uriString : uris) {
                URI uri = URI.create(uriString);
                if (!"file".equalsIgnoreCase(uri.getScheme())) throw new IllegalArgumentException();
                roots.add(Path.of(uri).normalize());
            }
            return roots;
        } catch (IllegalArgumentException error) {
            throw new CommandActionException("INVALID_ARGUMENT", "Expected file URIs for fallback folders");
        }
    }

    private List<ProjectSources> loadProjectSources(Set<String> uris, boolean allowLinkedFolder,
            boolean hasFallback, ActionContext context) throws Exception {
        List<ProjectSources> projects = new ArrayList<>();
        for (String uri : uris) {
            context.checkCanceled(cancellationErrorCode());
            IJavaProject javaProject = ProjectCommand.getJavaProjectFromUri(uri);
            IProject project = javaProject.getProject();
            Path requested = Path.of(URI.create(uri));
            Path unmanagedRoot = validateProjectLocation(project, requested, allowLinkedFolder);
            List<IPath> roots = new ArrayList<>();
            for (IClasspathEntry entry : javaProject.getRawClasspath()) {
                if (entry.getEntryKind() == IClasspathEntry.CPE_SOURCE) roots.add(entry.getPath());
            }
            Path fallbackExclusionRoot = unmanagedRoot;
            if (hasFallback && fallbackExclusionRoot == null) {
                fallbackExclusionRoot = requested.toRealPath();
            }
            projects.add(new ProjectSources(javaProject, project.getWorkspace().getRoot(), roots,
                    unmanagedRoot, fallbackExclusionRoot));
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

    Path findUniqueSource(List<ProjectSources> projects, String path, boolean runtimeOnly, ActionContext context,
            Path... fallbackRoots)
            throws CommandActionException, IOException {
        return findUniqueSource(projects, path, runtimeOnly, context, List.of(fallbackRoots), Set.of());
    }

    private Path findUniqueSource(List<ProjectSources> projects, String path, boolean runtimeOnly,
            ActionContext context, List<Path> fallbackRoots, Set<Path> preferredRoots)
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
        if (match != null) return match;

        // Only a JDT miss reaches here. Never retry an ambiguous or out-of-bounds match.
        Path preferredMatch = null;
        for (Path root : fallbackRoots) {
            context.checkCanceled(cancellationErrorCode());
            Path candidate = root.resolve(path);
            if (!Files.isRegularFile(candidate) || insideProject(root, candidate, projects)) continue;
            if (match != null && !Files.isSameFile(match, candidate)) return null;
            match = candidate;
            // Prefer a linkable alias only after every candidate has passed the identity check.
            if (preferredRoots.contains(root)) preferredMatch = candidate;
        }
        return preferredMatch != null ? preferredMatch : match;
    }

    private static boolean insideProject(Path fallbackRoot, Path candidate, List<ProjectSources> projects)
            throws IOException {
        if (projects.isEmpty()) return false;
        // Resolve the workspace alias before following any links within the relative path.
        Path candidateFromRealRoot = fallbackRoot.toRealPath().resolve(fallbackRoot.relativize(candidate));
        // A directory link can enter a project and a file link can point back out.
        Path realParent = candidate.getParent().toRealPath();
        Path realTarget = candidate.toRealPath();
        for (ProjectSources project : projects) {
            Path root = project.fallbackExclusionRoot;
            if (candidate.startsWith(root)
                    || candidateFromRealRoot.startsWith(root)
                    || realParent.startsWith(root)
                    || realTarget.startsWith(root)) {
                return true;
            }
        }
        return false;
    }

    private static Map<String, JarMethodCheck> parsePaths(String json, boolean allowChecks)
            throws CommandActionException {
        Map<String, JarMethodCheck> paths = new LinkedHashMap<>();
        try {
            for (JsonElement item : JsonParser.parseString(json).getAsJsonArray()) {
                JsonElement pathValue = item;
                JarMethodCheck check = null;
                if (allowChecks && item.isJsonObject()) {
                    var request = item.getAsJsonObject();
                    check = JarMethodCheck.parse(request);
                    pathValue = request.get("path");
                }
                if (pathValue == null || !pathValue.isJsonPrimitive()
                        || !pathValue.getAsJsonPrimitive().isString()) {
                    throw new IllegalArgumentException();
                }
                String path = SourcePathPolicy.relativeSourcePath(pathValue.getAsString());
                // A repeated path must not let one check suppress another finding.
                if (path != null) paths.put(path, paths.containsKey(path) ? null : check);
            }
        } catch (RuntimeException error) {
            throw new CommandActionException("INVALID_ARGUMENT", "Invalid source path request");
        }
        return paths;
    }

    static final class ProjectSources {
        final IJavaProject project;
        final IWorkspaceRoot workspace;
        final List<IPath> roots;
        final Path unmanagedRoot;
        final Path fallbackExclusionRoot;

        ProjectSources(IJavaProject project, IWorkspaceRoot workspace, List<IPath> roots,
                Path unmanagedRoot, Path fallbackExclusionRoot) {
            this.project = project;
            this.workspace = workspace;
            this.roots = roots;
            this.unmanagedRoot = unmanagedRoot;
            this.fallbackExclusionRoot = fallbackExclusionRoot;
        }
    }
}
