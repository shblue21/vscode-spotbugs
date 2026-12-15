package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.lang.reflect.Proxy;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.function.BiFunction;
import java.util.function.Function;

import org.eclipse.core.resources.IFile;
import org.eclipse.core.resources.IWorkspaceRoot;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.NullProgressMonitor;
import org.eclipse.jdt.core.IClasspathEntry;
import org.eclipse.jdt.core.IJavaProject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.spotbugs.vscode.runner.DelegateCommandHandler;

public class ResolveProjectSourcesActionTest {
    private final DelegateCommandHandler handler = new DelegateCommandHandler();

    @Test
    public void ignoresUnsafePathsBeforeAccessingTheProject() {
        JsonObject response = execute("[\"../Other.java\", \"/outside.java\", \"a/../b.java\"]", false);
        assertEquals(0, response.getAsJsonArray("errors").size());
        assertTrue(response.getAsJsonArray("results").get(0).getAsJsonObject().entrySet().isEmpty());
    }

    @Test
    public void rejectsMalformedRequestsAndHonoursCancellation() {
        assertEquals("INVALID_ARGUMENT", firstError(execute("[42]", false)));
        assertEquals("ANALYSIS_CANCELLED", firstError(execute("[\"demo/Broken.java\"]", true)));
    }

    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    @Test
    public void acceptsOnlyFilesOwnedByTheCandidateRootAndRejectsAmbiguousMatches() throws Exception {
        IPath main = new org.eclipse.core.runtime.Path("/project/main");
        IPath test = new org.eclipse.core.runtime.Path("/project/test");
        String path = "demo/Broken.java";
        Path source = folder.newFile("Broken.java").toPath();
        Path other = folder.newFile("Other.java").toPath();
        IFile first = file(source);
        IFile second = file(other);
        Map<IPath, IFile> files = Map.of(main.append(path), first, test.append(path), second);
        IWorkspaceRoot workspace = stub(IWorkspaceRoot.class, (method, args) -> files.get(args[0]));
        IClasspathEntry mainEntry = stub(IClasspathEntry.class, (method, args) -> main);
        IClasspathEntry testEntry = stub(IClasspathEntry.class, (method, args) -> test);
        IJavaProject project = projectWithOwners(file -> file == first ? mainEntry : testEntry);
        IJavaProject excluded = projectWithOwners(file -> file == first ? mainEntry : null);
        IJavaProject nested = projectWithOwners(file -> mainEntry);
        ResolveProjectSourcesAction action = new ResolveProjectSourcesAction();
        AbstractCommandAction.ActionContext context = new AbstractCommandAction.ActionContext(null, null);

        assertEquals(source, action.findUniqueSource(excluded, workspace, List.of(test, main), path, context));
        assertNull(action.findUniqueSource(excluded, workspace, List.of(test), path, context));
        assertNull(action.findUniqueSource(nested, workspace, List.of(test), path, context));
        assertNull(action.findUniqueSource(project, workspace, List.of(main, test), path, context));
        assertNull(action.findUniqueSource(project, workspace, List.of(test, main), path, context));
        assertEquals(source, action.findUniqueSource(project, workspace, List.of(main, main), path, context));
    }

    private static IJavaProject projectWithOwners(Function<IFile, IClasspathEntry> ownerOf) {
        return stub(IJavaProject.class, (method, args) -> {
            if ("findContainingClasspathEntry".equals(method)) return ownerOf.apply((IFile) args[0]);
            throw new AssertionError(method);
        });
    }

    private static IFile file(Path path) {
        return stub(IFile.class, (method, args) -> {
            if ("exists".equals(method)) return true;
            if ("getLocation".equals(method)) return org.eclipse.core.runtime.Path.fromOSString(path.toString());
            throw new AssertionError(method);
        });
    }

    private static <T> T stub(Class<T> type, BiFunction<String, Object[], Object> call) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] { type },
                (proxy, method, args) -> call.apply(method.getName(), args)));
    }

    private JsonObject execute(String paths, boolean cancelled) {
        NullProgressMonitor monitor = new NullProgressMonitor();
        monitor.setCanceled(cancelled);
        Object response = handler.executeCommand("java.spotbugs.resolveProjectSources",
                List.of("file:///project-b", paths), monitor);
        return JsonParser.parseString((String) response).getAsJsonObject();
    }

    private String firstError(JsonObject response) {
        return response.getAsJsonArray("errors").get(0).getAsJsonObject().get("code").getAsString();
    }
}
