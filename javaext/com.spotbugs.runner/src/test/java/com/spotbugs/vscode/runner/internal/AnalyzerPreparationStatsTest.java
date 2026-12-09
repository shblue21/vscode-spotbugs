package com.spotbugs.vscode.runner.internal;

import static org.junit.Assert.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CancellationException;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.spotbugs.vscode.runner.internal.config.ConfigParser;
import com.spotbugs.vscode.runner.internal.config.ConfigValidator;
import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Test;
import org.junit.Rule;
import org.junit.rules.TemporaryFolder;

public class AnalyzerPreparationStatsTest {
    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    @Test
    public void changingSourceLookupDoesNotChangeSelectedClassFiles() throws Exception {
        Path project = temporary.newFolder("project").toPath();
        Path source = Files.createDirectory(project.resolve("src"));
        Path attached = temporary.newFolder("attached").toPath();
        Path output = temporary.newFolder("bin").toPath();
        Files.createFile(source.resolve("Main.java"));
        Files.createFile(attached.resolve("Extra.java"));
        Path selected = Files.createFile(output.resolve("Main.class"));
        Files.createFile(output.resolve("Extra.class"));

        Gson gson = new Gson();
        JsonObject json = new JsonObject();
        json.add("targetResolutionRoots", gson.toJsonTree(List.of(output.toString())));
        json.add("sourcepaths", gson.toJsonTree(List.of(source.toString())));
        JsonObject mappings = new JsonObject();
        mappings.addProperty(source.toString(), output.toString());
        json.add("sourceOutputs", mappings);
        AnalysisInput[] inputs = { new AnalysisInput(AnalysisInput.Kind.SOURCE, project.toString()) };
        List<List<String>> lookupCases = List.of(
                List.of(source.toString(), attached.toString()),
                List.of(attached.toString(), source.toString()),
                List.of());
        for (List<String> lookup : lookupCases) {
            json.add("sourceLookupPaths", gson.toJsonTree(lookup));
            PreparedAnalysisInput prepared = createAnalyzer(json).prepareAnalysis(null, inputs);
            assertEquals(List.of(selected.toString()), prepared.getTargets());
            assertEquals(lookup, prepared.getSourceLookupPaths());
        }
    }

    @Test
    public void cancellationDuringTargetDiscoveryKeepsOnlyCompletedStages() throws Exception {
        Path root = Files.createTempDirectory("analysis-stats");
        try {
            JsonObject json = new JsonObject();
            JsonArray roots = new JsonArray();
            roots.add(root.toString());
            json.add("targetResolutionRoots", roots);
            AnalyzerService analyzer = createAnalyzer(json);
            NullProgressMonitor monitor = new NullProgressMonitor() {
                @Override public boolean isCanceled() {
                    return analyzer.getPreparationStats().getTargetResolutionRootCount() == 1;
                }
            };
            try {
                analyzer.analyzeToBugsWithWarnings(monitor, false,
                        new AnalysisInput[] { new AnalysisInput(AnalysisInput.Kind.ARTIFACT, root.toString()) });
                fail("Expected cancellation during discovery");
            } catch (CancellationException expected) {
                AnalysisPreparationStats snapshot = analyzer.getPreparationStats();
                assertEquals(1, snapshot.getTargetResolutionRootCount());
                assertEquals(0, snapshot.getTargetCount());
                assertEquals(0, snapshot.getAuxClasspathCount());
                analyzer.analyzeToBugsWithWarnings(null, false, new AnalysisInput[0]);
                assertEquals(1, snapshot.getTargetResolutionRootCount());
                assertEquals(0, analyzer.getPreparationStats().getTargetResolutionRootCount());
            }
        } finally {
            Files.delete(root);
        }
    }

    private static AnalyzerService createAnalyzer(JsonObject json) {
        var schema = new ConfigParser().parse(json.toString()).getSchema();
        var config = new ConfigValidator().validate(schema).getConfig();
        return new AnalyzerService(config);
    }
}
