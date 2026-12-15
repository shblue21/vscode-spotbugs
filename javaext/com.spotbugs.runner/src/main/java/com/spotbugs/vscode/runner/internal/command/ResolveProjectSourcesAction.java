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
import org.eclipse.core.resources.IWorkspaceRoot;
import org.eclipse.core.runtime.IPath;
import org.eclipse.jdt.core.IClasspathEntry;
import org.eclipse.jdt.core.IJavaProject;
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
        Map<String, String> resolved = new LinkedHashMap<>();
        if (paths.isEmpty()) return CommandResponse.success(List.of(resolved), null);

        IJavaProject project = ProjectCommand.getJavaProjectFromUri(uri);
        URI location = project.getProject().getLocationURI();
        if (location == null || !Files.isSameFile(Path.of(location), Path.of(URI.create(uri)))) {
            throw new CommandActionException("JAVA_PROJECT_METADATA_MISMATCH", "Unexpected Java project");
        }

        IWorkspaceRoot workspace = project.getProject().getWorkspace().getRoot();
        List<IPath> roots = new ArrayList<>();
        for (IClasspathEntry entry : project.getRawClasspath()) {
            if (entry.getEntryKind() == IClasspathEntry.CPE_SOURCE) roots.add(entry.getPath());
        }
        for (String path : paths) {
            Path match = findUniqueSource(project, workspace, roots, path, context);
            if (match != null) resolved.put(path, match.toString());
        }
        return CommandResponse.success(List.of(resolved), null);
    }

    Path findUniqueSource(IJavaProject project, IWorkspaceRoot workspace, List<IPath> roots,
            String path, ActionContext context) throws CommandActionException, IOException {
        Path match = null;
        for (IPath root : roots) {
            context.checkCanceled(cancellationErrorCode());
            IFile file = workspace.getFile(root.append(path));
            if (!file.exists()) continue;

            // A nested source root may own this file even when its parent excludes it.
            IClasspathEntry owner = project.findContainingClasspathEntry(file);
            if (owner == null || !owner.getPath().equals(root)) continue;

            IPath fileLocation = file.getLocation();
            if (fileLocation == null) continue;
            Path candidate = fileLocation.toFile().toPath();
            if (!Files.isRegularFile(candidate)) continue;
            if (match != null && !Files.isSameFile(match, candidate)) {
                return null;
            }
            match = candidate;
        }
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
