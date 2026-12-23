package com.spotbugs.vscode.runner.internal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CancellationException;

import javax.tools.ToolProvider;

import org.apache.bcel.Const;
import org.apache.bcel.classfile.JavaClass;
import org.apache.bcel.generic.ClassGen;
import org.eclipse.core.resources.IFile;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.NullProgressMonitor;
import org.eclipse.core.runtime.OperationCanceledException;
import org.eclipse.jdt.core.ICompilationUnit;
import org.eclipse.jdt.core.IType;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.Gson;
import com.spotbugs.vscode.runner.internal.config.ConfigParser;
import com.spotbugs.vscode.runner.internal.config.ConfigValidator;

public class SourceInputMaterializerTest {

    @Rule
    public TemporaryFolder temporaryFolder = new TemporaryFolder();

    @Test
    public void packageSelectionAddsOnlyExplicitlyMappedDescendantSources() throws Exception {
        for (boolean debug : new boolean[] { true, false }) {
            File project = temporaryFolder.newFolder("descendants-" + debug);
            File root = mkdirs(project, "src");
            File selected = mkdirs(root, "pkg");
            File nested = mkdirs(selected, "generated");
            File unmapped = mkdirs(nested, "unmapped");
            File sibling = mkdirs(root, "outside");
            File out = mkdirs(project, "out");
            File nestedOut = mkdirs(project, "nested-output");
            File unrelatedOut = mkdirs(project, "unrelated");
            touch(selected, "A.java");
            touch(mkdirs(nested, "pkg"), "G.java");
            touch(mkdirs(unmapped, "pkg"), "Missing.java");
            touch(mkdirs(sibling, "pkg"), "Outside.java");
            File a = writeClass(mkdirs(out, "pkg"), "pkg.A", "A.java");
            File retained = writeClassWithoutSource(new File(out, "pkg"), "pkg.ParentHelper");
            File nestedPackage = mkdirs(nestedOut, "pkg");
            File g = debug ? writeClass(nestedPackage, "pkg.G", "G.java")
                    : writeClassWithoutSource(nestedPackage, "pkg.G");
            // Neither an unmapped deeper root nor a sibling may trigger supplemental fallback.
            File unrelatedPackage = mkdirs(unrelatedOut, "pkg");
            writeClass(unrelatedPackage, "pkg.Missing", "Missing.java");
            writeClass(unrelatedPackage, "pkg.Outside", "Outside.java");
            writeClass(unrelatedPackage, "pkg.G", "G.java");
            Map<String, String> mappings = new LinkedHashMap<>();
            mappings.put(root.getAbsolutePath(), out.getAbsolutePath());
            mappings.put(nested.getAbsolutePath(), nestedOut.getAbsolutePath());
            mappings.put(sibling.getAbsolutePath(), unrelatedOut.getAbsolutePath());
            for (String[] inputs : new String[][] {
                    { selected.getAbsolutePath() },
                    { selected.getAbsolutePath(), nested.getAbsolutePath() + "/pkg/G.java" }
            }) {
                List<String> actual = new SourceInputMaterializer().resolveTargets(
                        inputs, listOfFiles(out, nestedOut, unrelatedOut),
                        listOf(root.getAbsolutePath(), nested.getAbsolutePath(), unmapped.getAbsolutePath(), sibling.getAbsolutePath()),
                        mappings, null);
                assertEquals(sortedPaths(a, retained, g), sorted(actual));
            }
        }
    }

    @Test
    public void nestedSourceBoundaryDoesNotExcludeLegitimateClassesInASharedOutput() throws Exception {
        File project = temporaryFolder.newFolder("shared-output");
        File src = mkdirs(project, "src");
        File pkg = mkdirs(src, "demo");
        File generated = mkdirs(pkg, "generated");
        File tests = mkdirs(generated, "tests");
        File output = mkdirs(project, "bin");
        touch(pkg, "Main.java");
        touch(mkdirs(generated, "other"), "Broken.java");
        touch(mkdirs(generated, "demo/generated/keep"), "Keep.java");
        touch(tests, "Hidden.java");
        File main = writeClass(mkdirs(output, "demo"), "demo.Main", "Main.java");
        File helper = writeClassWithoutSource(new File(output, "demo"), "demo.ParentHelper");
        File broken = writeClass(mkdirs(output, "other"), "other.Broken", "Broken.java");
        File keep = writeClass(mkdirs(output, "demo/generated/keep"), "demo.generated.keep.Keep", "Keep.java");
        writeClass(mkdirs(output, "demo/generated/other"), "demo.generated.other.Broken", "Broken.java");
        writeClass(mkdirs(output, "tests"), "tests.Hidden", "Hidden.java");

        Map<String, String> mappings = Map.of(src.getPath(), output.getPath(), generated.getPath(), output.getPath());
        for (File selected : List.of(src, pkg)) {
            List<String> actual = new SourceInputMaterializer().resolveTargets(new String[] {selected.getPath()},
                    List.of(output), List.of(src.getPath(), generated.getPath(), tests.getPath()), mappings, null);
            assertEquals(selected.equals(pkg) ? sortedPaths(main, helper, broken, keep) : sortedPaths(main, broken, keep),
                    sorted(actual));
        }
    }

    @Test
    public void missingDescendantOutputDoesNotSearchOtherOutputs() throws Exception {
        File project = temporaryFolder.newFolder("missing-descendant");
        File root = mkdirs(project, "src");
        File selected = mkdirs(root, "pkg");
        File nested = mkdirs(selected, "generated");
        touch(selected, "A.java");
        touch(mkdirs(nested, "pkg"), "G.java");
        File out = mkdirs(project, "out");
        File unrelated = mkdirs(project, "unrelated");
        File a = writeClass(mkdirs(out, "pkg"), "pkg.A", "A.java");
        writeClass(mkdirs(unrelated, "pkg"), "pkg.G", "G.java");
        Map<String, String> mappings = new LinkedHashMap<>();
        mappings.put(root.getAbsolutePath(), out.getAbsolutePath());
        mappings.put(nested.getAbsolutePath(), new File(project, "not-built").getAbsolutePath());
        assertEquals(Collections.singletonList(a.getAbsolutePath()), new SourceInputMaterializer().resolveTargets(
                new String[] { selected.getAbsolutePath() }, listOfFiles(out, unrelated),
                listOf(root.getAbsolutePath(), nested.getAbsolutePath()), mappings, null));
    }

    @Test
    public void parsesEachClassOncePerCallWithoutSharingSelectionDecisionsOrKeepingStaleMetadata() throws Exception {
        File project = temporaryFolder.newFolder("metadata-cache");
        File root = mkdirs(project, "src");
        File sources = mkdirs(root, "pkg");
        File aSource = touch(sources, "A.java");
        File bSource = touch(sources, "B.java");
        File out = mkdirs(project, "out");
        File classes = mkdirs(out, "pkg");
        File a = writeClass(classes, "pkg.A", "A.java");
        File b = writeClass(classes, "pkg.B", "B.java");
        File helper = writeClass(classes, "pkg.Helper", "A.java");
        File unknown = writeClassWithoutSource(classes, "pkg.Unknown");
        File corrupt = touch(classes, "Broken.class");
        Map<String, Integer> reads = new LinkedHashMap<>();
        SourceInputMaterializer materializer = new SourceInputMaterializer() {
            @Override
            JavaClass readClass(File file) throws IOException {
                reads.merge(file.getName(), 1, Integer::sum);
                return super.readClass(file);
            }
        };
        List<String> roots = Collections.singletonList(root.getAbsolutePath());
        List<File> outputs = Collections.singletonList(out);
        assertEquals(listOf(a.getAbsolutePath(), helper.getAbsolutePath(), b.getAbsolutePath()),
                materializer.resolveTargets(new String[] { aSource.getAbsolutePath(), bSource.getAbsolutePath() }, outputs, roots, null));
        assertEquals(5, reads.size());
        assertTrue(reads.values().stream().allMatch(count -> count == 1));
        reads.clear();
        // Unknown metadata is excluded for a file, included for a folder, even in the same call.
        assertEquals(sortedPaths(a, helper, b, unknown, corrupt), sorted(materializer.resolveTargets(
                new String[] { aSource.getAbsolutePath(), sources.getAbsolutePath() }, outputs, roots, null)));
        assertTrue(reads.values().stream().allMatch(count -> count == 1));
        writeClass(classes, "pkg.Helper", "B.java");
        reads.clear();
        assertEquals(Collections.singletonList(a.getAbsolutePath()), materializer.resolveTargets(
                new String[] { aSource.getAbsolutePath() }, outputs, roots, null));
        assertEquals(Integer.valueOf(1), reads.get("Helper.class"));
    }

    @Test
    public void checksSecondaryClassFamiliesAgainstEachSourceSharingAnOutput() throws Exception {
        File src = temporaryFolder.newFolder("src");
        File shared = temporaryFolder.newFolder("shared");
        File out = temporaryFolder.newFolder("bin");
        File pkg = mkdirs(src, "demo");
        Path localSource = touch(pkg, "Definitions.java").toPath();
        Path sharedSource = touch(mkdirs(shared, "demo"), "Definitions.java").toPath();
        Files.writeString(localSource, "package demo; class Keep { class Member {} } class Cash$Flow {}");
        Files.writeString(sharedSource, "package demo; class Keep$Foreign { class Part {} } "
                + "class Outside { Object a = new Object() { class Child {} }; "
                + "Object f() { class Local { class Member {} } return new Local(); } }");
        assertEquals(0, ToolProvider.getSystemJavaCompiler().run(null, null, null,
                "-proc:none", "-d", out.getPath(), localSource.toString(), sharedSource.toString()));

        Map<Path, Integer> lookups = new LinkedHashMap<>();
        Map<File, Integer> reads = new LinkedHashMap<>();
        SourceInputMaterializer materializer = new SourceInputMaterializer() {
            @Override
            ICompilationUnit findCompilationUnit(Path source, Path output, IProgressMonitor monitor) {
                assertEquals(out.toPath(), output);
                lookups.merge(source, 1, Integer::sum);
                if (source.equals(localSource)) {
                    return stubCompilationUnit(stubType("demo.Keep", null), stubType("demo.Cash$Flow", null));
                }
                assertEquals(sharedSource, source);
                return stubCompilationUnit(stubType("demo.Keep$Foreign", null), stubType("demo.Outside", null));
            }

            @Override
            JavaClass readClass(File file) throws IOException {
                reads.merge(file, 1, Integer::sum);
                return super.readClass(file);
            }
        };
        List<String> roots = List.of(src.getPath(), shared.getPath());
        Map<String, String> mappings = Map.of(src.getPath(), out.getPath(), shared.getPath(), out.getPath());
        File classes = new File(out, "demo");
        for (File selected : List.of(src, pkg)) {
            lookups.clear();
            reads.clear();
            List<String> actual = materializer.resolveTargets(new String[] { selected.getPath() },
                    List.of(out), roots, mappings, null);
            assertEquals(sortedPaths(new File(classes, "Keep.class"), new File(classes, "Keep$Member.class"),
                    new File(classes, "Cash$Flow.class")), sorted(actual));
            assertEquals(Map.of(localSource, 1), lookups);
            assertTrue(reads.values().stream().allMatch(count -> count == 1));
        }

        lookups.clear();
        reads.clear();
        ResolvedTargets both = materializer.resolveTargetsWithSources(
                new String[] { src.getPath(), shared.getPath() }, List.of(out), roots, mappings, List.of(), true, null);
        assertFalse(both.missingSourceOutputs);
        assertEquals(sortedPaths(classes.listFiles()), sorted(both.paths));
        assertEquals(localSource, both.verifiedSource("demo.Keep$Member"));
        assertEquals(localSource, both.verifiedSource("demo.Cash$Flow"));
        assertEquals(sharedSource, both.verifiedSource("demo.Keep$Foreign$Part"));

        SourcePathResolver resolver = new SourcePathResolver();
        Path owner = both.verifiedSource("demo.Outside");
        assertEquals(sharedSource, owner);
        String relative = "demo/Definitions.java";
        assertEquals(sharedSource.toString(), resolver.resolve(relative, roots, null, owner, null));
        assertEquals(localSource.toString(), resolver.resolve(relative, roots, null));
        assertNull(resolver.resolve(relative, List.of(), null, owner, null));
        assertEquals(Map.of(localSource, 1, sharedSource, 1), lookups);
        assertTrue(reads.values().stream().allMatch(count -> count == 1));
    }

    @Test
    public void projectAnalysisPreservesSourceOwnershipAndReportsMissingOutputs() throws Exception {
        Path local = temporaryFolder.newFolder("src").toPath();
        Path shared = temporaryFolder.newFolder("shared").toPath();
        Path output = temporaryFolder.newFolder("bin").toPath();
        Path first = Files.createDirectory(local.resolve("demo")).resolve("Definitions.java");
        Path owner = Files.createDirectory(shared.resolve("demo")).resolve("Definitions.java");
        Files.writeString(first, "package demo; class Keep {}");
        Files.writeString(owner,
                "package demo; class Outside { int fail() { Object o = null; return o.hashCode(); } }");
        assertEquals(0, ToolProvider.getSystemJavaCompiler().run(null, null, null,
                "-proc:none", "-d", output.toString(), first.toString(), owner.toString()));

        String json = new Gson().toJson(Map.of(
                "targetResolutionRoots", List.of(output.toString()),
                "sourcepaths", List.of(local.toString()),
                "sourceLookupPaths", List.of(local.toString(), shared.toString()),
                "sourceOutputs", Map.of(local.toString(), output.toString(), shared.toString(), output.toString())));
        var config = new ConfigValidator().validate(new ConfigParser().parse(json).getSchema()).getConfig();
        AnalysisInput[] inputs = {
                new AnalysisInput(AnalysisInput.Kind.SOURCE, local.toString(), List.of(), true),
                new AnalysisInput(AnalysisInput.Kind.SOURCE, shared.toString(), List.of(), true)
        };

        SourceInputMaterializer source = new SourceInputMaterializer() {
            @Override
            ICompilationUnit findCompilationUnit(Path path, Path root, IProgressMonitor monitor) {
                assertEquals(output, root);
                if (path.equals(first)) return stubCompilationUnit(stubType("demo.Keep", null));
                assertEquals(owner, path);
                return stubCompilationUnit(stubType("demo.Outside", null));
            }
        };
        var analyzer = new AnalyzerService(config, new InputMaterializer(source));
        var result = analyzer.analyzeToBugsWithWarnings(null, false, inputs);
        var bug = result.getBugs().stream()
                .filter(item -> "NP_ALWAYS_NULL".equals(item.getType()))
                .findFirst().orElseThrow();
        assertEquals("demo.Outside", bug.getClassName());
        assertEquals(owner.toString(), bug.getFullPath());
        assertTrue(result.getWarnings().isEmpty());

        Path keep = output.resolve("demo/Keep.class");
        byte[] compiled = Files.readAllBytes(keep);
        Files.delete(keep);
        var partial = analyzer.analyzeToBugsWithWarnings(null, false, inputs);
        assertTrue(partial.getBugs().stream().anyMatch(item -> owner.toString().equals(item.getFullPath())));
        assertEquals(1, partial.getWarnings().size());
        assertEquals("ANALYSIS_INCOMPLETE", partial.getWarnings().get(0).getCode());
        assertNull(partial.getBaselineXml());
        assertTrue(partial.getMissingClasses().isEmpty());

        Files.write(keep, compiled);
        var recovered = analyzer.analyzeToBugsWithWarnings(null, true, inputs);
        assertTrue(recovered.getWarnings().isEmpty());
        assertNotNull(recovered.getBaselineXml());
        assertTrue(recovered.getBaselineXml().contains("type=\"NP_ALWAYS_NULL\""));

        Files.delete(output.resolve("demo/Outside.class"));
        var missingShared = analyzer.analyzeToBugsWithWarnings(null, true, inputs);
        assertEquals("ANALYSIS_INCOMPLETE", missingShared.getWarnings().get(0).getCode());
        assertNull(missingShared.getBaselineXml());
    }

    @Test
    public void onlyReportsConfirmedMissingOutputsForMappedSources() throws Exception {
        File src = temporaryFolder.newFolder("src");
        File output = temporaryFolder.newFolder("classes");
        File pkg = mkdirs(src, "demo");
        touch(pkg, "Empty.java");
        touch(pkg, "Unknown.java");
        touch(pkg, "Definitions.java");
        File secondary = writeClassWithoutSource(mkdirs(output, "demo"), "demo.Secondary");
        var materializer = new SourceInputMaterializer() {
            @Override
            ICompilationUnit findCompilationUnit(Path path, Path root, IProgressMonitor monitor) {
                switch (path.getFileName().toString()) {
                    case "Empty.java":
                        return stubCompilationUnit(true);
                    case "Unknown.java":
                        return null;
                    case "Definitions.java":
                        return stubCompilationUnit(stubType("demo.Secondary", null));
                    default:
                        throw new AssertionError(path);
                }
            }
        };
        String[] inputs = { src.getPath() };
        var roots = List.of(src.getPath());
        var outputs = List.of(output);
        var mappings = Map.of(src.getPath(), output.getPath());
        assertFalse(materializer.resolveTargetsWithSources(
                inputs, outputs, roots, mappings, List.of(), true, null).missingSourceOutputs);
        Files.delete(secondary.toPath());
        assertFalse(materializer.resolveTargetsWithSources(
                inputs, outputs, roots, mappings, List.of(), false, null).missingSourceOutputs);
        assertFalse(materializer.resolveTargetsWithSources(
                inputs, outputs, roots, Map.of(), List.of(), true, null).missingSourceOutputs);
        assertTrue(materializer.resolveTargetsWithSources(
                inputs, outputs, roots, mappings, List.of(), true, null).missingSourceOutputs);
    }

    @Test
    public void distinguishesEmptyDeclarationsFromUnavailableSourceInfo() throws Exception {
        File src = temporaryFolder.newFolder("src");
        File output = temporaryFolder.newFolder("bin");
        File source = touch(mkdirs(src, "demo"), "Definitions.java");
        Files.writeString(source.toPath(), "package demo;");
        File outside = writeClass(mkdirs(output, "demo"), "demo.Outside", source.getName());

        ICompilationUnit knownEmpty = stubCompilationUnit(true);
        ICompilationUnit unknownStructure = stubCompilationUnit(false);
        List<String> fallback = List.of(outside.getPath());

        assertEquals(List.of(), resolveWithUnit(src, output, knownEmpty));
        assertEquals(fallback, resolveWithUnit(src, output, unknownStructure));
        assertEquals(fallback, resolveWithUnit(src, output, null));
    }

    @Test
    public void selectsSecondaryTypesUsingSavedSourceWhenEditorIsDirty() throws Exception {
        File src = temporaryFolder.newFolder("src");
        File output = temporaryFolder.newFolder("bin");
        File source = touch(mkdirs(src, "demo"), "Definitions.java");
        Files.writeString(source.toPath(), "package demo; class Saved {}");
        File pkg = mkdirs(output, "demo");
        File saved = writeClass(pkg, "demo.Saved", source.getName());
        File outside = writeClass(pkg, "demo.Outside", source.getName());
        ICompilationUnit editor = stubDirtyCompilationUnit(source);
        SourceInputMaterializer materializer = new SourceInputMaterializer() {
            @Override
            ICompilationUnit findCompilationUnit(Path path, Path root, IProgressMonitor monitor) {
                return editor;
            }
        };
        String[] inputs = { src.getPath() };
        List<String> roots = List.of(src.getPath());
        List<File> outputs = List.of(output);
        assertEquals(List.of(saved.getPath()), materializer.resolveTargets(inputs, outputs, roots, null));

        Files.writeString(source.toPath(), "\uFEFFpackage demo; class Saved {}");
        IProgressMonitor analysis = new NullProgressMonitor() {
            @Override
            public void beginTask(String name, int totalWork) {
                throw new AssertionError("Parsing must not restart the analysis monitor");
            }
        };
        assertEquals(List.of(saved.getPath()), materializer.resolveTargets(inputs, outputs, roots, analysis));

        IProgressMonitor cancelOnParse = new NullProgressMonitor() {
            @Override
            public IProgressMonitor slice(int work) {
                IProgressMonitor child = super.slice(work);
                setCanceled(true);
                return child;
            }
        };
        assertThrows(CancellationException.class,
                () -> materializer.resolveTargets(inputs, outputs, roots, cancelOnParse));

        // Keep the parent active so only the parser's own monitor can trigger cancellation.
        List<String> events = new ArrayList<>();
        IProgressMonitor cancelInParser = new NullProgressMonitor() {
            @Override
            public IProgressMonitor slice(int work) {
                return new NullProgressMonitor() {
                    @Override
                    public void beginTask(String name, int totalWork) {
                        events.add("begin");
                        throw new OperationCanceledException();
                    }

                    @Override
                    public void done() {
                        events.add("done");
                    }
                };
            }
        };
        assertThrows(CancellationException.class,
                () -> materializer.resolveTargets(inputs, outputs, roots, cancelInParser));
        assertEquals(List.of("begin", "done"), events);

        Files.writeString(source.toPath(), "package demo; class Outside {}");
        assertEquals(List.of(outside.getPath()), materializer.resolveTargets(inputs, outputs, roots, null));

        Files.writeString(source.toPath(), "package demo;");
        assertTrue(materializer.resolveTargets(inputs, outputs, roots, null).isEmpty());

        // Incomplete declarations and invalid UTF-8 both leave ownership unknown.
        Files.writeString(source.toPath(), "package demo; class Saved {} class ");
        ResolvedTargets fallback = materializer.resolveTargetsWithSources(
                inputs, outputs, roots, Map.of(), List.of(), false, null);
        assertEquals(sortedPaths(saved, outside), sorted(fallback.paths));
        assertNull(fallback.verifiedSource("demo.Saved"));
        assertNull(fallback.verifiedSource("demo.Outside"));
        Files.write(source.toPath(), new byte[] { (byte) 0xff });
        assertEquals(sortedPaths(saved, outside), sorted(materializer.resolveTargets(inputs, outputs, roots, null)));
    }

    @Test
    public void cancellationDuringMetadataReadDoesNotPoisonTheNextCall() throws Exception {
        File project = temporaryFolder.newFolder("cancel-cache");
        File root = mkdirs(project, "src");
        File source = touch(root, "A.java");
        File out = mkdirs(project, "out");
        File target = writeClass(out, "A", "A.java");
        NullProgressMonitor monitor = new NullProgressMonitor();
        SourceInputMaterializer materializer = new SourceInputMaterializer() {
            boolean first = true;
            @Override
            JavaClass readClass(File file) throws IOException {
                if (first) { first = false; monitor.setCanceled(true); }
                return super.readClass(file);
            }
        };
        try {
            materializer.resolveTargets(new String[] { source.getAbsolutePath() },
                    Collections.singletonList(out), Collections.singletonList(root.getAbsolutePath()), monitor);
            org.junit.Assert.fail("Expected cancellation");
        } catch (CancellationException expected) {
            monitor.setCanceled(false);
        }
        assertEquals(Collections.singletonList(target.getAbsolutePath()), materializer.resolveTargets(
                new String[] { source.getAbsolutePath() }, Collections.singletonList(out),
                Collections.singletonList(root.getAbsolutePath()), monitor));
    }

    private File writeClassWithoutSource(File parent, String className) throws Exception {
        ClassGen generated = new ClassGen(className, "java.lang.Object", "Unknown.java", Const.ACC_PUBLIC, null);
        for (org.apache.bcel.classfile.Attribute attribute : generated.getAttributes()) {
            if (attribute instanceof org.apache.bcel.classfile.SourceFile) generated.removeAttribute(attribute);
        }
        File file = new File(parent, className.substring(className.lastIndexOf('.') + 1) + ".class");
        generated.getJavaClass().dump(file.getAbsolutePath());
        return file;
    }

    @Test
    public void compilationUnitRejectsTheWholeSetWhenAnotherSourceReusesAnOutputPath() throws Exception {
        File output = temporaryFolder.newFolder("classes").getCanonicalFile();
        File keep = writeClass(output, "Keep", "Definitions.java");
        File moved = writeClass(output, "Broken", "Definitions.java");
        var generated = List.of(keep.toPath(), moved.toPath());
        var materializer = new CompilationUnitInputMaterializer();
        IType keepType = stubType("Keep", null);
        IType brokenType = stubType("Broken", null);
        ICompilationUnit unit = stubCompilationUnit(keepType, brokenType);
        assertEquals(sortedPaths(keep, moved),
                materializer.verifiedTargets(unit, "Definitions.java", output.toPath(), generated, null));

        // A move between two Definitions.java files keeps the same SourceFile attribute.
        assertTrue(materializer.verifiedTargets(stubCompilationUnit(keepType), "Definitions.java",
                output.toPath(), generated, null).isEmpty());

        writeClass(output, "Broken", "Other.java");
        assertTrue(materializer.verifiedTargets(unit, "Definitions.java", output.toPath(), generated, null).isEmpty());
        writeClassWithoutSource(output, "Broken");
        assertTrue(materializer.verifiedTargets(unit, "Definitions.java", output.toPath(), generated, null).isEmpty());
    }

    @Test
    public void compilationUnitRejectsMissingMemberClassEvenWhenTopLevelClassExists() throws Exception {
        File output = temporaryFolder.newFolder("classes").getCanonicalFile();
        File holder = writeClass(output, "Holder", "Definitions.java");
        var generated = List.of(holder.toPath());
        var materializer = new CompilationUnitInputMaterializer();
        IType owner = stubType("Holder", null);
        IType member = stubType("Holder$Helper", owner);
        assertEquals(List.of(holder.getPath()), materializer.verifiedTargets(
                stubCompilationUnit(owner), "Definitions.java", output.toPath(), generated, null));
        assertTrue("Missing Holder$Helper.class must skip the entire unit", materializer.verifiedTargets(
                stubCompilationUnit(owner, member), "Definitions.java", output.toPath(), generated, null).isEmpty());
    }

    private static ICompilationUnit stubDirtyCompilationUnit(File source) {
        IFile file = (IFile) Proxy.newProxyInstance(IFile.class.getClassLoader(), new Class<?>[] { IFile.class },
                (proxy, method, args) -> {
                    if ("getCharset".equals(method.getName())) return StandardCharsets.UTF_8.name();
                    if ("getContents".equals(method.getName())) {
                        return new ByteArrayInputStream(Files.readAllBytes(source.toPath()));
                    }
                    throw new AssertionError(method);
                });
        return (ICompilationUnit) Proxy.newProxyInstance(ICompilationUnit.class.getClassLoader(),
                new Class<?>[] { ICompilationUnit.class }, (proxy, method, args) -> {
                    if ("hasUnsavedChanges".equals(method.getName())) return true;
                    if ("getResource".equals(method.getName())) return file;
                    if ("getJavaProject".equals(method.getName())) return null;
                    if ("getType".equals(method.getName())) return stubType("demo." + args[0], null);
                    throw new AssertionError(method);
                });
    }

    private static ICompilationUnit stubCompilationUnit(IType... types) {
        return stubCompilationUnit(true, types);
    }

    private static ICompilationUnit stubCompilationUnit(boolean structureKnown, IType... types) {
        return (ICompilationUnit) Proxy.newProxyInstance(ICompilationUnit.class.getClassLoader(),
                new Class<?>[] { ICompilationUnit.class }, (proxy, method, args) -> {
                    if ("hasUnsavedChanges".equals(method.getName())) return false;
                    if ("isStructureKnown".equals(method.getName())) return structureKnown;
                    if ("getAllTypes".equals(method.getName())) return types;
                    if ("getTypes".equals(method.getName())) {
                        return Arrays.stream(types)
                                .filter(type -> type.getDeclaringType() == null)
                                .toArray(IType[]::new);
                    }
                    throw new AssertionError(method);
                });
    }

    private static IType stubType(String name, IType owner) {
        return (IType) Proxy.newProxyInstance(IType.class.getClassLoader(), new Class<?>[] { IType.class },
                (proxy, method, args) -> {
                    if ("getFullyQualifiedName".equals(method.getName())) return name;
                    if ("getDeclaringType".equals(method.getName())) return owner;
                    throw new AssertionError(method);
                });
    }

    @Test
    public void javaFileIncludesSecondaryTopLevelClassWithoutBasenameAnchor() throws Exception {
        File project = temporaryFolder.newFolder("secondary");
        File sourceRoot = mkdirs(project, "src");
        File outputRoot = mkdirs(project, "out");
        File sourceFile = touch(mkdirs(sourceRoot, "demo"), "Definitions.java");
        File outputPackage = mkdirs(outputRoot, "demo");
        File first = writeClass(outputPackage, "demo.A", "Definitions.java");
        File second = writeClass(outputPackage, "demo.Helper", "Definitions.java");
        writeClass(outputPackage, "demo.Other", "Other.java");
        assertEquals(sortedPaths(first, second), sorted(resolve(sourceFile, outputRoot, sourceRoot)));
    }

    @Test
    public void mappedPackageUsesOnlyItsDeclaredOutputAndIncludesSecondaryClasses() throws Exception {
        File project = temporaryFolder.newFolder("mapped-package");
        File sourceRoot = mkdirs(project, "src");
        File sourceDir = mkdirs(sourceRoot, "demo");
        File sourceFile = touch(sourceDir, "A.java");
        File correct = mkdirs(project, "correct");
        File wrong = mkdirs(project, "wrong");
        File correctPackage = mkdirs(correct, "demo");
        File first = writeClass(correctPackage, "demo.A", "A.java");
        File helper = writeClass(correctPackage, "demo.Helper", "A.java");
        writeClass(mkdirs(wrong, "demo"), "demo.A", "A.java");
        Map<String, String> mapping = Collections.singletonMap(sourceRoot.getAbsolutePath(), correct.getAbsolutePath());
        SourceInputMaterializer materializer = new SourceInputMaterializer();
        for (File selected : new File[] { sourceDir, sourceFile }) {
            assertEquals(sortedPaths(first, helper), sorted(materializer.resolveTargets(
                    new String[] { selected.getAbsolutePath() }, Arrays.asList(wrong, correct),
                    Collections.singletonList(sourceRoot.getAbsolutePath()), mapping, null)));
        }
    }

    @Test
    public void mappedPackageRetainsClassesWithoutSourceFileDebugInformation() throws Exception {
        File project = temporaryFolder.newFolder("no-debug");
        File sourceRoot = mkdirs(project, "src");
        File sourceDir = mkdirs(sourceRoot, "demo");
        touch(sourceDir, "A.java");
        File output = mkdirs(project, "out");
        File outputPackage = mkdirs(output, "demo");
        ClassGen generated = new ClassGen("demo.Helper", "java.lang.Object", "A.java", Const.ACC_PUBLIC, null);
        for (org.apache.bcel.classfile.Attribute attribute : generated.getAttributes()) {
            if (attribute instanceof org.apache.bcel.classfile.SourceFile) generated.removeAttribute(attribute);
        }
        File helper = new File(outputPackage, "Helper.class");
        generated.getJavaClass().dump(helper.getAbsolutePath());
        List<String> actual = new SourceInputMaterializer().resolveTargets(
                new String[] { sourceDir.getAbsolutePath() }, Collections.singletonList(output),
                Collections.singletonList(sourceRoot.getAbsolutePath()),
                Collections.singletonMap(sourceRoot.getAbsolutePath(), output.getAbsolutePath()), null);
        assertEquals(Collections.singletonList(helper.getAbsolutePath()), actual);
    }

    @Test
    public void recursivelyCollectsCaseInsensitiveClassJarAndZipTargets() throws Exception {
        File root = temporaryFolder.newFolder("targets");
        File nested = new File(root, "nested");
        assertTrue(nested.mkdirs());

        File classFile = touch(root, "Foo.CLASS");
        File jarFile = touch(nested, "app.JAR");
        File zipFile = touch(root, "lib.ZIP");
        touch(root, "notes.txt");

        List<String> actual = new SourceInputMaterializer().resolveTargets(
                new String[] { root.getAbsolutePath() },
                Collections.emptyList()
        );

        assertEquals(sortedPaths(classFile, jarFile, zipFile), sorted(actual));
    }

    @Test
    public void resolvesJavaFileUsingConfiguredSourcepath() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "generated-sources");
        File outputRoot = mkdirs(project, "target/classes");
        File sourceFile = touch(mkdirs(sourceRoot, "demo"), "Repro.java");
        File outputPackage = mkdirs(outputRoot, "demo");
        File classFile = touch(outputPackage, "Repro.class");
        File innerClassFile = touch(outputPackage, "Repro$Inner.class");
        File anonymousClassFile = touch(outputPackage, "Repro$1.class");
        touch(outputPackage, "ReproOther.class");
        touch(outputPackage, "Other.class");

        List<String> actual = resolve(sourceFile, outputRoot, sourceRoot);

        assertEquals(sortedPaths(classFile, anonymousClassFile, innerClassFile), sorted(actual));
    }

    @Test
    public void prefersLongestConfiguredSourcepathForJavaFile() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File broadSourceRoot = mkdirs(project, "generated-sources");
        File narrowSourceRoot = mkdirs(broadSourceRoot, "demo");
        File outputRoot = mkdirs(project, "target/classes");
        File sourceFile = touch(narrowSourceRoot, "Repro.java");
        File broadClassFile = touch(mkdirs(outputRoot, "demo"), "Repro.class");
        File narrowClassFile = touch(outputRoot, "Repro.class");

        List<String> actual = resolve(
                sourceFile,
                outputRoot,
                listOf(broadSourceRoot.getAbsolutePath(), narrowSourceRoot.getAbsolutePath())
        );

        assertEquals(Collections.singletonList(narrowClassFile.getAbsolutePath()), actual);
        assertTrue(broadClassFile.exists());
    }

    @Test
    public void doesNotFallBackToBroaderSourcepathWhenLongestCandidateHasNoClass() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File broadSourceRoot = mkdirs(project, "generated-sources");
        File narrowSourceRoot = mkdirs(broadSourceRoot, "demo");
        File outputRoot = mkdirs(project, "target/classes");
        File sourceFile = touch(narrowSourceRoot, "Repro.java");
        touch(mkdirs(outputRoot, "demo"), "Repro.class");

        List<String> actual = resolve(
                sourceFile,
                outputRoot,
                listOf(broadSourceRoot.getAbsolutePath(), narrowSourceRoot.getAbsolutePath())
        );

        assertEquals(Collections.emptyList(), actual);
    }

    @Test
    public void keepsMarkerFallbackWhenSourcepathDoesNotMatchJavaFile() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "src/main/java");
        File outputRoot = mkdirs(project, "target/classes");
        File sourceFile = touch(mkdirs(sourceRoot, "demo"), "Repro.java");
        File classFile = touch(mkdirs(outputRoot, "demo"), "Repro.class");

        List<String> actual = resolve(
                sourceFile,
                outputRoot,
                Collections.singletonList(new File(project, "other-source").getAbsolutePath())
        );

        assertEquals(Collections.singletonList(classFile.getAbsolutePath()), actual);
    }

    @Test
    public void doesNotResolveJavaFileByBasenameWhenConfiguredSourcepathCandidateFails() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "generated-sources");
        File outputRoot = mkdirs(project, "target/classes");
        File sourceFile = touch(mkdirs(sourceRoot, "demo"), "Repro.java");
        touch(mkdirs(outputRoot, "other"), "Repro.class");

        List<String> actual = resolve(sourceFile, outputRoot, sourceRoot);

        assertEquals(Collections.emptyList(), actual);
    }

    @Test
    public void sourcePackageDirectoryOnlyCollectsMappedClasses() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "generated-sources");
        File sourceDir = mkdirs(sourceRoot, "demo");
        File outputRoot = mkdirs(project, "target/classes");
        touch(sourceDir, "Repro.java");
        File outputPackage = mkdirs(outputRoot, "demo");
        File classFile = writeClass(outputPackage, "demo.Repro", "Repro.java");
        File secondaryClassFile = writeClass(outputPackage, "demo.Helper", "Repro.java");
        writeClass(outputPackage, "demo.Old", "Old.java");

        List<String> actual = resolve(sourceDir, outputRoot, sourceRoot);

        assertEquals(sortedPaths(classFile, secondaryClassFile), sorted(actual));
    }

    @Test
    public void bytecodeOnlyDirectoryUnderConfiguredSourcepathFallsBackToDirectCollection() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "src/main/java");
        File selectedDir = mkdirs(sourceRoot, "lib");
        File outputRoot = mkdirs(project, "target/classes");
        File classFile = touch(selectedDir, "Library.class");
        File jarFile = touch(selectedDir, "library.jar");
        File zipFile = touch(selectedDir, "archive.zip");
        touch(mkdirs(outputRoot, "other"), "Other.class");

        List<String> actual = resolve(selectedDir, outputRoot, sourceRoot);

        assertEquals(sortedPaths(classFile, jarFile, zipFile), sorted(actual));
    }

    @Test
    public void sourceDirectoryMappingExcludesArchivesFromMappedOutputPackage() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "generated-sources");
        File sourceDir = mkdirs(sourceRoot, "demo");
        File outputRoot = mkdirs(project, "target/classes");
        File outputPackage = mkdirs(outputRoot, "demo");
        touch(sourceDir, "Repro.java");
        File classFile = touch(outputPackage, "Repro.class");
        touch(outputPackage, "library.jar");
        touch(outputPackage, "archive.zip");

        List<String> actual = resolve(sourceDir, outputRoot, sourceRoot);

        assertEquals(Collections.singletonList(classFile.getAbsolutePath()), actual);
    }

    @Test
    public void markerLikeBytecodeOnlyDirectoriesFallBackToDirectCollection() throws Exception {
        int index = 0;
        for (String relativeSourceLikePath : listOf(
                "src/lib",
                "src/main/java/lib",
                "src/main/resources/lib",
                "generated/java"
        )) {
            File project = temporaryFolder.newFolder("project-" + index++);
            File selectedDir = mkdirs(project, relativeSourceLikePath);
            File outputRoot = mkdirs(project, "target/classes");
            File classFile = touch(selectedDir, "Library.class");
            File jarFile = touch(selectedDir, "library.jar");
            File zipFile = touch(selectedDir, "archive.zip");
            touch(mkdirs(outputRoot, "other"), "Other.class");

            List<String> actual = resolve(selectedDir, outputRoot, Collections.emptyList());

            assertEquals(sortedPaths(classFile, jarFile, zipFile), sorted(actual));
        }
    }

    @Test
    public void sourcepathRootDirectoryOnlyCollectsMappedClasses() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "generated-sources");
        File outputRoot = mkdirs(project, "target/classes");
        File sourcePackage = mkdirs(sourceRoot, "demo");
        File outputPackage = mkdirs(outputRoot, "demo");
        File otherOutput = mkdirs(outputRoot, "other");
        touch(sourcePackage, "Repro.java");
        File classFile = touch(outputPackage, "Repro.class");
        File innerClassFile = touch(outputPackage, "Repro$Inner.class");
        File anonymousClassFile = touch(outputPackage, "Repro$1.class");
        touch(outputPackage, "ReproOther.class");
        touch(otherOutput, "Other.class");
        touch(sourcePackage, "Missing.java");
        touch(sourcePackage, "library.jar");
        touch(otherOutput, "Missing.class");

        List<String> actual = resolve(sourceRoot, outputRoot, sourceRoot);

        assertEquals(sortedPaths(classFile, anonymousClassFile, innerClassFile), sorted(actual));
    }

    @Test
    public void exactJavaSourceRootDirectoryMapsToOutputClasses() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "generated/java");
        File outputRoot = mkdirs(project, "target/classes");
        File sourcePackage = mkdirs(sourceRoot, "demo");
        touch(sourcePackage, "Repro.java");
        touch(sourcePackage, "library.jar");
        File classFile = touch(mkdirs(outputRoot, "demo"), "Repro.class");

        List<String> actual = resolve(sourceRoot, outputRoot, Collections.emptyList());

        assertEquals(Collections.singletonList(classFile.getAbsolutePath()), sorted(actual));
    }

    @Test
    public void markerSourceRootDirectoryVariantsDoNotExpandToEntireOutputRoot() throws Exception {
        File project = temporaryFolder.newFolder("project");
        File sourceRoot = mkdirs(project, "src/main/java");
        File outputRoot = mkdirs(project, "target/classes");
        File sourcePackage = mkdirs(sourceRoot, "demo");
        touch(sourcePackage, "Repro.java");
        touch(sourcePackage, "library.jar");
        File classFile = touch(mkdirs(outputRoot, "demo"), "Repro.class");
        touch(mkdirs(outputRoot, "other"), "Other.class");

        for (String sourceRootPath : listOf(
                sourceRoot.getAbsolutePath(),
                sourceRoot.getAbsolutePath() + File.separator,
                sourceRoot.getAbsolutePath() + File.separator + "."
        )) {
            List<String> actual = resolve(sourceRootPath, outputRoot, Collections.emptyList());

            assertEquals(Collections.singletonList(classFile.getAbsolutePath()), sorted(actual));
        }
    }

    @Test
    public void projectDirectoryMapsAllConfiguredSourceRootsToTheirOutputs() throws Exception {
        File project = temporaryFolder.newFolder("project-aggregate");
        File mainSource = mkdirs(project, "src/main/java");
        File linkedSource = temporaryFolder.newFolder("linked-source");
        File mainOutput = mkdirs(project, "target/classes");
        File linkedOutput = mkdirs(project, "target/generated-classes");
        File mainFile = touch(mkdirs(mainSource, "demo"), "Main.java");
        File linkedFile = touch(mkdirs(linkedSource, "generated"), "Generated.java");
        File mainClass = touch(mkdirs(mainOutput, "demo"), "Main.class");
        File linkedClass = touch(mkdirs(linkedOutput, "generated"), "Generated.class");
        touch(mkdirs(mainOutput, "generated"), "Generated.class");
        Map<String, String> sourceOutputs = new LinkedHashMap<>();
        sourceOutputs.put(mainSource.getAbsolutePath(), mainOutput.getAbsolutePath());
        sourceOutputs.put(linkedSource.getAbsolutePath(), linkedOutput.getAbsolutePath());

        List<String> actual = new SourceInputMaterializer().resolveTargets(
                new String[] { project.getAbsolutePath() },
                listOfFiles(mainOutput, linkedOutput),
                listOf(mainSource.getAbsolutePath(), linkedSource.getAbsolutePath()),
                sourceOutputs,
                null
        );

        assertEquals(sortedPaths(mainClass, linkedClass), sorted(actual));
        assertTrue(mainFile.isFile());
        assertTrue(linkedFile.isFile());
    }

    private File touch(File parent, String name) throws Exception {
        File file = new File(parent, name);
        assertTrue(file.createNewFile());
        return file;
    }

    private File writeClass(File parent, String className, String sourceFileName) throws Exception {
        File file = new File(parent, className.substring(className.lastIndexOf('.') + 1) + ".class");
        new ClassGen(
                className,
                "java.lang.Object",
                sourceFileName,
                Const.ACC_PUBLIC | Const.ACC_SUPER,
                null
        ).getJavaClass().dump(file);
        return file;
    }

    private List<String> resolveWithUnit(File src, File output, ICompilationUnit unit) throws Exception {
        SourceInputMaterializer materializer = new SourceInputMaterializer() {
            @Override
            ICompilationUnit findCompilationUnit(Path path, Path root, IProgressMonitor monitor) {
                return unit;
            }
        };
        return materializer.resolveTargets(new String[] { src.getPath() },
                List.of(output), List.of(src.getPath()), null);
    }

    private List<String> resolve(File input, File outputRoot, File sourceRoot) throws Exception {
        return resolve(
                input,
                outputRoot,
                Collections.singletonList(sourceRoot.getAbsolutePath())
        );
    }

    private List<String> resolve(File input, File outputRoot, List<String> sourcepaths) throws Exception {
        return resolve(input.getAbsolutePath(), outputRoot, sourcepaths);
    }

    private List<String> resolve(String inputPath, File outputRoot, List<String> sourcepaths) throws Exception {
        return new SourceInputMaterializer().resolveTargets(
                new String[] { inputPath },
                Collections.singletonList(outputRoot),
                sourcepaths,
                null
        );
    }

    private File mkdirs(File parent, String relativePath) {
        File dir = new File(parent, relativePath);
        assertTrue(dir.mkdirs());
        return dir;
    }

    private List<String> listOf(String... values) {
        List<String> result = new ArrayList<>();
        Collections.addAll(result, values);
        return result;
    }

    private List<File> listOfFiles(File... values) {
        List<File> result = new ArrayList<>();
        Collections.addAll(result, values);
        return result;
    }

    private List<String> sortedPaths(File... files) {
        List<String> paths = new ArrayList<>();
        for (File file : files) {
            paths.add(file.getAbsolutePath());
        }
        Collections.sort(paths);
        return paths;
    }

    private List<String> sorted(List<String> values) {
        List<String> copy = new ArrayList<>(values);
        Collections.sort(copy);
        return copy;
    }
}
