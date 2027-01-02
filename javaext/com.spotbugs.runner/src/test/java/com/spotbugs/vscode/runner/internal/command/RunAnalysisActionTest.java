package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeNoException;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;

import javax.tools.ToolProvider;

import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.junit.runners.Parameterized;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import com.spotbugs.vscode.runner.api.AnalysisReportSummary;
import com.spotbugs.vscode.runner.api.BugInfo;
import com.spotbugs.vscode.runner.api.CommandWarning;
import com.spotbugs.vscode.runner.internal.AnalysisInput;
import com.spotbugs.vscode.runner.internal.AnalyzerService;
import com.spotbugs.vscode.runner.internal.SpotBugsAnalysisResult;
import com.spotbugs.vscode.runner.internal.config.AnalysisConfig;
import com.spotbugs.vscode.runner.internal.fixtures.NegativeShiftFixture;

@RunWith(Parameterized.class)
public class RunAnalysisActionTest {

    private static final String FIXTURE_SOURCE_PATH =
            NegativeShiftFixture.class.getName().replace('.', '/') + ".java";

    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    @Parameterized.Parameters(name = "{0}")
    public static Object[][] commands() {
        return new Object[][] {
            {RunAnalysisAction.Command.SOURCES, AnalysisInput.Kind.SOURCE, "java.spotbugs.analyzeSources"},
            {RunAnalysisAction.Command.ARTIFACTS, AnalysisInput.Kind.ARTIFACT, "java.spotbugs.analyzeArtifacts"}
        };
    }

    private final RunAnalysisAction.Command command;
    private final AnalysisInput.Kind inputKind;
    private final String expectedId;

    public RunAnalysisActionTest(RunAnalysisAction.Command command, AnalysisInput.Kind inputKind, String expectedId) {
        this.command = command;
        this.inputKind = inputKind;
        this.expectedId = expectedId;
    }

    @Test
    public void executeWrapsAnalyzerFailuresWithRootCauseAsAnalysisFailedEnvelope() throws Exception {
        RunAnalysisAction action = new RunAnalysisAction(command, config -> new AnalyzerService(config) {
            @Override
            public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor monitor, boolean includeBaselineXml, AnalysisInput[] inputs) {
                throw new RuntimeException("outer", new IllegalStateException("inner"));
            }
        });

        JsonObject response = execute(action, "/workspace/build/classes",
                validRequest("/workspace/build/classes").toString());
        JsonObject stats = response.getAsJsonObject("stats");

        assertEquals(0, response.getAsJsonArray("results").size());
        assertEquals("ANALYSIS_FAILED", firstError(response).get("code").getAsString());
        assertEquals("inner", firstError(response).get("message").getAsString());
        assertEquals("/workspace/build/classes", stats.get("target").getAsString());
        assertTrue(stats.get("durationMs").getAsLong() >= 0L);
        assertEquals(0, stats.get("findingCount").getAsInt());
        assertTrue(stats.get("spotbugsVersion").getAsString().length() > 0);
        assertEquals(0, stats.get("targetResolutionRootCount").getAsInt());
        assertEquals(0, stats.get("runtimeClasspathCount").getAsInt());
        assertEquals(0, stats.get("extraAuxClasspathCount").getAsInt());
        assertEquals(0, stats.get("auxClasspathCount").getAsInt());
        assertEquals(0, stats.get("targetCount").getAsInt());
        assertEquals(0, stats.get("pluginCount").getAsInt());
    }

    @Test
    public void executeWrapsLinkageErrorsAsAnalysisFailedEnvelope() {
        RunAnalysisAction action = new RunAnalysisAction(command, config -> new AnalyzerService(config) {
            @Override
            public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor monitor, boolean includeBaselineXml, AnalysisInput[] inputs) {
                throw new NoClassDefFoundError("missing detector dependency");
            }
        });

        JsonObject response = execute(action, "/workspace/build/classes",
                validRequest("/workspace/build/classes").toString());
        JsonObject stats = response.getAsJsonObject("stats");

        assertEquals("ANALYSIS_FAILED", firstError(response).get("code").getAsString());
        assertEquals("missing detector dependency", firstError(response).get("message").getAsString());
        assertEquals("/workspace/build/classes", stats.get("target").getAsString());
        assertTrue(stats.get("durationMs").getAsLong() >= 0L);
        assertEquals(0, stats.get("findingCount").getAsInt());
    }

    @Test
    public void executeIdentifiesDirectAndWrappedMissingMethods() {
        String path = "/workspace/build/classes";
        String signature = "java.util.List example.Detector.methods()";
        for (boolean wrapped : new boolean[] { false, true }) {
            RunAnalysisAction action = new RunAnalysisAction(command, config -> new AnalyzerService(config) {
                @Override
                public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor monitor,
                        boolean includeBaselineXml, AnalysisInput[] inputs) {
                    NoSuchMethodError error = new NoSuchMethodError(signature);
                    if (wrapped) throw new RuntimeException("Analysis failed", error);
                    throw error;
                }
            });

            JsonObject response = execute(action, path, validRequest(path).toString());
            JsonObject error = firstError(response);
            assertEquals("ANALYSIS_NO_SUCH_METHOD", error.get("code").getAsString());
            assertEquals(signature, error.get("message").getAsString());
        }
    }

    @Test
    public void executeReportsFindingsAndReportMetadata() {
        RunAnalysisAction action = new RunAnalysisAction(command, config -> new AnalyzerService(config) {
            @Override
            public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor monitor,
                    boolean includeBaselineXml, AnalysisInput[] inputs) {
                assertTrue(includeBaselineXml);
                return new SpotBugsAnalysisResult(
                        Collections.nCopies(2, (BugInfo) null),
                        Collections.emptyList(),
                        new AnalysisReportSummary(1200, 4, 2),
                        "{\"version\":\"2.1.0\",\"runs\":[]}",
                        "<?xml version=\"1.0\"?><BugCollection/>",
                        Collections.singletonList("com.example.Missing")
                );
            }
        });

        JsonObject request = validRequest("/workspace/build/classes");
        request.addProperty("includeBaselineXml", true);
        JsonObject response = execute(action, "/workspace/build/classes", request.toString());

        assertEquals("com.example.Missing", response.getAsJsonArray("missingClasses").get(0).getAsString());
        assertFalse(response.has("warnings"));
        assertEquals(1200, response.getAsJsonObject("reportSummary").get("analyzedCodeSize").getAsInt());
        assertFalse(response.getAsJsonObject("reportSummary").has("analyzedClassNames"));
        assertEquals(0, response.getAsJsonArray("errors").size());
        assertEquals(2, response.getAsJsonArray("results").size());
        assertEquals(2, response.getAsJsonObject("stats").get("findingCount").getAsInt());
        assertEquals("2.1.0", JsonParser.parseString(response.get("nativeSarif").getAsString())
                .getAsJsonObject().get("version").getAsString());
        assertTrue(response.get("baselineXml").getAsString().contains("BugCollection"));
    }

    @Test
    public void reportsAnalyzedClassNamesWithoutRequestingBaselineXml() throws Exception {
        Path output = temporary.newFolder("classes").toPath();
        copyFixture(output);
        String path = output.toString();
        JsonObject request = validRequest(path);
        request.addProperty("priorityThreshold", 20);
        request.addProperty("includeAnalyzedClassNames", true);
        JsonObject response = execute(new RunAnalysisAction(command), path, request.toString());

        assertEquals(0, response.getAsJsonArray("errors").size());
        assertEquals(1, response.getAsJsonArray("results").size());
        assertFalse(response.has("baselineXml"));
        JsonObject summary = response.getAsJsonObject("reportSummary");
        assertFalse(summary.has("analyzedSourcePaths"));
        assertFalse(summary.has("unknownSourcePackages"));
        assertFalse(summary.has("analyzedOutputDepth"));
        assertStringArray(summary, "analyzedClassNames", NegativeShiftFixture.class.getName());
    }

    @Test
    public void reportsKnownSourcePathsWithoutRequestingBaselineXml() throws Exception {
        String path = fixtureClassFile().toString();
        JsonObject request = validRequest(path);
        request.addProperty("priorityThreshold", 20);
        request.addProperty("includeAnalyzedSourcePaths", true);
        JsonObject response = execute(new RunAnalysisAction(command), path, request.toString());

        assertFalse(response.has("baselineXml"));
        JsonObject summary = response.getAsJsonObject("reportSummary");
        assertStringArray(summary, "analyzedSourcePaths", FIXTURE_SOURCE_PATH);
        assertFalse(summary.has("unknownSourcePackages"));
        assertFalse(summary.has("analyzedOutputDepth"));
    }

    @Test
    public void reportsEmptySourcePathsWhenAllSourceFilesAreUnknown() throws Exception {
        Path output = compileWithoutDebugInfo(
                "package demo.extra; class Shift { public int shift(int value) { return value << -1; } }");
        JsonObject summary = analyzeFolder(output);
        assertStringArray(summary, "analyzedSourcePaths");
        assertStringArray(summary, "unknownSourcePackages", "demo.extra");
        assertSourceOnlyOutputDepth(summary, 0);
    }

    @Test
    public void outputDepthRequiresOneConsistentClassLayout() throws Exception {
        Path output = temporary.newFolder("classes").toPath();
        copyFixture(output);
        assertSourceOnlyOutputDepth(analyzeFolder(output.resolve("com/spotbugs")), 2);

        copyFixture(output.resolve("other"));
        assertFalse(analyzeFolder(output).has("analyzedOutputDepth"));
    }

    @Test
    public void mixedOutputReportsOnlyLooseClassDepthWhenTheArchiveHasNoFindings() throws Exception {
        // Verifying the output layout must also account for Plain.class, which has no findings.
        Path output = compile("package demo; class Plain {}", "-g");
        copyFixture(output);
        Path selection = output.resolve("com/spotbugs");
        new JarOutputStream(Files.newOutputStream(selection.resolve("empty.jar"))).close();
        JsonObject rootSummary = analyzeFolder(output);
        assertEquals(2, rootSummary.get("analyzedClassCount").getAsInt());
        assertLooseClassDepth(rootSummary, 0);

        try (JarOutputStream jar = new JarOutputStream(Files.newOutputStream(selection.resolve("library.ZIP")))) {
            jar.putNextEntry(new JarEntry("demo/Plain.class"));
            Files.copy(output.resolve("demo/Plain.class"), jar);
        }
        JsonObject summary = analyzeFolder(selection);
        assertEquals(2, summary.get("analyzedClassCount").getAsInt());
        assertLooseClassDepth(summary, 2);
    }

    @Test
    public void mixedFindingsReportOnlyDistinctLooseSourcePaths() throws Exception {
        Path output = compile(
                "package app; class Shift { public int shift(int value) { return value << -1; } }"
                        + " class Other { public int shift(int value) { return value << -1; } }", "-g");
        // Put loose findings on both sides of the JAR fixture in SpotBugs' class order.
        Path last = temporary.newFile("Last.java").toPath();
        Files.writeString(last, "package z; class Last { public int shift(int value) { return value << -1; } }");
        assertEquals(0, ToolProvider.getSystemJavaCompiler().run(null, null, null,
                "-proc:none", "-g", "-d", output.toString(), last.toString()));
        writeFixtureJar(output.resolve("library.jar"));
        JsonObject response = analyzeWithSourcePaths(output, 4);
        List<String> jarLocations = new ArrayList<>();
        for (var result : response.getAsJsonArray("results")) {
            JsonObject bug = result.getAsJsonObject();
            if (!bug.has("jarMethodLocation")) continue;
            assertEquals(new JsonPrimitive(true), bug.get("jarMethodLocation"));
            jarLocations.add(bug.get("realSourcePath").getAsString());
        }
        assertEquals(List.of(FIXTURE_SOURCE_PATH), jarLocations);
        JsonObject summary = response.getAsJsonObject("reportSummary");
        assertFalse(summary.has("analyzedOutputDepth"));
        assertFalse(summary.has("looseClassOutputDepth"));
        if (inputKind == AnalysisInput.Kind.SOURCE) {
            JsonObject mixed = summary.getAsJsonObject("mixedOutput");
            assertEquals(0, mixed.get("depth").getAsInt());
            JsonArray paths = mixed.getAsJsonArray("looseSourcePaths");
            assertEquals(2, paths.size());
            assertTrue(paths.contains(new JsonPrimitive("app/Definitions.java")));
            assertTrue(paths.contains(new JsonPrimitive("z/Last.java")));
        } else {
            assertFalse(summary.has("mixedOutput"));
        }

        Files.delete(output.resolve("app/Shift.class"));
        Files.delete(output.resolve("app/Other.class"));
        Files.delete(output.resolve("z/Last.class"));
        JsonObject jarOnly = analyzeWithSourcePaths(output, 1);
        assertEquals(new JsonPrimitive(true), jarOnly.getAsJsonArray("results").get(0)
                .getAsJsonObject().get("jarMethodLocation"));
        JsonObject archiveOnly = jarOnly.getAsJsonObject("reportSummary");
        assertFalse(archiveOnly.has("mixedOutput"));
        assertFalse(archiveOnly.has("looseClassOutputDepth"));
        assertFalse(archiveOnly.has("analyzedOutputDepth"));
    }

    @Test
    public void jarAndLooseFindingsSharingASourcePathKeepTheirOwnOrigins() throws Exception {
        Path output = compile(
                "package app; class Loose { int shift(int n) { return n << -1; } }"
                        + " class Archived { int shift(int n) { return n << -1; } }", "-g");
        Path archived = output.resolve("app/Archived.class");
        try (var jar = new JarOutputStream(Files.newOutputStream(output.resolve("library.jar")))) {
            jar.putNextEntry(new JarEntry("app/Archived.class"));
            Files.copy(archived, jar);
        }
        Files.delete(archived);

        JsonObject response = analyzeWithSourcePaths(output, 2);
        List<String> classes = new ArrayList<>();
        for (var result : response.getAsJsonArray("results")) {
            JsonObject bug = result.getAsJsonObject();
            assertEquals("app/Definitions.java", bug.get("realSourcePath").getAsString());
            String className = bug.get("className").getAsString();
            classes.add(className);
            if ("app.Archived".equals(className)) {
                assertEquals(new JsonPrimitive(true), bug.get("jarMethodLocation"));
            } else {
                assertFalse(bug.has("jarMethodLocation"));
            }
        }
        Collections.sort(classes);
        assertEquals(List.of("app.Archived", "app.Loose"), classes);
        if (inputKind == AnalysisInput.Kind.SOURCE) {
            JsonObject mixed = response.getAsJsonObject("reportSummary").getAsJsonObject("mixedOutput");
            assertStringArray(mixed, "looseSourcePaths", "app/Definitions.java");
        }
    }

    @Test
    public void onlyJarLocationsAreMarkedWithoutRequestingSourceMetadata() throws Exception {
        Path archive = temporary.newFile("library.JAR").toPath();
        writeFixtureJar(archive);
        Path zip = Files.copy(archive, archive.resolveSibling("library.zip"));
        for (Path target : new Path[] { archive, zip }) {
            String path = target.toString();
            JsonObject request = validRequest(path);
            request.addProperty("priorityThreshold", 20);
            JsonObject response = execute(new RunAnalysisAction(command), path, request.toString());
            assertEquals(0, response.getAsJsonArray("errors").size());
            assertEquals(1, response.getAsJsonArray("results").size());
            JsonObject bug = response.getAsJsonArray("results").get(0).getAsJsonObject();
            if (target.equals(archive)) assertEquals(new JsonPrimitive(true), bug.get("jarMethodLocation"));
            else assertFalse(bug.has("jarMethodLocation"));
            assertFalse(response.getAsJsonObject("reportSummary").has("analyzedSourcePaths"));
        }
    }

    @Test
    public void outputDepthIgnoresOnlyTheRootModuleDescriptor() throws Exception {
        Path output = temporary.newFolder("classes").toPath();
        Path source = temporary.newFile("module-info.java").toPath();
        Files.writeString(source, "module example {}");
        assertEquals(0, ToolProvider.getSystemJavaCompiler().run(null, null, null,
                "-proc:none", "-d", output.toString(), source.toString()));
        copyFixture(output);
        assertSourceOnlyOutputDepth(analyzeFolder(output), 0);

        Path nested = Files.createDirectory(output.resolve("nested"));
        Files.move(output.resolve("module-info.class"), nested.resolve("module-info.class"));
        assertFalse(analyzeFolder(output).has("analyzedOutputDepth"));
    }

    @Test
    public void outputAliasMustPreserveThePackagePathAndOutputRoot() throws Exception {
        Path output = temporary.newFolder("output").toPath().toRealPath();
        copyFixture(output);
        Path alias = output.resolveSibling("alias");
        Path shortened = output.resolveSibling("shortened");
        Path other = compileWithoutDebugInfo("package demo; class Other {}").toRealPath();
        try {
            Files.createSymbolicLink(alias, output);
            Files.createSymbolicLink(shortened, output.resolve("com"));
            Files.createSymbolicLink(other.resolve("com"), output.resolve("com"));
            Files.createSymbolicLink(output.resolve("demo"), other.resolve("demo"));
        } catch (IOException | UnsupportedOperationException e) {
            assumeNoException(e);
        }
        assertSourceOnlyOutputDepth(analyzeFolder(alias.resolve("com")), 1);
        assertFalse(analyzeFolder(shortened.resolve("spotbugs")).has("analyzedOutputDepth"));
        assertFalse(analyzeFolder(other.resolve("com/spotbugs")).has("analyzedOutputDepth"));

        // Both selections expose the same classes, regardless of which physical root is visited first.
        if (inputKind == AnalysisInput.Kind.SOURCE) {
            assertFalse(analyzeFolder(output).has("analyzedOutputDepth"));
            assertFalse(analyzeFolder(other).has("analyzedOutputDepth"));
        }
    }

    @Test
    public void missingDebugInfoPreservesKnownSourcesAndCompleteReports() throws Exception {
        Path output = compileWithoutDebugInfo("package demo.extra; class Secondary {} class Other {}");

        JsonObject request = validRequest(fixtureClassFile().toString(), output.toString());
        request.addProperty("priorityThreshold", 20);
        request.addProperty("includeAnalyzedSourcePaths", true);
        request.addProperty("includeBaselineXml", true);
        JsonObject response = execute(new RunAnalysisAction(command), output.toString(), request.toString());

        assertEquals(0, response.getAsJsonArray("errors").size());
        assertEquals(1, response.getAsJsonArray("results").size());
        assertFalse(response.has("warnings"));
        JsonObject summary = response.getAsJsonObject("reportSummary");
        assertFalse(summary.has("analyzedClassNames"));
        assertFalse(summary.has("analyzedOutputDepth"));
        assertEquals(3, summary.get("analyzedClassCount").getAsInt());
        assertStringArray(summary, "analyzedSourcePaths", FIXTURE_SOURCE_PATH);
        assertStringArray(summary, "unknownSourcePackages", "demo.extra");
        assertTrue(response.get("nativeSarif").getAsString().contains("ICAST_BAD_SHIFT_AMOUNT"));
        assertTrue(response.get("baselineXml").getAsString().contains("ICAST_BAD_SHIFT_AMOUNT"));
    }

    @Test
    public void executeSerializesWarningsFromSuccessfulAnalysis() {
        RunAnalysisAction action = new RunAnalysisAction(command, config -> new AnalyzerService(config) {
            @Override
            public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor monitor, boolean includeBaselineXml, AnalysisInput[] inputs) {
                return new SpotBugsAnalysisResult(
                        Collections.emptyList(),
                        Collections.singletonList(new CommandWarning(
                                "PLUGIN_CLEANUP_CLOSE_FAILED",
                                "Failed to close plugin com.example: close failed"
                        ))
                );
            }
        });

        JsonObject response = execute(action, "/workspace/build/classes",
                validRequest("/workspace/build/classes").toString());

        assertEquals(0, response.getAsJsonArray("results").size());
        assertEquals(0, response.getAsJsonArray("errors").size());
        assertTrue(response.has("warnings"));
        assertEquals(1, response.getAsJsonArray("warnings").size());
        JsonObject warning = response.getAsJsonArray("warnings").get(0).getAsJsonObject();
        assertEquals("PLUGIN_CLEANUP_CLOSE_FAILED", warning.get("code").getAsString());
        assertEquals("Failed to close plugin com.example: close failed", warning.get("message").getAsString());
    }

    @Test
    public void executeReturnsInvalidArgumentForMissingEmptyOrNonStringTargetPath() {
        AtomicInteger analyzerCreations = new AtomicInteger(0);
        RunAnalysisAction action = new RunAnalysisAction(command, config -> {
            analyzerCreations.incrementAndGet();
            return emptyAnalyzer(config);
        });

        JsonObject missing = execute(action);
        JsonObject empty = execute(action, "   ", "{}");
        JsonObject nonString = execute(action, Integer.valueOf(7), "{}");

        assertEquals("INVALID_ARGUMENT", firstError(missing).get("code").getAsString());
        assertEquals("Missing argument at index 0", firstError(missing).get("message").getAsString());
        assertEquals("INVALID_ARGUMENT", firstError(empty).get("code").getAsString());
        assertEquals("Argument 'path' must not be empty", firstError(empty).get("message").getAsString());
        assertEquals("INVALID_ARGUMENT", firstError(nonString).get("code").getAsString());
        assertEquals("Argument 'path' must be a string", firstError(nonString).get("message").getAsString());
        assertEquals(0, analyzerCreations.get());
    }

    @Test
    public void executeReturnsConfigParseErrorsWithoutInvokingAnalyzer() {
        AtomicInteger analyzerCreations = new AtomicInteger(0);
        RunAnalysisAction action = new RunAnalysisAction(command, config -> {
            analyzerCreations.incrementAndGet();
            return emptyAnalyzer(config);
        });

        JsonObject response = execute(action, "/workspace/build/classes", "{");

        assertEquals(0, response.getAsJsonArray("results").size());
        assertEquals("CFG_BAD_JSON", firstError(response).get("code").getAsString());
        assertEquals("Invalid config JSON", firstError(response).get("message").getAsString());
        assertFalse(response.has("stats"));
        assertEquals(0, analyzerCreations.get());
    }

    @Test
    public void executeReturnsCancelledEnvelopeWhenMonitorIsCancelledAfterAnalyzerReturns() {
        NullProgressMonitor monitor = new NullProgressMonitor();
        RunAnalysisAction action = new RunAnalysisAction(command, config -> new AnalyzerService(config) {
            @Override
            public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor progressMonitor, boolean includeBaselineXml, AnalysisInput[] inputs) {
                progressMonitor.setCanceled(true);
                return SpotBugsAnalysisResult.empty();
            }
        });

        JsonObject response = executeWithMonitor(action, monitor, "/workspace/build/classes",
                validRequest("/workspace/build/classes").toString());

        assertEquals("ANALYSIS_CANCELLED", firstError(response).get("code").getAsString());
        assertEquals("Command cancelled", firstError(response).get("message").getAsString());
        assertTrue(response.has("stats"));
        assertEquals(0, response.getAsJsonObject("stats").get("findingCount").getAsInt());
    }

    @Test
    public void executeDoesNotCreateAnalyzerWhenMonitorIsAlreadyCancelled() {
        NullProgressMonitor monitor = new NullProgressMonitor();
        monitor.setCanceled(true);
        AtomicInteger analyzerCreations = new AtomicInteger(0);
        RunAnalysisAction action = new RunAnalysisAction(command, config -> {
            analyzerCreations.incrementAndGet();
            return emptyAnalyzer(config);
        });

        JsonObject response = executeWithMonitor(action, monitor, "/workspace/build/classes",
                validRequest("/workspace/build/classes").toString());

        assertEquals("ANALYSIS_CANCELLED", firstError(response).get("code").getAsString());
        assertEquals(0, analyzerCreations.get());
    }

    @Test
    public void executeReportsAllCurrentStatsKeysAndCounts() throws Exception {
        RunAnalysisAction action = new RunAnalysisAction(command, CountingAnalyzerService::new);
        JsonObject request = validRequest("/workspace/build/classes");
        request.add("targetResolutionRoots", JsonParser.parseString(
                "[\"/workspace/out-a\",\"/workspace/out-b\",\"/workspace/out-c\"]"));
        request.add("runtimeClasspaths", JsonParser.parseString("[\"/workspace/out-a\",\"/workspace/lib.jar\"]"));
        JsonArray extraAuxClasspaths = new JsonArray();
        extraAuxClasspaths.add(System.getProperty("java.io.tmpdir"));
        request.add("extraAuxClasspaths", extraAuxClasspaths);
        JsonArray plugins = new JsonArray();
        for (String name : new String[] { "plugin-a.jar", "plugin-b.jar" }) {
            JsonObject plugin = new JsonObject();
            plugin.addProperty("path", temporary.newFile(name).getAbsolutePath());
            plugins.add(plugin);
        }
        request.add("plugins", plugins);

        JsonObject response = execute(action, "/workspace/build/classes", request.toString());
        JsonObject stats = response.getAsJsonObject("stats");

        assertEquals("/workspace/build/classes", stats.get("target").getAsString());
        assertTrue(stats.get("durationMs").getAsLong() >= 0L);
        assertEquals(0, stats.get("findingCount").getAsInt());
        assertTrue(stats.get("spotbugsVersion").getAsString().length() > 0);
        assertEquals(7, stats.get("targetResolutionRootCount").getAsInt());
        assertEquals(2, stats.get("runtimeClasspathCount").getAsInt());
        assertEquals(1, stats.get("extraAuxClasspathCount").getAsInt());
        assertEquals(4, stats.get("auxClasspathCount").getAsInt());
        assertEquals(5, stats.get("targetCount").getAsInt());
        assertEquals(2, stats.get("pluginCount").getAsInt());
    }

    @Test
    public void commandUsesRegisteredId() {
        RunAnalysisAction action = new RunAnalysisAction(command);
        assertEquals(expectedId, action.id());
    }

    @Test
    public void onlyTheSourceCommandAcceptsOneStandaloneCompilationUnit() {
        AtomicInteger creations = new AtomicInteger();
        RunAnalysisAction action = new RunAnalysisAction(command, config -> {
            creations.incrementAndGet();
            return emptyAnalyzer(config);
        });
        String path = "/src/Definitions.java";
        JsonObject request = compilationUnitRequest(path);
        JsonObject response = execute(action, path, request.toString());
        if (command == RunAnalysisAction.Command.SOURCES) {
            assertEquals(1, creations.get());
            assertEquals(0, response.getAsJsonArray("errors").size());
        } else {
            assertEquals(0, creations.get());
            assertEquals("INVALID_ARGUMENT", firstError(response).get("code").getAsString());
        }

        int creationsBeforeInvalidRequests = creations.get();
        for (String kind : new String[] {"source", "artifact", "compilation-unit"}) {
            JsonObject multiple = compilationUnitRequest(path, path);
            multiple.getAsJsonArray("inputs").get(1).getAsJsonObject().addProperty("kind", kind);
            assertInvalidRequest(action, path, multiple);
        }
        assertInvalidRequest(action, "/src", compilationUnitRequest("/src"));

        JsonArray roots = new JsonArray();
        roots.add("/src/nested");
        request.getAsJsonArray("inputs").get(0).getAsJsonObject().add("nestedSourceRoots", roots);
        assertInvalidRequest(action, path, request);
        assertEquals(creationsBeforeInvalidRequests, creations.get());
    }

    private JsonObject compilationUnitRequest(String... paths) {
        JsonObject request = validRequest(paths);
        request.getAsJsonArray("inputs").get(0).getAsJsonObject().addProperty("kind", "compilation-unit");
        return request;
    }

    private void assertInvalidRequest(RunAnalysisAction action, String path, JsonObject request) {
        String payload = request.toString();
        JsonObject response = execute(action, path, payload);
        assertEquals(payload, "INVALID_ARGUMENT", firstError(response).get("code").getAsString());
    }

    @Test
    public void missingEmptyWrongAndMixedInputsAreRejectedBeforeAnalyzerCreation() {
        AtomicInteger analyzerCreations = new AtomicInteger();
        RunAnalysisAction action = new RunAnalysisAction(command, config -> {
            analyzerCreations.incrementAndGet();
            return emptyAnalyzer(config);
        });
        String wrongKind = inputKind == AnalysisInput.Kind.SOURCE ? "artifact" : "source";
        String wrong = "{\"kind\":\"" + wrongKind + "\",\"path\":\"/workspace/wrong\"}";
        String matching = "{\"kind\":\"" + kindName() + "\",\"path\":\"/workspace/right\"}";
        for (String request : new String[] {"{}", "{\"inputs\":[]}",
                "{\"inputs\":[" + wrong + "]}", "{\"inputs\":[" + matching + "," + wrong + "]}",
                "{\"inputs\":[" + wrong + "," + matching + "]}"}) {
            JsonObject response = execute(action, "/workspace", request);
            assertEquals(request, "INVALID_ARGUMENT", firstError(response).get("code").getAsString());
            assertEquals(request, 0, response.getAsJsonArray("results").size());
            assertFalse(request, response.has("stats"));
        }
        assertEquals(0, analyzerCreations.get());
    }

    @Test
    public void multipleMatchingInputsReachSharedAnalyzerInOrderWithoutPathReclassification() {
        AtomicInteger executions = new AtomicInteger();
        String[] paths = {"/workspace/first.jar", "/workspace/second.java"};
        RunAnalysisAction action = new RunAnalysisAction(command, config -> new AnalyzerService(config) {
            @Override
            public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor monitor,
                    boolean includeBaselineXml, AnalysisInput[] inputs) {
                executions.incrementAndGet();
                assertEquals(2, inputs.length);
                for (int index = 0; index < inputs.length; index++) {
                    assertEquals(inputKind, inputs[index].kind);
                    assertEquals(paths[index], inputs[index].path);
                }
                return SpotBugsAnalysisResult.empty();
            }
        });
        JsonObject response = execute(action, "/workspace", validRequest(paths).toString());
        assertEquals(0, response.getAsJsonArray("errors").size());
        assertEquals(1, executions.get());
        assertEquals("/workspace", response.getAsJsonObject("stats").get("target").getAsString());
    }

    private static Path fixtureClassFile() throws Exception {
        var fixture = NegativeShiftFixture.class.getResource("NegativeShiftFixture.class");
        assertNotNull(fixture);
        return Path.of(fixture.toURI());
    }

    private static void writeFixtureJar(Path archive) throws Exception {
        try (JarOutputStream jar = new JarOutputStream(Files.newOutputStream(archive))) {
            jar.putNextEntry(new JarEntry(NegativeShiftFixture.class.getName().replace('.', '/') + ".class"));
            Files.copy(fixtureClassFile(), jar);
        }
    }

    private static void copyFixture(Path output) throws Exception {
        Path file = output.resolve(NegativeShiftFixture.class.getName().replace('.', '/') + ".class");
        Files.createDirectories(file.getParent());
        Files.copy(fixtureClassFile(), file);
    }

    private Path compileWithoutDebugInfo(String sourceText) throws Exception {
        return compile(sourceText, "-g:none");
    }

    private Path compile(String sourceText, String debugOption) throws Exception {
        Path output = temporary.newFolder("classes").toPath();
        Path source = temporary.newFile("Definitions.java").toPath();
        Files.writeString(source, sourceText);
        assertEquals(0, ToolProvider.getSystemJavaCompiler().run(null, null, null,
                "-proc:none", debugOption, "-d", output.toString(), source.toString()));
        return output;
    }

    private JsonObject analyzeFolder(Path selection) {
        return analyzeWithSourcePaths(selection, 1).getAsJsonObject("reportSummary");
    }

    private JsonObject analyzeWithSourcePaths(Path selection, int expectedFindings) {
        String path = selection.toString();
        JsonObject request = validRequest(path);
        request.addProperty("priorityThreshold", 20);
        request.addProperty("includeAnalyzedSourcePaths", true);
        JsonObject response = execute(new RunAnalysisAction(command), path, request.toString());
        assertEquals(0, response.getAsJsonArray("errors").size());
        assertEquals(expectedFindings, response.getAsJsonArray("results").size());
        return response;
    }

    private void assertLooseClassDepth(JsonObject summary, int depth) {
        assertFalse(summary.has("mixedOutput"));
        assertFalse(summary.has("analyzedOutputDepth"));
        if (inputKind == AnalysisInput.Kind.SOURCE) {
            assertEquals(new JsonPrimitive(depth), summary.get("looseClassOutputDepth"));
        } else {
            assertFalse(summary.has("looseClassOutputDepth"));
        }
    }

    private void assertSourceOnlyOutputDepth(JsonObject summary, int depth) {
        assertFalse(summary.has("mixedOutput"));
        assertFalse(summary.has("looseClassOutputDepth"));
        if (inputKind == AnalysisInput.Kind.SOURCE) {
            assertEquals(new JsonPrimitive(depth), summary.get("analyzedOutputDepth"));
        } else {
            assertFalse(summary.has("analyzedOutputDepth"));
        }
    }

    private static void assertStringArray(JsonObject object, String name, String... values) {
        JsonArray expected = new JsonArray();
        for (String value : values) {
            expected.add(value);
        }
        assertEquals(name, expected, object.get(name));
    }

    private String kindName() {
        return inputKind.name().toLowerCase(Locale.ROOT);
    }

    private JsonObject validRequest(String... paths) {
        JsonArray inputs = new JsonArray();
        for (String path : paths) {
            JsonObject input = new JsonObject();
            input.addProperty("kind", kindName());
            input.addProperty("path", path);
            inputs.add(input);
        }
        JsonObject request = new JsonObject();
        request.add("inputs", inputs);
        return request;
    }

    private JsonObject execute(RunAnalysisAction action, Object... args) {
        return executeWithMonitor(action, new NullProgressMonitor(), args);
    }

    private JsonObject executeWithMonitor(RunAnalysisAction action, IProgressMonitor monitor, Object... args) {
        String json = action.execute(args, monitor);
        return JsonParser.parseString(json).getAsJsonObject();
    }

    private static JsonObject firstError(JsonObject response) {
        return response.getAsJsonArray("errors").get(0).getAsJsonObject();
    }

    private static AnalyzerService emptyAnalyzer(AnalysisConfig config) {
        return new AnalyzerService(config) {
            @Override
            public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor monitor, boolean includeBaselineXml, AnalysisInput[] inputs) {
                return SpotBugsAnalysisResult.empty();
            }
        };
    }

    private static final class CountingAnalyzerService extends AnalyzerService {
        private CountingAnalyzerService(AnalysisConfig config) {
            super(config);
        }

        @Override
        public SpotBugsAnalysisResult analyzeToBugsWithWarnings(IProgressMonitor monitor, boolean includeBaselineXml, AnalysisInput[] inputs) {
            return SpotBugsAnalysisResult.empty();
        }

        @Override
        public com.spotbugs.vscode.runner.internal.AnalysisPreparationStats getPreparationStats() {
            return new com.spotbugs.vscode.runner.internal.AnalysisPreparationStats(5, 7, 4);
        }
    }
}
