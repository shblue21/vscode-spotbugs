package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonNull;
import com.google.gson.JsonParser;
import com.spotbugs.vscode.runner.internal.AnalysisInput;
import com.spotbugs.vscode.runner.internal.config.Effort;
import com.spotbugs.vscode.runner.internal.config.AnalysisConfig;

public class RunAnalysisRequestParserTest {

    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    private final RunAnalysisRequestParser parser = new RunAnalysisRequestParser();

    @Test
    public void parseReturnsTargetPathAndValidatedConfig() throws Exception {
        File pluginA = temporary.newFile("plugin-a.jar");
        File pluginB = temporary.newFile("plugin-b.jar");
        JsonObject fixture = AnalysisProtocolFixture.readJsonObject("run-analysis-request-full.json");
        JsonObject payload = fixture.getAsJsonObject("payload");
        JsonObject parseablePayload = payload.deepCopy();
        resolveFixturePathList(parseablePayload, "includeFilterPaths");
        resolveFixturePathList(parseablePayload, "excludeFilterPaths");
        resolveFixturePathList(parseablePayload, "excludeBaselineBugsPaths");
        JsonArray plugins = parseablePayload.getAsJsonArray("plugins");
        plugins.get(0).getAsJsonObject().addProperty("path", pluginA.getAbsolutePath());
        plugins.get(1).getAsJsonObject().addProperty("path", pluginB.getAbsolutePath());

        RunAnalysisRequest request = parser.parse(context(
                fixture.get("targetPath").getAsString(),
                parseablePayload.toString()
        ));

        assertEquals("/workspace/build/classes", request.getTargetPath());
        assertNotNull(request.getConfig());
        assertEquals(Effort.MAX, request.getConfig().getExecutionOptions().getEffort());
        assertEquals(
                Arrays.asList("/workspace/build/classes", "/workspace/build/generated"),
                request.getConfig().getTargetResolutionRoots()
        );
        assertEquals(
                Arrays.asList("/workspace/build/classes", "/workspace/lib/dependency.jar"),
                request.getConfig().getRuntimeClasspaths()
        );
        assertEquals(Collections.singletonList("."), request.getConfig().getExtraAuxClasspaths());
        assertEquals(
                Arrays.asList("/workspace/src/main/java", "/workspace/generated/sources"),
                request.getConfig().getTargetSourceRoots()
        );
        assertEquals(
                "/workspace/build/generated",
                request.getConfig().getSourceOutputs().get("/workspace/generated/sources")
        );
        assertEquals(List.of("/workspace/source-attachments"), request.getConfig().getSourceLookupPaths());
        assertEquals(5, request.getConfig().getExecutionOptions().getRankThreshold());
        assertEquals(
                resolvedFixturePathList(payload, "includeFilterPaths"),
                request.getConfig().getExecutionOptions().getIncludeFilterPaths()
        );
        assertEquals(
                resolvedFixturePathList(payload, "excludeFilterPaths"),
                request.getConfig().getExecutionOptions().getExcludeFilterPaths()
        );
        assertEquals(
                resolvedFixturePathList(payload, "excludeBaselineBugsPaths"),
                request.getConfig().getExecutionOptions().getExcludeBaselineBugsPaths()
        );
        assertEquals(
                Arrays.asList(pluginA.getAbsolutePath(), pluginB.getAbsolutePath()),
                request.getConfig().getExecutionOptions().getPluginPaths()
        );
        assertTrue(request.isIncludeBaselineXml());
        parseablePayload.getAsJsonArray("plugins").get(0).getAsJsonObject()
                .addProperty("path", " \t" + pluginA.getAbsolutePath() + " \n");
        assertEquals(request.getConfig().getExecutionOptions().getPluginPaths(),
                parser.parse(context(fixture.get("targetPath").getAsString(), parseablePayload.toString()))
                        .getConfig().getExecutionOptions().getPluginPaths());
    }

    @Test
    public void onlyUnspecifiedLookupPathsInheritTargetSourceRoots() throws Exception {
        JsonObject payload = JsonParser.parseString(
                "{\"inputs\":[{\"kind\":\"source\",\"path\":\"/project\"}],\"sourcepaths\":[\"/src\"]}").getAsJsonObject();
        AnalysisConfig omitted = parser.parse(context("/project", payload.toString())).getConfig();
        assertEquals(List.of("/src"), omitted.getSourceLookupPaths());

        payload.add("sourceLookupPaths", JsonNull.INSTANCE);
        AnalysisConfig explicitNull = parser.parse(context("/project", payload.toString())).getConfig();
        assertEquals(List.of("/src"), explicitNull.getSourceLookupPaths());

        payload.add("sourceLookupPaths", new JsonArray());
        AnalysisConfig explicitEmpty = parser.parse(context("/project", payload.toString())).getConfig();
        assertEquals(List.of(), explicitEmpty.getSourceLookupPaths());
        assertEquals(List.of("/src"), explicitEmpty.getTargetSourceRoots());
    }

    @Test
    public void analysisOutputOptionsAreIndependent() throws Exception {
        JsonObject payload = JsonParser.parseString(
                "{\"inputs\":[{\"kind\":\"source\",\"path\":\"/src\"}]}").getAsJsonObject();
        payload.addProperty("includeBaselineXml", true);
        var defaults = parser.parse(context("/src", payload.toString())).getConfig().getExecutionOptions();
        assertFalse(defaults.isIncludeAnalyzedClassNames());
        assertFalse(defaults.isIncludeAnalyzedSourcePaths());

        List<Boolean> flags = Arrays.asList(null, false, true);
        for (Boolean includeClassNames : flags) {
            payload.addProperty("includeAnalyzedClassNames", includeClassNames);
            for (Boolean includeSourcePaths : flags) {
                payload.addProperty("includeAnalyzedSourcePaths", includeSourcePaths);
                RunAnalysisRequest request = parser.parse(context("/src", payload.toString()));
                assertTrue(request.isIncludeBaselineXml());
                var options = request.getConfig().getExecutionOptions();
                assertEquals(Boolean.TRUE.equals(includeClassNames), options.isIncludeAnalyzedClassNames());
                assertEquals(Boolean.TRUE.equals(includeSourcePaths), options.isIncludeAnalyzedSourcePaths());
            }
        }
    }

    @Test
    public void parsesLessEffort() throws Exception {
        RunAnalysisRequest request = parser.parse(context("/project",
                "{\"effort\":\"less\",\"inputs\":[{\"kind\":\"source\",\"path\":\"/project/A.java\"}]}"));
        assertEquals(Effort.LESS, request.getConfig().getExecutionOptions().getEffort());
    }

    @Test
    public void validatesMinimumConfidence() throws Exception {
        String[] values = { "null", "\"default\"", "\"high\"", "\"medium\"", "\"low\"" };
        int[] expected = { 1, 1, 1, 2, 3 };
        String inputs = ",\"inputs\":[{\"kind\":\"source\",\"path\":\"/project/A.java\"}]}";
        for (int i = 0; i < values.length; i++) {
            assertEquals(expected[i], parser.parse(context("/project",
                    "{\"minimumConfidence\":" + values[i] + inputs)).getConfig().getExecutionOptions().getConfidenceThreshold());
        }
        for (String value : new String[] { "\"\"", "\"HIGH\"", "\"unknown\"", "1", "true" }) {
            assertEquals("CFG_CONFIDENCE_INVALID", expectFailure(() -> parser.parse(context("/project",
                    "{\"minimumConfidence\":" + value + inputs))).getCode());
        }
    }

    @Test
    public void resolvesThresholdsWithoutLosingWhetherRankWasSpecified() throws Exception {
        String[] ranks = { "", "\"priorityThreshold\":null,", "\"priorityThreshold\":20,",
                "\"priorityThreshold\":0,", "\"priorityThreshold\":99," };
        int[] expectedRanks = { 20, 20, 20, 1, 20 };
        int[] expectedConfidence = { 1, 1, 3, 3, 3 };
        String inputs = "\"inputs\":[{\"kind\":\"source\",\"path\":\"/project/A.java\"}]}";
        for (int i = 0; i < ranks.length; i++) {
            AnalysisConfig config = parser.parse(context("/project", "{" + ranks[i] + inputs)).getConfig();
            assertEquals(expectedRanks[i], config.getExecutionOptions().getRankThreshold());
            assertEquals(expectedConfidence[i], config.getExecutionOptions().getConfidenceThreshold());
        }
    }

    @Test
    public void parsesMultipleTypedInputsIndependentlyOfDisplayTarget() throws Exception {
        RunAnalysisRequest request = parser.parse(context("display", "{\"inputs\":["
                + "{\"kind\":\"source\",\"path\":\"/shared\",\"checkMissingOutputs\":true,"
                + "\"nestedSourceRoots\":[\"/shared/checks\"]},"
                + "{\"kind\":\"artifact\",\"path\":\"/project/B.jar\"}]}"));
        AnalysisInput[] inputs = request.getInputs();
        assertEquals(2, inputs.length);
        assertEquals(AnalysisInput.Kind.SOURCE, inputs[0].kind);
        assertEquals("/project/B.jar", inputs[1].path);
        assertEquals(List.of("/shared/checks"), inputs[0].nestedSourceRoots);
        assertTrue(inputs[0].checkMissingOutputs);
        assertFalse(inputs[1].checkMissingOutputs);
        assertTrue(inputs[1].nestedSourceRoots.isEmpty());
    }

    @Test
    public void missingOutputCheckRequiresAnExplicitSourceOptIn() throws Exception {
        JsonObject input = new JsonObject();
        input.addProperty("kind", "source");
        input.addProperty("path", "/src");
        JsonArray inputs = new JsonArray();
        inputs.add(input);
        JsonObject payload = new JsonObject();
        payload.add("inputs", inputs);

        assertFalse(parser.parse(context("/src", payload.toString())).getInputs()[0].checkMissingOutputs);

        input.addProperty("checkMissingOutputs", "true");
        assertEquals("INVALID_ARGUMENT", expectFailure(() ->
                parser.parse(context("display", payload.toString()))).getCode());

        input.addProperty("kind", "artifact");
        input.addProperty("path", "/out");
        input.addProperty("checkMissingOutputs", true);
        assertEquals("INVALID_ARGUMENT", expectFailure(() ->
                parser.parse(context("display", payload.toString()))).getCode());
    }

    @Test
    public void parseRaisesConfigValidationErrors() {
        String missingPath = new File(
                System.getProperty("java.io.tmpdir"),
                "spotbugs-missing-" + System.nanoTime() + ".jar"
        ).getAbsolutePath();

        AbstractCommandAction.CommandActionException failure = expectFailure(() ->
                parser.parse(context(
                        "/workspace/build/classes",
                        "{\"extraAuxClasspaths\":[\"" + jsonString(missingPath) + "\"]}"
                ))
        );

        assertEquals("CFG_AUX_CLASSPATH_NOT_FOUND", failure.getCode());
        assertTrue(failure.getMessage().contains(missingPath));
    }

    private static AbstractCommandAction.ActionContext context(Object... args) {
        return new AbstractCommandAction.ActionContext(args, new NullProgressMonitor());
    }

    private static AbstractCommandAction.CommandActionException expectFailure(ThrowingRunnable runnable) {
        try {
            runnable.run();
            fail("Expected CommandActionException");
            return null;
        } catch (AbstractCommandAction.CommandActionException failure) {
            return failure;
        }
    }

    private static String jsonString(String value) {
        return value.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    private static void resolveFixturePathList(JsonObject payload, String fieldName) {
        JsonArray source = payload.getAsJsonArray(fieldName);
        JsonArray resolved = new JsonArray();
        for (int index = 0; index < source.size(); index++) {
            String path = AnalysisProtocolFixture.resolveRepositoryPath(source.get(index).getAsString());
            resolved.add(" " + path + " ");
            resolved.add(path);
        }
        resolved.add("");
        resolved.add((String) null);
        payload.add(fieldName, resolved);
    }

    private static List<String> resolvedFixturePathList(JsonObject payload, String fieldName) {
        JsonArray source = payload.getAsJsonArray(fieldName);
        List<String> resolved = new ArrayList<>();
        for (int index = 0; index < source.size(); index++) {
            resolved.add(AnalysisProtocolFixture.resolveRepositoryPath(source.get(index).getAsString()));
        }
        return resolved;
    }

    private interface ThrowingRunnable {
        void run() throws AbstractCommandAction.CommandActionException;
    }
}
