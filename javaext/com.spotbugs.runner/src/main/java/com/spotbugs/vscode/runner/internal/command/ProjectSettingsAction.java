package com.spotbugs.vscode.runner.internal.command;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CancellationException;
import java.util.function.Function;

import org.eclipse.core.resources.IContainer;
import org.eclipse.core.resources.IFolder;
import org.eclipse.core.resources.IProject;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.OperationCanceledException;
import org.eclipse.jdt.ls.core.internal.ProjectUtils;
import org.eclipse.jdt.ls.core.internal.commands.ProjectCommand;

import com.spotbugs.vscode.runner.api.CommandResponse;
import com.spotbugs.vscode.runner.internal.projectmodel.ProjectSettingsSnapshot;

/** Replaces the settings lookup; never performs a second binding or Gradle model lookup. */
public final class ProjectSettingsAction extends AbstractCommandAction {
    @FunctionalInterface
    interface SettingsReader {
        Object read(String uri) throws Exception;
    }

    private final SettingsReader reader;
    private final Function<String, String> linkedProjectLookup;

    public ProjectSettingsAction() {
        this(uri -> ProjectCommand.getProjectSettings(uri, List.of(
                ProjectCommand.SOURCE_PATHS, ProjectCommand.OUTPUT_PATH,
                "org.eclipse.jdt.ls.core.classpathEntries")));
    }

    ProjectSettingsAction(SettingsReader reader) {
        this(reader, ProjectSettingsAction::findLinkedProjectUri);
    }

    ProjectSettingsAction(SettingsReader reader, Function<String, String> linkedProjectLookup) {
        this.reader = reader;
        this.linkedProjectLookup = linkedProjectLookup;
    }

    @Override
    public String id() {
        return "java.spotbugs.project.settings";
    }

    @Override
    protected String cancellationErrorCode() {
        return "ANALYSIS_CANCELLED";
    }

    @Override
    protected CommandResponse run(ActionContext context) throws Exception {
        String uri = context.requireStringArg(0, "projectUri");
        boolean includeLinkedProject = shouldIncludeLinkedProject(context);
        try {
            Object settings = reader.read(uri);
            context.checkCanceled(cancellationErrorCode());
            String linkedProjectUri = includeLinkedProject && settings != null
                    ? linkedProjectLookup.apply(uri) : null;
            ProjectSettingsSnapshot snapshot = ProjectSettingsSnapshot.fromSettings(settings, linkedProjectUri);
            return snapshot == null
                    ? CommandResponse.error("JAVA_LS_PROJECT_SETTINGS_FAILED", "Java project settings returned no usable result.")
                    : CommandResponse.success(List.of(snapshot), null);
        } catch (CancellationException | OperationCanceledException cancelled) {
            throw new CommandActionException(cancellationErrorCode(), "Command cancelled");
        }
    }

    private static boolean shouldIncludeLinkedProject(ActionContext context) throws CommandActionException {
        if (!context.hasArg(1)) return false;
        Object value = context.get(1);
        if (!(value instanceof Boolean)) {
            throw new CommandActionException("INVALID_ARGUMENT", "Expected a boolean for includeLinkedProject");
        }
        return (Boolean) value;
    }

    private static String findLinkedProjectUri(String uri) {
        try {
            URI requestedUri = URI.create(uri);
            if (!"file".equalsIgnoreCase(requestedUri.getScheme())) return null;
            IContainer[] containers = ResourcesPlugin.getWorkspace().getRoot()
                    .findContainersForLocationURI(requestedUri);
            IProject owner = uniqueLinkedOwner(containers);
            if (owner == null) return null;

            URI projectLocation = owner.getLocationURI();
            Path requestedFolder = Path.of(requestedUri);
            if (projectLocation == null || Files.isSameFile(Path.of(projectLocation), requestedFolder)) {
                return null;
            }
            IPath workspaceFolder = ProjectUtils.getProjectRealFolder(owner);
            if (workspaceFolder == null || !Files.isSameFile(workspaceFolder.toFile().toPath(), requestedFolder)) {
                return null;
            }
            return projectLocation.toString();
        } catch (CancellationException cancelled) {
            throw cancelled;
        } catch (IOException | IllegalArgumentException | IllegalStateException | SecurityException e) {
            // Missing link evidence must not invalidate otherwise usable settings.
            return null;
        }
    }

    static IProject uniqueLinkedOwner(IContainer[] containers) {
        IProject owner = null;
        boolean hasLinkedFolder = false;
        for (IContainer container : containers) {
            IProject project = container.getProject();
            if (!project.isAccessible()) continue;
            // Check ownership before filtering links: JDT could have bound to either project.
            if (owner != null && !owner.equals(project)) return null;
            owner = project;
            if (container instanceof IFolder && container.isLinked()) hasLinkedFolder = true;
        }
        return hasLinkedFolder ? owner : null;
    }
}
