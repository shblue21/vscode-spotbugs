package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.lang.reflect.Proxy;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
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
import com.spotbugs.vscode.runner.internal.command.AbstractCommandAction.ActionContext;

public class ResolveProjectSourcesActionTest {
    private final DelegateCommandHandler handler = new DelegateCommandHandler();

    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    @Test
    public void ignoresUnsafePathsBeforeAccessingTheProject() {
        JsonObject response = execute("[\"../Other.java\", \"/outside.java\", \"a/../b.java\"]", false);
        assertEquals(0, response.getAsJsonArray("errors").size());
        assertTrue(response.getAsJsonArray("results").get(0).getAsJsonObject().entrySet().isEmpty());
    }

    @Test
    public void validatesSourceLookupScopeAndHonoursCancellation() throws Exception {
        String uri = "file:///project-b";
        String paths = "[\"demo/Broken.java\"]";
        ActionContext omitted = new ActionContext(new Object[] { uri, paths }, null);
        ActionContext all = new ActionContext(new Object[] { uri, paths, "all" }, null);
        ActionContext runtime = new ActionContext(new Object[] { uri, paths, "runtime" }, null);
        assertFalse(ResolveProjectSourcesAction.isRuntimeOnly(omitted));
        assertFalse(ResolveProjectSourcesAction.isRuntimeOnly(all));
        assertTrue(ResolveProjectSourcesAction.isRuntimeOnly(runtime));

        assertEquals("INVALID_ARGUMENT", firstError(execute("[42]", false)));
        for (Object scope : Arrays.asList("invalid", "", false, 42, null, Map.of(), List.of())) {
            JsonObject response = execute("[]", false, scope);
            assertEquals("scope: " + scope, 1, response.getAsJsonArray("errors").size());
            assertEquals("INVALID_ARGUMENT", firstError(response));
        }
        assertEquals("ANALYSIS_CANCELLED", firstError(execute(paths, true)));
    }

    @Test
    public void confinesOnlyUnmanagedSourcesToTheirRealFolder() throws Exception {
        Path root = folder.newFolder("app").toPath().toRealPath();
        Path local = folder.newFile("app/Check.java").toPath();
        Path shared = folder.newFile("Shared.java").toPath();
        Path outside = root.resolve("../Shared.java");

        assertTrue(ResolveProjectSourcesAction.isWithinSourceBoundary(local, root));
        assertFalse(ResolveProjectSourcesAction.isWithinSourceBoundary(outside, root));
        assertTrue(ResolveProjectSourcesAction.isWithinSourceBoundary(shared, null));
    }

    @Test
    public void acceptsOnlyFilesOwnedByTheCandidateRootAndRejectsAmbiguousMatches() throws Exception {
        IPath main = new org.eclipse.core.runtime.Path("/project/main");
        IPath test = new org.eclipse.core.runtime.Path("/project/test");
        List<IPath> mainFirst = List.of(main, test);
        List<IPath> testFirst = List.of(test, main);
        List<IPath> testOnly = List.of(test);
        String path = "demo/Broken.java";
        Path source = folder.newFile("Broken.java").toPath();
        Path other = folder.newFile("Other.java").toPath();
        IFile first = file(source);
        IFile second = file(other);
        Map<IPath, IFile> files = Map.of(main.append(path), first, test.append(path), second);
        IWorkspaceRoot workspace = stub(IWorkspaceRoot.class, (method, args) -> files.get(args[0]));
        IClasspathEntry mainEntry = sourceEntry(main, false);
        IClasspathEntry testEntry = sourceEntry(test, true);
        IJavaProject project = projectWithOwners(file -> file == first ? mainEntry : testEntry);
        IJavaProject excluded = projectWithOwners(file -> file == first ? mainEntry : null);
        IJavaProject nested = projectWithOwners(file -> mainEntry);
        ResolveProjectSourcesAction action = new ResolveProjectSourcesAction();
        ActionContext context = new ActionContext(null, null);

        for (boolean runtimeOnly : List.of(false, true)) {
            assertNull(action.findUniqueSource(
                    project, workspace, mainFirst, path, runtimeOnly, context));
            assertNull(action.findUniqueSource(
                    project, workspace, testFirst, path, runtimeOnly, context));
            assertEquals(source, action.findUniqueSource(
                    excluded, workspace, testFirst, path, runtimeOnly, context));
            assertNull(action.findUniqueSource(
                    excluded, workspace, testOnly, path, runtimeOnly, context));
            assertNull(action.findUniqueSource(
                    nested, workspace, testOnly, path, runtimeOnly, context));
        }
        assertEquals(other, action.findUniqueSource(project, workspace, testOnly, path, false, context));
        assertNull(action.findUniqueSource(project, workspace, testOnly, path, true, context));

        // Both roots can link to the same physical source.
        IFile alias = file(source);
        IWorkspaceRoot linked = stub(IWorkspaceRoot.class, (method, args) ->
                main.append(path).equals(args[0]) ? first : alias);
        assertEquals(source, action.findUniqueSource(project, linked, mainFirst, path, true, context));
        assertEquals(source, action.findUniqueSource(project, linked, testFirst, path, true, context));
    }

    private static IClasspathEntry sourceEntry(IPath path, boolean test) {
        return stub(IClasspathEntry.class, (method, args) -> {
            if ("getPath".equals(method)) return path;
            if ("isTest".equals(method)) return test;
            throw new AssertionError(method);
        });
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

    private JsonObject execute(String paths, boolean cancelled, Object... scope) {
        NullProgressMonitor monitor = new NullProgressMonitor();
        monitor.setCanceled(cancelled);
        List<Object> args = new ArrayList<>(List.of("file:///project-b", paths));
        args.addAll(Arrays.asList(scope));
        Object response = handler.executeCommand("java.spotbugs.resolveProjectSources", args, monitor);
        return JsonParser.parseString((String) response).getAsJsonObject();
    }

    private String firstError(JsonObject response) {
        return response.getAsJsonArray("errors").get(0).getAsJsonObject().get("code").getAsString();
    }
}
