package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;

import javax.tools.ToolProvider;

import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.spotbugs.vscode.runner.internal.command.RunAnalysisAction.Command;

public class AnalysisResponseContractTest {

    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    @Test
    public void onlySourceAnalysisReportsVerifiedPackageDepth() throws Exception {
        Path selection = compileShift("-g:source,lines").resolve("demo/extra");
        assertResponse("sourcePackage", Command.SOURCES, selection, 20);
        assertResponse("artifactPackage", Command.ARTIFACTS, selection, 20);
    }

    @Test
    public void missingSourceFilesRetainPackageAndOutputRootDepth() throws Exception {
        assertResponse("unknownSource", Command.SOURCES, compileShift("-g:none"), 20);
    }

    @Test
    public void filteringAllFindingsRetainsClassCoverageWithoutSourceLookup() throws Exception {
        Path selection = compileShift("-g:source,lines").resolve("demo/extra");
        assertResponse("filtered", Command.SOURCES, selection, 5);
    }

    private Path compileShift(String debugInfo) throws Exception {
        Path output = temporary.newFolder("classes").toPath();
        Path source = temporary.newFile("Shift.java").toPath();
        Files.writeString(source,
                "package demo.extra; class Shift { public int shift(int value) { return value << -1; } }");
        assertEquals(0, ToolProvider.getSystemJavaCompiler().run(null, null, null,
                "-proc:none", debugInfo, "-d", output.toString(), source.toString()));
        return output;
    }

    private void assertResponse(String name, Command command, Path selection, int threshold) throws Exception {
        JsonObject input = new JsonObject();
        input.addProperty("kind", command == Command.SOURCES ? "source" : "artifact");
        input.addProperty("path", selection.toString());
        JsonArray inputs = new JsonArray();
        inputs.add(input);
        JsonObject request = new JsonObject();
        request.add("inputs", inputs);
        request.addProperty("priorityThreshold", threshold);
        request.addProperty("includeAnalyzedClassNames", true);
        request.addProperty("includeAnalyzedSourcePaths", true);

        String json = new RunAnalysisAction(command).execute(
                new Object[] {selection.toString(), request.toString()}, new NullProgressMonitor());
        JsonObject response = JsonParser.parseString(json).getAsJsonObject();

        // Share stable fields with the TypeScript parser, including the complete report summary.
        response.remove("nativeSarif");
        response.getAsJsonObject("stats").keySet().retainAll(Set.of("findingCount", "targetCount"));
        for (var finding : response.getAsJsonArray("results")) {
            finding.getAsJsonObject().keySet().retainAll(Set.of("type", "className", "realSourcePath"));
        }
        JsonObject fixtures = AnalysisProtocolFixture.readJsonObject("run-analysis-success-responses.json");
        assertEquals(name, fixtures.get(name), response);
    }
}
