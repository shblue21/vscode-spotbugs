package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import java.lang.reflect.Proxy;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.atomic.AtomicInteger;

import org.eclipse.core.resources.IContainer;
import org.eclipse.core.resources.IFolder;
import org.eclipse.core.resources.IProject;
import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Test;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

public class ProjectSettingsActionTest {
    @Test
    public void readsSettingsOnceAndPreservesSelectionFactsWithoutReclassifyingThem() {
        Map<String, Object> raw = Map.of(
                "org.eclipse.jdt.ls.core.sourcePaths", List.of("/p/src", "/p/generated", "/p/src/test/java"),
                "org.eclipse.jdt.ls.core.outputPath", "/p/default",
                "org.eclipse.jdt.ls.core.classpathEntries", List.of(
                        Map.of("kind", 3, "path", "/p/src", "attributes", Map.of("gradle_used_by_scope", "main,test")),
                        Map.of("kind", 3, "path", "/p/generated", "output", "/p/generated-out"),
                        Map.of("kind", 3, "path", "/p/src/test/java", "output", "/p/test-out", "attributes", Map.of("test", "true")),
                        Map.of("kind", 1, "path", "/p/lib.jar", "output", "/p/not-a-source-output")));
        AtomicInteger calls = new AtomicInteger();
        ProjectSettingsAction action = new ProjectSettingsAction(uri -> {
            calls.incrementAndGet();
            assertEquals("file:///p", uri);
            return raw;
        });
        JsonObject response = JsonParser.parseString(action.execute(new Object[] { "file:///p" }, null)).getAsJsonObject();
        assertEquals(1, calls.get());
        assertEquals(1, response.getAsJsonArray("results").size());
        JsonObject snapshot = response.getAsJsonArray("results").get(0).getAsJsonObject();
        assertFalse(snapshot.has("linkedProjectUri"));
        assertEquals(new Gson().toJsonTree(raw), snapshot.get("settings"));
        assertEquals(new Gson().toJsonTree(Map.of("/p/generated", "/p/generated-out", "/p/src/test/java", "/p/test-out")),
                snapshot.get("declaredSourceOutputs"));
    }

    @Test
    public void returnsEmptyBindingMapForIncompleteSettingsInsteadOfInventingOutputs() {
        ProjectSettingsAction action = new ProjectSettingsAction(uri -> Map.of("org.eclipse.jdt.ls.core.outputPath", "/p/bin"));
        JsonObject response = JsonParser.parseString(action.execute(new Object[] { "file:///p" }, null)).getAsJsonObject();
        assertEquals(0, response.getAsJsonArray("results").get(0).getAsJsonObject().getAsJsonObject("declaredSourceOutputs").size());
        assertEquals(0, response.getAsJsonArray("errors").size());
    }

    @Test
    public void reportsMissingSettingsAndCancellationWithoutRetrying() {
        AtomicInteger calls = new AtomicInteger();
        ProjectSettingsAction missing = new ProjectSettingsAction(uri -> { calls.incrementAndGet(); return null; });
        assertEquals("JAVA_LS_PROJECT_SETTINGS_FAILED", error(missing.execute(new Object[] { "file:///p" }, null)));
        assertEquals(1, calls.get());
        ProjectSettingsAction cancelled = new ProjectSettingsAction(uri -> { throw new CancellationException(); });
        assertEquals("ANALYSIS_CANCELLED", error(cancelled.execute(new Object[] { "file:///p" }, null)));
        NullProgressMonitor monitor = new NullProgressMonitor();
        monitor.setCanceled(true);
        assertEquals("ANALYSIS_CANCELLED", error(missing.execute(new Object[] { "file:///p" }, monitor)));
        assertEquals(1, calls.get());
        assertTrue(missing.id().startsWith("java.spotbugs."));
    }

    @Test
    public void linkLookupIsOptionalAndDoesNotRetrySettings() {
        AtomicInteger reads = new AtomicInteger();
        AtomicInteger lookups = new AtomicInteger();
        String project = "file:///workspace/app";
        String linked = "file:///jdt/app_123";
        ProjectSettingsAction action = new ProjectSettingsAction(uri -> {
            reads.incrementAndGet();
            return Map.of("key", "value");
        }, uri -> {
            lookups.incrementAndGet();
            return project.equals(uri) ? linked : null;
        });

        for (Object invalid : new Object[] { null, "true", 1 }) {
            assertEquals("INVALID_ARGUMENT", error(action.execute(new Object[] { project, invalid }, null)));
        }
        assertEquals(0, reads.get());
        assertFalse(settingsResult(action, project).has("linkedProjectUri"));
        assertFalse(settingsResult(action, project, false).has("linkedProjectUri"));
        assertEquals(0, lookups.get());

        JsonObject snapshot = settingsResult(action, project, true);
        assertTrue(snapshot.has("linkedProjectUri"));
        assertEquals(linked, snapshot.get("linkedProjectUri").getAsString());
        assertEquals(1, lookups.get());
        assertEquals(3, reads.get());

        JsonObject unlinked = settingsResult(action, "file:///workspace/other", true);
        assertFalse(unlinked.has("linkedProjectUri"));
        assertEquals(2, lookups.get());
        assertEquals(4, reads.get());
    }

    private static JsonObject settingsResult(ProjectSettingsAction action, Object... args) {
        JsonObject response = JsonParser.parseString(action.execute(args, null)).getAsJsonObject();
        assertEquals(0, response.getAsJsonArray("errors").size());
        JsonObject snapshot = response.getAsJsonArray("results").get(0).getAsJsonObject();
        assertEquals("value", snapshot.getAsJsonObject("settings").get("key").getAsString());
        return snapshot;
    }

    @Test
    public void acceptsAliasesOfOneOwnerButRejectsCompetingProjectsBeforeFilteringLinks() {
        IProject owner = stubProject(true);
        IFolder first = stubFolder(owner, true);
        IFolder alias = stubFolder(owner, true);
        IFolder other = stubFolder(stubProject(true), false);
        IFolder competingLink = stubFolder(stubProject(true), true);
        IFolder closed = stubFolder(stubProject(false), true);

        assertSame(owner, ProjectSettingsAction.uniqueLinkedOwner(new IContainer[] { first, alias }));
        assertNull(ProjectSettingsAction.uniqueLinkedOwner(new IContainer[] { other }));
        assertNull(ProjectSettingsAction.uniqueLinkedOwner(new IContainer[] { first, other }));
        assertNull(ProjectSettingsAction.uniqueLinkedOwner(new IContainer[] { other, first }));
        assertNull(ProjectSettingsAction.uniqueLinkedOwner(new IContainer[] { first, competingLink }));
        assertNull(ProjectSettingsAction.uniqueLinkedOwner(new IContainer[] { closed }));
        assertSame(owner, ProjectSettingsAction.uniqueLinkedOwner(new IContainer[] { first, closed }));
    }

    private static IProject stubProject(boolean accessible) {
        return (IProject) Proxy.newProxyInstance(IProject.class.getClassLoader(), new Class<?>[] { IProject.class },
                (proxy, method, args) -> {
                    if ("isAccessible".equals(method.getName())) return accessible;
                    if ("toString".equals(method.getName())) return accessible ? "open project" : "closed project";
                    if ("equals".equals(method.getName())) return proxy == args[0];
                    throw new AssertionError(method);
                });
    }

    private static IFolder stubFolder(IProject project, boolean linked) {
        return (IFolder) Proxy.newProxyInstance(IFolder.class.getClassLoader(), new Class<?>[] { IFolder.class },
                (proxy, method, args) -> {
                    if ("getProject".equals(method.getName())) return project;
                    if ("isLinked".equals(method.getName())) return linked;
                    throw new AssertionError(method);
                });
    }

    private String error(String json) {
        return JsonParser.parseString(json).getAsJsonObject().getAsJsonArray("errors")
                .get(0).getAsJsonObject().get("code").getAsString();
    }
}
