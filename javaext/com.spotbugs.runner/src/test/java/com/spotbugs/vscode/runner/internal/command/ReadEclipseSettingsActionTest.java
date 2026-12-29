package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Properties;

import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.spotbugs.vscode.runner.DelegateCommandHandler;

public class ReadEclipseSettingsActionTest {
    private static final String FILTER = "<FindBugsFilter><Match><Class name='demo.A'/></Match></FindBugsFilter>";
    private final DelegateCommandHandler handler = new DelegateCommandHandler();

    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    @Test
    public void importsOnlyExplicitPreferencesAndPrefersTheCoreFile() throws Exception {
        Path root = folder.getRoot().toPath();
        Files.writeString(root.resolve(".fbprefs"), "effort=max\ndetector_threshold=1\n");
        Path core = folder.newFolder(".settings").toPath().resolve("edu.umd.cs.findbugs.core.prefs");
        Files.writeString(core, "# no settings\n");
        JsonObject empty = read();
        assertEquals(core.toString(), empty.get("sourcePath").getAsString());
        assertEquals(2, empty.size());
        assertSkipped(empty, ".fbprefs", "superseded");

        Files.writeString(core, "effort=default\n");
        JsonObject effort = read();
        assertEquals("default", effort.get("effort").getAsString());
        assertFalse(effort.has("minimumConfidence"));
        assertFalse(effort.has("priorityThreshold"));

        Files.writeString(core, "filter_settings=Medium|STYLE|false|15\ndetector_threshold=1\n");
        JsonObject thresholds = read();
        assertEquals("medium", thresholds.get("minimumConfidence").getAsString());
        assertEquals(15, thresholds.get("priorityThreshold").getAsInt());
        assertFalse(thresholds.has("effort"));
        assertSkipped(thresholds, "filter_settings.categories", "unsupported");
    }

    @Test
    public void recognizesBothEclipsePrefixesBeforeResolvingThresholdsAndFilters() throws Exception {
        String findBugs = "/instance/edu.umd.cs.findbugs.plugin.eclipse/";
        String spotBugs = "/instance/com.github.spotbugs.plugin.eclipse/";
        Path first = Files.writeString(folder.newFile("first.xml").toPath(), FILTER);
        Path second = Files.writeString(folder.newFile("second.xml").toPath(), FILTER);
        Path file = folder.newFile(".fbprefs").toPath();
        Files.writeString(file, "detector_threshold=3\n" + findBugs + "filter_settings=High||false|1\n"
                + "includefilter0=first.xml\n" + spotBugs + "includefilter1=second.xml\n");
        JsonObject result = read();
        assertEquals("high", result.get("minimumConfidence").getAsString());
        assertEquals(1, result.get("priorityThreshold").getAsInt());
        var includes = result.getAsJsonArray("includeFilterPaths");
        assertEquals(2, includes.size());
        assertEquals(first.toString(), includes.get(0).getAsString());
        assertEquals(second.toString(), includes.get(1).getAsString());

        Files.writeString(file, "effort=min\n" + spotBugs + "effort=min\ndetector_threshold=3\n"
                + "filter_settings=Low|||20\n" + findBugs + "filter_settings=High|||1\n"
                + "includefilter0=first.xml\n" + spotBugs + "includefilter0=second.xml\nincludefilter1=second.xml\n");
        JsonObject conflict = read();
        assertEquals("min", conflict.get("effort").getAsString());
        assertFalse(conflict.has("minimumConfidence"));
        assertFalse(conflict.has("priorityThreshold"));
        assertFalse(conflict.has("includeFilterPaths"));
        assertSkipped(conflict, "includefilter1", "incompleteIncludeGroup");
    }

    @Test
    public void readsLegacyConfidenceOnlyWhenFilterSettingsAreAbsent() throws Exception {
        Path file = folder.newFile(".fbprefs").toPath();
        for (var entry : Map.of("1", "high", "2", "medium", "3", "low").entrySet()) {
            Files.writeString(file, "detector_threshold=" + entry.getKey());
            JsonObject result = read();
            assertEquals(entry.getValue(), result.get("minimumConfidence").getAsString());
            assertFalse(result.has("priorityThreshold"));
        }
        Files.writeString(file, "filter_settings=Experimental||false|20\ndetector_threshold=1");
        JsonObject result = read();
        assertFalse(result.has("minimumConfidence"));
        assertEquals(20, result.get("priorityThreshold").getAsInt());
        assertSkipped(result, "filter_settings.minimumConfidence", "unsupportedValue");

        Files.writeString(file, "filter_settings=Medium|STYLE|false");
        assertFalse(read().has("priorityThreshold"));
    }

    @Test
    public void keepsValidFieldsAndReportsInvalidOrUnsupportedEntries() throws Exception {
        Path file = folder.newFile(".fbprefs").toPath();
        for (String rank : List.of("0", "21", "invalid")) {
            Files.writeString(file, "effort=less\nfilter_settings=Low||false|" + rank
                    + "\nplugin0=missing.jar|true\ndetectorFoo=Foo|false\nrun_at_full_build=true");
            JsonObject result = read();
            assertEquals("low", result.get("minimumConfidence").getAsString());
            assertFalse(result.has("priorityThreshold"));
            assertFalse(result.has("effort"));
            assertSkipped(result, "effort", "invalidValue");
            assertSkipped(result, "filter_settings.rank", "invalidValue");
            for (String key : List.of("plugin0", "detectorFoo", "run_at_full_build")) {
                assertSkipped(result, key, "unsupported");
            }
        }
    }

    @Test
    public void validatesAllThreeFilterKindsRelativeToTheProject() throws Exception {
        Path settings = folder.newFolder(".settings").toPath();
        Path config = folder.newFolder("config").toPath();
        Path include = Files.writeString(config.resolve("include.xml"), FILTER);
        Path exclude = Files.writeString(config.resolve("한 글.xml"), FILTER);
        Path baseline = Files.writeString(config.resolve("baseline.xml"), "<BugCollection/>");
        Properties preferences = new Properties();
        preferences.setProperty("effort", "max");
        preferences.setProperty("filter_settings", "High|||1");
        preferences.setProperty("includefilter0", "config/include.xml");
        preferences.setProperty("excludefilter0", "config/한 글.xml|TRUE");
        preferences.setProperty("excludefilter1", "missing.xml|false");
        preferences.setProperty("excludebugs0", baseline + "|true");
        preferences.setProperty("excludebugs1", "config/include.xml|true");
        try (var out = Files.newOutputStream(settings.resolve("edu.umd.cs.findbugs.core.prefs"))) {
            preferences.store(out, null);
        }
        JsonObject result = read();
        assertEquals("max", result.get("effort").getAsString());
        assertEquals("high", result.get("minimumConfidence").getAsString());
        assertEquals(1, result.get("priorityThreshold").getAsInt());
        assertPath(result, "includeFilterPaths", include);
        assertPath(result, "excludeFilterPaths", exclude);
        assertPath(result, "excludeBaselineBugsPaths", baseline);
        assertSkipped(result, "excludebugs1", "CFG_BASELINE_XML_INVALID");
        assertFalse(result.has("projectBaselinePaths"));
        assertSkipped(result, "excludefilter1", "disabled");
    }

    @Test
    public void withholdsPartialIncludesButKeepsValidExclusions() throws Exception {
        Path valid = Files.writeString(folder.newFile("valid.xml").toPath(), FILTER);
        Files.writeString(folder.newFile("bad.xml").toPath(), "<bad");
        Files.writeString(folder.newFile(".fbprefs").toPath(),
                "includefilter0=valid.xml\nincludefilter1=missing.xml\n"
                + "excludefilter0=bad.xml\nexcludefilter1=valid.xml\nexcludefilter2=./valid.xml\n"
                + "excludebugs0=valid.xml\n");
        JsonObject result = read();
        assertFalse(result.has("includeFilterPaths"));
        assertFalse(result.has("excludeBaselineBugsPaths"));
        assertPath(result, "excludeFilterPaths", valid);
        assertSkipped(result, "includefilter0", "incompleteIncludeGroup");
        assertSkipped(result, "includefilter1", "CFG_FILTER_NOT_FOUND");
        assertSkipped(result, "excludefilter0", "CFG_FILTER_XML_INVALID");
        assertSkipped(result, "excludefilter2", "duplicate");
        assertSkipped(result, "excludebugs0", "CFG_BASELINE_XML_INVALID");
    }

    @Test
    public void onlyTheFinalFlagForEachPathCanInvalidateTheIncludeGroup() throws Exception {
        Path first = Files.writeString(folder.newFile("first.xml").toPath(), FILTER);
        Path second = Files.writeString(folder.newFile("second.xml").toPath(), FILTER);
        Path file = folder.newFile(".fbprefs").toPath();
        String invalid = "includefilter0=first.xml|yes\n";
        Files.writeString(file, invalid + "includefilter1=first.xml|true\n");
        JsonObject enabled = read();
        assertPath(enabled, "includeFilterPaths", first);
        assertSkipped(enabled, "includefilter0", "superseded");

        Files.writeString(file, invalid + "includefilter1=first.xml|false\n"
                + "includefilter2=second.xml|false\nincludefilter3=second.xml\n");
        JsonObject disabled = read();
        assertPath(disabled, "includeFilterPaths", second);
        assertSkipped(disabled, "includefilter1", "disabled");
        assertSkipped(disabled, "includefilter2", "superseded");

        Files.writeString(file, invalid + "includefilter1=second.xml|true\n");
        JsonObject incomplete = read();
        assertFalse(incomplete.has("includeFilterPaths"));
        assertSkipped(incomplete, "includefilter0", "invalidValue");
        assertSkipped(incomplete, "includefilter1", "incompleteIncludeGroup");
    }

    @Test
    public void respectsTheLastEnabledFlagAndStopsAtTheFirstIndexGap() throws Exception {
        Files.writeString(folder.newFile("valid.xml").toPath(), FILTER);
        Files.writeString(folder.newFile(".fbprefs").toPath(),
                "excludefilter0=valid.xml|true\nexcludefilter1=valid.xml|false\n"
                + "excludefilter2=other.xml|yes\nexcludefilter3=rules.txt\nexcludefilter5=valid.xml\n");
        JsonObject result = read();
        assertFalse(result.has("excludeFilterPaths"));
        assertSkipped(result, "excludefilter0", "superseded");
        assertSkipped(result, "excludefilter1", "disabled");
        assertSkipped(result, "excludefilter2", "invalidValue");
        assertSkipped(result, "excludefilter3", "unsupportedPath");
        assertSkipped(result, "excludefilter5", "indexGap");
    }

    @Test
    public void skipsDisabledSpotBugsAndFindBugsProjectSettings() throws Exception {
        Path settings = folder.newFolder(".settings").toPath();
        Path prefs = folder.newFile(".fbprefs").toPath();
        for (String plugin : List.of("edu.umd.cs.findbugs.plugin.eclipse", "com.github.spotbugs.plugin.eclipse")) {
            Path file = settings.resolve(plugin + ".prefs");
            Files.writeString(file, "disableProjectProps=true");
            Files.writeString(prefs, "effort=\\uZZZZ");
            assertSkipped(read(), "disableProjectProps", "projectSettingsDisabled");

            Files.writeString(prefs, "effort=min");
            JsonObject result = read();
            assertFalse(result.has("effort"));
            assertSkipped(result, "disableProjectProps", "projectSettingsDisabled");

            Files.writeString(file, "disableProjectProps=false\nmarker=Warning\n");
            JsonObject enabled = read();
            assertEquals("min", enabled.get("effort").getAsString());
            assertSkipped(enabled, file.getFileName() + "/marker", "unsupported");
        }
    }

    @Test
    public void rejectsMissingMalformedAndCancelledRequests() throws Exception {
        String root = folder.getRoot().toString();
        assertError("INVALID_ARGUMENT", execute("relative", false));
        assertError("ECLIPSE_SETTINGS_NOT_FOUND", execute(root, false));
        Files.writeString(folder.newFile(".fbprefs").toPath(), "effort=\\uZZZZ");
        assertError("INVALID_ECLIPSE_SETTINGS", execute(root, false));
        assertError("ANALYSIS_CANCELLED", execute(root, true));
    }

    private static void assertPath(JsonObject result, String key, Path file) {
        assertTrue(key, result.has(key));
        assertEquals(1, result.getAsJsonArray(key).size());
        assertEquals(file.toString(), result.getAsJsonArray(key).get(0).getAsString());
    }

    private static void assertSkipped(JsonObject result, String key, String reason) {
        for (var item : result.getAsJsonArray("skipped")) {
            var skipped = item.getAsJsonObject();
            if (key.equals(skipped.get("key").getAsString())) {
                assertEquals(key, reason, skipped.get("reason").getAsString());
                return;
            }
        }
        fail("Missing skipped key " + key + " in " + result.get("skipped"));
    }

    private static void assertError(String code, JsonObject response) {
        assertEquals(0, response.getAsJsonArray("results").size());
        assertEquals(code, response.getAsJsonArray("errors").get(0).getAsJsonObject().get("code").getAsString());
    }

    private JsonObject read() {
        JsonObject response = execute(folder.getRoot().toString(), false);
        assertEquals(response.toString(), 0, response.getAsJsonArray("errors").size());
        assertEquals(1, response.getAsJsonArray("results").size());
        return response.getAsJsonArray("results").get(0).getAsJsonObject();
    }

    private JsonObject execute(String root, boolean cancelled) {
        var monitor = new NullProgressMonitor();
        monitor.setCanceled(cancelled);
        Object json = handler.executeCommand("java.spotbugs.readEclipseSettings", List.of(root), monitor);
        return JsonParser.parseString((String) json).getAsJsonObject();
    }
}
