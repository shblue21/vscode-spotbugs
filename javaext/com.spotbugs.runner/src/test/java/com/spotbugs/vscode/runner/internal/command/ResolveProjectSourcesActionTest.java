package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeNoException;

import java.io.IOException;
import java.lang.reflect.Proxy;
import java.nio.file.Files;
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
import com.spotbugs.vscode.runner.internal.command.AbstractCommandAction.CommandActionException;
import com.spotbugs.vscode.runner.internal.command.ResolveProjectSourcesAction.ProjectSources;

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
    public void validatesProjectListsBeforeLookingUpAnyProject() throws CommandActionException {
        String uri = "file:///project-b";
        String other = "file:///project-a";
        List<String> input = List.of(uri, other, uri);
        assertEquals(List.of(other, uri), List.copyOf(ResolveProjectSourcesAction.parseProjectUris(input)));

        String paths = "[\"demo/Broken.java\"]";
        JsonObject empty = executeFor(List.of(), paths, false);
        assertEquals(0, empty.getAsJsonArray("errors").size());
        assertTrue(empty.getAsJsonArray("results").get(0).getAsJsonObject().entrySet().isEmpty());
        for (Object invalid : Arrays.asList(42, false, "", "  ", null)) {
            assertEquals("INVALID_ARGUMENT", firstError(executeFor(Arrays.asList(uri, invalid), paths, false)));
        }
        assertEquals("ANALYSIS_CANCELLED", firstError(executeFor(List.of(uri), paths, true)));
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

        ProjectSources ambiguous = new ProjectSources(project, workspace, mainFirst, null, Path.of("/project"));
        ProjectSources unique = new ProjectSources(excluded, workspace, testFirst, null, Path.of("/project"));
        for (boolean runtimeOnly : List.of(false, true)) {
            assertNull(action.findUniqueSource(List.of(ambiguous), path, runtimeOnly, context));
            assertNull(action.findUniqueSource(single(project, workspace, testFirst), path, runtimeOnly, context));
            assertEquals(source, action.findUniqueSource(List.of(unique), path, runtimeOnly, context));
            assertNull(action.findUniqueSource(single(excluded, workspace, testOnly), path, runtimeOnly, context));
            assertNull(action.findUniqueSource(single(nested, workspace, testOnly), path, runtimeOnly, context));
        }
        assertEquals(other, action.findUniqueSource(single(project, workspace, testOnly), path, false, context));
        assertNull(action.findUniqueSource(single(project, workspace, testOnly), path, true, context));

        assertNull(action.findUniqueSource(List.of(ambiguous, unique), path, false, context));
        assertNull(action.findUniqueSource(List.of(unique, ambiguous), path, false, context));

        // Both roots can link to the same physical source.
        IFile alias = file(source);
        IWorkspaceRoot linked = stub(IWorkspaceRoot.class, (method, args) ->
                main.append(path).equals(args[0]) ? first : alias);
        assertEquals(source, action.findUniqueSource(single(project, linked, mainFirst), path, true, context));
        assertEquals(source, action.findUniqueSource(single(project, linked, testFirst), path, true, context));

        NullProgressMonitor monitor = new NullProgressMonitor();
        IWorkspaceRoot cancelOnFirstFile = stub(IWorkspaceRoot.class, (method, args) -> {
            monitor.setCanceled(true);
            return files.get(args[0]);
        });
        CommandActionException cancelled = assertThrows(CommandActionException.class,
                () -> action.findUniqueSource(single(project, cancelOnFirstFile, mainFirst),
                        path, false, new ActionContext(null, monitor)));
        assertEquals("ANALYSIS_CANCELLED", cancelled.getCode());
    }

    private static List<ProjectSources> single(IJavaProject project, IWorkspaceRoot workspace, List<IPath> roots) {
        return List.of(new ProjectSources(project, workspace, roots, null, Path.of("/project")));
    }

    @Test
    public void checksUniquenessAcrossProjectsBeforeFilteringTestSources() throws Exception {
        ResolveProjectSourcesAction action = new ResolveProjectSourcesAction();
        ActionContext context = new ActionContext(null, null);
        String path = "demo/Broken.java";
        Path source = folder.newFile("Broken.java").toPath();
        Path unmanagedRoot = folder.newFolder("unmanaged").toPath();
        Path alias = Files.createLink(unmanagedRoot.resolve("Broken.java"), source);
        Path other = folder.newFile("Other.java").toPath();

        ProjectSources main = sources("/a/src", source, false);
        ProjectSources test = sources("/b/test", other, true);
        ProjectSources shared = sources("/c/test", alias, true);
        ProjectSources empty = new ProjectSources(
                test.project, test.workspace, List.of(), unmanagedRoot, unmanagedRoot);
        Path missingFile = folder.newFolder("empty").toPath().resolve("Broken.java");
        ProjectSources missing = sources("/d/src", missingFile, false);
        for (boolean runtimeOnly : List.of(false, true)) {
            assertNull(action.findUniqueSource(List.of(main, test, main), path, runtimeOnly, context));
            assertNull(action.findUniqueSource(List.of(test, main), path, runtimeOnly, context));
            for (ProjectSources noMatch : List.of(empty, missing)) {
                assertEquals(source, action.findUniqueSource(List.of(main, noMatch), path, runtimeOnly, context));
                assertEquals(source, action.findUniqueSource(List.of(noMatch, main), path, runtimeOnly, context));
            }

            Path sharedFirst = action.findUniqueSource(List.of(shared, main), path, runtimeOnly, context);
            Path mainFirst = action.findUniqueSource(List.of(main, shared), path, runtimeOnly, context);
            assertTrue(Files.isSameFile(source, sharedFirst));
            assertTrue(Files.isSameFile(source, mainFirst));
        }
        ProjectSources outside = new ProjectSources(
                main.project, main.workspace, main.roots, unmanagedRoot, unmanagedRoot);
        assertNull(action.findUniqueSource(List.of(outside, shared), path, false, context));
    }

    @Test
    public void recoversOnlyUniqueFilesOutsideRegisteredProjects() throws Exception {
        ResolveProjectSourcesAction action = new ResolveProjectSourcesAction();
        ActionContext context = new ActionContext(null, null);
        Path workspace = folder.getRoot().toPath().toRealPath();
        Path project = Files.createDirectory(workspace.resolve("app"));
        Path ignored = Files.createFile(project.resolve("Ignored.java"));
        Path source = Files.createFile(workspace.resolve("Broken.java"));
        ProjectSources empty = new ProjectSources(null, null, List.of(), null, project);
        List<ProjectSources> projects = List.of(empty);

        assertEquals(source, action.findUniqueSource(projects, "Broken.java", false, context, workspace));
        assertNull(action.findUniqueSource(projects, "app/Ignored.java", false, context, workspace));
        assertNull(action.findUniqueSource(projects, "app", false, context, workspace));
        Path other = Files.createDirectory(workspace.resolve("other"));
        Path alias = Files.createLink(other.resolve("Broken.java"), source);
        assertTrue(Files.isSameFile(source,
                action.findUniqueSource(projects, "Broken.java", false, context, workspace, other)));
        Files.delete(alias);
        Files.createFile(alias);
        assertNull(action.findUniqueSource(projects, "Broken.java", false, context, workspace, other));

        ProjectSources a = sources("/a/src", ignored, false);
        ProjectSources b = sources("/b/src", alias, false);
        assertEquals(ignored, action.findUniqueSource(List.of(a), "Broken.java", false, context, workspace));
        assertNull(action.findUniqueSource(List.of(a, b), "Broken.java", false, context, workspace));
    }

    @Test
    public void keepsExternalLinksButRejectsFallbackThroughRegisteredProjects() throws Exception {
        Path workspace = folder.newFolder("workspace").toPath().toRealPath();
        Path project = folder.newFolder("project").toPath().toRealPath();
        Path external = folder.newFile("External.java").toPath();
        Path internal = Files.createFile(project.resolve("Internal.java"));
        Path link = workspace.resolve("External.java");
        try {
            Files.createSymbolicLink(link, external);
        } catch (IOException | UnsupportedOperationException error) {
            assumeNoException(error);
        }
        Files.createSymbolicLink(workspace.resolve("Internal.java"), internal);
        Files.createSymbolicLink(workspace.resolve("linked"), project);
        Files.createSymbolicLink(project.resolve("Exit.java"), external);
        Path outside = folder.newFolder("outside").toPath();
        Files.createFile(outside.resolve("Other.java"));
        Files.createSymbolicLink(project.resolve("out"), outside);
        Path alias = Files.createSymbolicLink(folder.getRoot().toPath().resolve("alias"), workspace);

        ResolveProjectSourcesAction action = new ResolveProjectSourcesAction();
        ActionContext context = new ActionContext(null, null);
        List<ProjectSources> projects = List.of(new ProjectSources(null, null, List.of(), null, project));
        assertEquals(link, action.findUniqueSource(projects, "External.java", false, context, workspace));
        assertNull(action.findUniqueSource(projects, "Internal.java", false, context, workspace));
        assertNull(action.findUniqueSource(projects, "linked/Exit.java", false, context, workspace));
        assertEquals(alias.resolve("External.java"),
                action.findUniqueSource(projects, "External.java", false, context, alias));
        assertNull(action.findUniqueSource(projects, "Other.java", false, context, project.resolve("out")));
        Path linkedProject = workspace.resolve("linked");
        assertNull(action.findUniqueSource(projects, "out/Other.java", false, context, linkedProject));
    }

    @Test
    public void acceptsFallbackFoldersOnlyForWorkspaceLookupWithAllSources() throws Exception {
        Path file = folder.newFile("Broken.java").toPath();
        String paths = "[\"Broken.java\"]";
        List<String> roots = List.of(file.getParent().toUri().toString());
        JsonObject response = executeFor(List.of(), paths, false, "all", roots);
        JsonObject resolved = response.getAsJsonArray("results").get(0).getAsJsonObject();
        assertEquals(file.toString(), resolved.get("Broken.java").getAsString());
        assertEquals("INVALID_ARGUMENT", firstError(execute(paths, false, "all", roots)));
        assertEquals("INVALID_ARGUMENT", firstError(executeFor(List.of(), paths, false, "runtime", roots)));
        assertEquals("INVALID_ARGUMENT", firstError(executeFor(List.of(), paths, false, "all", List.of("relative"))));
    }

    @Test
    public void vetoesOnlyAConflictingMethodInAUniqueJavaSource() throws Exception {
        Path src = folder.newFolder("app").toPath();
        Path file = Files.createDirectories(src.resolve("q")).resolve("Broken.java");
        Path other = Files.createFile(src.resolve("Other.java"));
        List<String> roots = List.of(src.toUri().toString());
        String check = "{\"path\":\"q/Broken.java\",\"checks\":[{\"method\":\"bugHere\",\"line\":5}]}";
        String paths = "[" + check + ",\"Other.java\"]";
        String source = "package q;\nclass Broken {\n int clean()\n {\n  return 42;\n }\n";
        Files.writeString(file, "\uFEFF" + source + "}");
        JsonObject response = executeFor(List.of(), paths, false, "all", roots);
        assertEquals(0, response.getAsJsonArray("errors").size());
        JsonObject matches = response.getAsJsonArray("results").get(0).getAsJsonObject();
        assertFalse(matches.has("q/Broken.java"));
        assertEquals(other.toString(), matches.get("Other.java").getAsString());

        // A plain request disables the check for the same path in either order.
        String plain = "\"q/Broken.java\"";
        for (String request : List.of("[" + plain + "]", "[" + check + "," + plain + "]",
                "[" + plain + "," + check + "]")) {
            assertEquals(request, file.toString(), resolveBroken(request, roots));
        }
        // The type and method declarations are both outside the method body.
        assertEquals(file.toString(), resolveBroken(paths.replace(":5", ":2"), roots));
        assertEquals(file.toString(), resolveBroken(paths.replace(":5", ":3"), roots));
        for (String text : List.of(source + "int bugHere(int n) { return n; }\n}",
                source.replace("package q;", "package different;") + "}",
                source.replace("class Broken", "class Different") + "}",
                source.replace("return 42;", "return +;") + "}", source + "int ; }")) {
            Files.writeString(file, text);
            assertEquals(file.toString(), resolveBroken(paths, roots));
        }
        Files.write(file, new byte[] { (byte) 0xff });
        assertEquals(file.toString(), resolveBroken(paths, roots));
    }

    @Test
    public void rejectsLocationsBeyondTheLastTypeUnlessTheMethodExists() throws Exception {
        Path src = folder.newFolder("app").toPath();
        Path file = Files.createDirectories(src.resolve("q")).resolve("Broken.java");
        List<String> roots = List.of(src.toUri().toString());
        String source = "package q;\nclass Broken {\n int clean() { return 42; }\n}";
        for (String suffix : List.of("", "\n", "\r\n", "\n\n", "\n// note", "\n/* note\n */")) {
            Files.writeString(file, source + suffix);
            assertNull(resolveBrokenAt(5, roots));
        }

        Files.writeString(file, source.replace("clean", "run"));
        assertEquals(file.toString(), resolveBrokenAt(5, roots));

        Files.writeString(file, "package q; class Broken { void clean() {} void run() {} }");
        assertEquals(file.toString(), resolveBrokenAt(5, roots));

        Files.writeString(file, "package q; class Broken {}");
        assertNull(resolveBrokenAt(5, roots));

        for (String helper : List.of("class Helper {}", "enum Helper { A }")) {
            Files.writeString(file, source + "\n" + helper + "\n// note");
            assertEquals(file.toString(), resolveBrokenAt(5, roots));
            assertNull(resolveBrokenAt(6, roots));
        }
    }

    @Test
    public void rejectsLocationsAfterTheLastMemberOfTheLastTopLevelType() throws Exception {
        Path src = folder.newFolder("app").toPath();
        Path file = Files.createDirectories(src.resolve("q")).resolve("Broken.java");
        List<String> roots = List.of(src.toUri().toString());
        String source = "package q;\n\npublic class Broken {\n    public int clean() { return 42; }\n";
        for (String tail : List.of("}", "\n}", "// note\n}")) {
            Files.writeString(file, source + tail);
            assertNull(resolveBrokenAt(5, roots));
        }

        Files.writeString(file, source.replace("package q;\n\n", "package q;\nclass Before {}\n") + "}");
        assertNull(resolveBrokenAt(5, roots));

        Files.writeString(file, source.replace("clean", "run") + "}");
        assertEquals(file.toString(), resolveBrokenAt(5, roots));

        for (String member : List.of("int field;", "static {}", "Broken() {}", "class Nested {}")) {
            Files.writeString(file, source + member + "\n}");
            assertEquals(member, file.toString(), resolveBrokenAt(5, roots));
            assertNull(member, resolveBrokenAt(6, roots));
        }

        // The field ends after the annotation range used by Lombok's generated getter.
        Files.writeString(file, "package q;\nclass Broken {\n @lombok.Getter\n private byte[]\n bytes;\n}");
        assertEquals(file.toString(), resolveBrokenAt(5, roots));
        assertNull(resolveBrokenAt(6, roots));

        Files.writeString(file, "package q;\nclass Broken {\n\n\n}");
        assertEquals(file.toString(), resolveBrokenAt(5, roots));
    }

    @Test
    public void rejectsTheSourceOnlyWhenEveryJarLocationConflicts() throws Exception {
        Path src = folder.newFolder("app").toPath();
        Path file = Files.createDirectories(src.resolve("q")).resolve("Broken.java");
        Files.writeString(file, "package q;\nclass Broken {\n int clean() {\n  return 42;\n }\n"
                + " int other() { return 0; }\n}");
        List<String> roots = List.of(src.toUri().toString());
        String first = "{\"method\":\"run\",\"line\":3}";
        String requestTemplate = "[{\"path\":\"q/Broken.java\",\"checks\":[%s,%s]}]";
        for (String method : List.of("run", "second")) {
            String second = "{\"method\":\"" + method + "\",\"line\":4}";
            String request = String.format(requestTemplate, first, second);
            assertNull(resolveBroken(request, roots));
        }
        String differentBody = "{\"method\":\"second\",\"line\":6}";
        assertNull(resolveBroken(String.format(requestTemplate, first, differentBody), roots));

        String beyondLastType = first.replace(":3", ":9");
        assertNull(resolveBroken(String.format(requestTemplate, first, beyondLastType), roots));
        assertNull(resolveBroken(String.format(requestTemplate, beyondLastType, beyondLastType), roots));

        String closingBrace = first.replace(":3", ":7");
        assertNull(resolveBroken(String.format(requestTemplate, first, closingBrace), roots));
        String matchingMethod = first.replace("run", "clean");
        String typeDeclaration = first.replace(":3", ":2");
        for (String keep : List.of(matchingMethod, typeDeclaration)) {
            assertEquals(file.toString(), resolveBroken(String.format(requestTemplate, closingBrace, keep), roots));
            assertEquals(file.toString(), resolveBroken(String.format(requestTemplate, beyondLastType, keep), roots));
            assertEquals(file.toString(), resolveBroken(String.format(requestTemplate, first, keep), roots));
            assertEquals(file.toString(), resolveBroken(String.format(requestTemplate, keep, first), roots));
        }
    }

    private String resolveBrokenAt(int line, List<String> roots) {
        String paths = "[{\"path\":\"q/Broken.java\",\"checks\":[{\"method\":\"run\",\"line\":" + line + "}]}]";
        return resolveBroken(paths, roots);
    }

    private String resolveBroken(String paths, List<String> roots) {
        JsonObject response = executeFor(List.of(), paths, false, "all", roots);
        assertEquals(paths, 0, response.getAsJsonArray("errors").size());
        JsonObject matches = response.getAsJsonArray("results").get(0).getAsJsonObject();
        return matches.has("q/Broken.java") ? matches.get("q/Broken.java").getAsString() : null;
    }

    @Test
    public void validatesMethodChecksOnlyForWorkspaceLookupsAndKeepsPathRestrictions() {
        String paths = "[{\"path\":\"../Broken.java\",\"checks\":[{\"method\":\"run\",\"line\":5}]}]";
        JsonObject response = executeFor(List.of(), paths, false, "all");
        assertEquals(0, response.getAsJsonArray("errors").size());
        assertTrue(response.getAsJsonArray("results").get(0).getAsJsonObject().entrySet().isEmpty());
        assertEquals("INVALID_ARGUMENT", firstError(execute(paths, false)));
        assertEquals("INVALID_ARGUMENT", firstError(executeFor(List.of(), paths, false, "runtime")));
        for (String checks : List.of("[]", "[{\"method\":\"run\",\"line\":5},{}]")) {
            String request = "[{\"path\":\"Broken.java\",\"checks\":" + checks + "}]";
            assertEquals("INVALID_ARGUMENT", firstError(executeFor(List.of(), request, false)));
        }
        for (String invalid : List.of("null", "\"5\"", "0", "1.5", "true")) {
            assertEquals("INVALID_ARGUMENT", firstError(executeFor(List.of(), paths.replace(":5", ":" + invalid), false)));
        }
        for (String invalid : List.of("\"\"", "\"   \"", "42")) {
            String request = paths.replace("\"run\"", invalid);
            JsonObject rejected = executeFor(List.of(), request, false);
            assertEquals(request, 1, rejected.getAsJsonArray("errors").size());
            assertEquals(request, "INVALID_ARGUMENT", firstError(rejected));
        }
        assertEquals("ANALYSIS_CANCELLED", firstError(executeFor(List.of(), paths, true)));
    }

    @Test
    public void prefersOnlyKnownFallbackRootsForFolderLookups() throws Exception {
        String root = folder.newFolder("app").toURI().toString();
        List<String> roots = List.of(root);
        for (Object invalid : Arrays.asList(null, true, List.of(1), List.of("relative"), List.of(root + "other"))) {
            JsonObject response = executeFor(List.of(), "[]", false, "all", roots, invalid);
            assertEquals("INVALID_ARGUMENT", firstError(response));
        }
        assertEquals("INVALID_ARGUMENT", firstError(executeFor(List.of(root), "[]", false, "all", roots, roots)));
        assertEquals("INVALID_ARGUMENT", firstError(executeFor(List.of(), "[]", false, "runtime", roots, roots)));
        assertEquals("ANALYSIS_CANCELLED", firstError(executeFor(List.of(), "[]", true, "all", roots, roots)));
    }

    @Test
    public void prefersAnAliasWithoutSkippingLaterConflicts() throws Exception {
        Path first = folder.newFolder("aaa").toPath();
        Path last = folder.newFolder("zzz").toPath();
        Path source = Files.createFile(first.resolve("Shared.java"));
        Path alias = Files.createLink(last.resolve("Shared.java"), source);
        Files.createFile(first.resolve("Conflict.java"));
        Files.createFile(last.resolve("Conflict.java"));
        Path peer = Files.createFile(last.resolve("Peer.java"));
        String a = first.toUri().toString();
        String z = last.toUri().toString();
        String paths = "[\"Shared.java\",\"Conflict.java\",\"Peer.java\"]";
        for (List<String> roots : List.of(List.of(a, z), List.of(z, a))) {
            JsonObject original = executeFor(List.of(), paths, false, "all", roots);
            JsonObject matches = original.getAsJsonArray("results").get(0).getAsJsonObject();
            assertEquals(alias.toString(), matches.get("Shared.java").getAsString());
            for (Path preferred : List.of(source, alias)) {
                String uri = preferred.getParent().toUri().toString();
                JsonObject response = executeFor(List.of(), paths, false, "all", roots, List.of(uri));
                JsonObject resolved = response.getAsJsonArray("results").get(0).getAsJsonObject();
                assertEquals(preferred.toString(), resolved.get("Shared.java").getAsString());
                assertFalse(resolved.has("Conflict.java"));
                assertEquals(peer.toString(), resolved.get("Peer.java").getAsString());
            }
        }
    }

    private static ProjectSources sources(String root, Path source, boolean test) {
        IPath path = new org.eclipse.core.runtime.Path(root);
        IClasspathEntry entry = sourceEntry(path, test);
        IFile file = file(source);
        IWorkspaceRoot workspace = stub(IWorkspaceRoot.class, (method, args) -> file);
        return new ProjectSources(projectWithOwners(f -> entry), workspace, List.of(path), null, Path.of(root));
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
            if ("exists".equals(method)) return Files.exists(path);
            if ("getLocation".equals(method)) return org.eclipse.core.runtime.Path.fromOSString(path.toString());
            throw new AssertionError(method);
        });
    }

    private static <T> T stub(Class<T> type, BiFunction<String, Object[], Object> call) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] { type },
                (proxy, method, args) -> call.apply(method.getName(), args)));
    }

    private JsonObject execute(String paths, boolean cancelled, Object... scope) {
        return executeFor("file:///project-b", paths, cancelled, scope);
    }

    private JsonObject executeFor(Object projects, String paths, boolean cancelled, Object... scope) {
        NullProgressMonitor monitor = new NullProgressMonitor();
        monitor.setCanceled(cancelled);
        List<Object> args = new ArrayList<>(List.of(projects, paths));
        args.addAll(Arrays.asList(scope));
        Object response = handler.executeCommand("java.spotbugs.resolveProjectSources", args, monitor);
        return JsonParser.parseString((String) response).getAsJsonObject();
    }

    private String firstError(JsonObject response) {
        return response.getAsJsonArray("errors").get(0).getAsJsonObject().get("code").getAsString();
    }
}
