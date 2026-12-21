package com.spotbugs.vscode.runner.internal.command;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import com.spotbugs.vscode.runner.DelegateCommandHandler;

public class ImportXmlReportActionTest {
    private static final String SOURCE = "<SourceLine classname='demo.Broken' sourcefile='Broken.java' ";
    private static final String METHOD = "<Method classname='demo.Broken' name='real' signature='()V'>"
            + SOURCE + "start='6'/></Method>";
    private static final String CALLED = "<Method classname='alt.Helper' name='called' signature='(I)V'"
            + " role='METHOD_CALLED'>"
            + "<SourceLine classname='alt.Helper' sourcefile='Helper.java' start='99'/></Method>";

    private final DelegateCommandHandler handler = new DelegateCommandHandler();

    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    @Test
    public void preservesProducerValuesAndPrimaryLocationWithoutRunningAnalysis() throws Exception {
        JsonObject response = read("<Project><SrcDir>/ci/src</SrcDir></Project>"
                + "<BugInstance type='NP_ALWAYS_NULL' rank='17' priority='2' category='CI'"
                + " abbrev='N' instanceHash='abc' cweid='476'>"
                + "<ShortMessage>CI rule</ShortMessage><LongMessage>A &amp; B</LongMessage>"
                + "<ci:LongMessage xmlns:ci='urn:ci'>Unrelated message</ci:LongMessage>"
                + "<Method classname='demo.Broken' name='fail' signature='()V'>" + SOURCE + "start='2'/></Method>"
                + SOURCE + "start='3'/>" + SOURCE + "start='5' end='6' primary='true' role='SOURCE_LINE_DEREF'/>"
                + "</BugInstance><Errors errors='0' missingClasses='0'/>"
                + "<ci:Errors xmlns:ci='urn:ci' errors='1'><MissingClass>ignored</MissingClass></ci:Errors>"
                + "<FindBugsSummary total_size='100' total_classes='3' num_packages='1'/>");
        JsonObject bug = response.getAsJsonArray("results").get(0).getAsJsonObject();
        assertEquals("A & B", bug.get("message").getAsString());
        assertEquals("CI rule", bug.get("shortDescription").getAsString());
        assertEquals(17, bug.get("rank").getAsInt());
        assertEquals(476, bug.get("cweId").getAsInt());
        assertEquals("Medium", bug.get("priority").getAsString());
        assertEquals("CI", bug.get("category").getAsString());
        assertEquals("abc", bug.get("instanceHash").getAsString());
        assertEquals("fail", bug.get("methodName").getAsString());
        assertEquals("directSourceLine", bug.get("locationOrigin").getAsString());
        assertEquals("demo/Broken.java", bug.get("realSourcePath").getAsString());
        assertEquals(5, bug.get("startLine").getAsInt());
        assertEquals(6, bug.get("endLine").getAsInt());
        assertFalse(bug.has("fullPath"));
        assertFalse(response.has("stats"));
        assertFalse(response.has("warnings"));
        assertFalse(response.has("missingClasses"));
        JsonObject summary = response.getAsJsonObject("reportSummary");
        assertEquals(100, summary.get("analyzedCodeSize").getAsInt());
        assertEquals(3, summary.get("analyzedClassCount").getAsInt());
        assertEquals(1, summary.get("analyzedPackageCount").getAsInt());
    }

    @Test
    public void keepsMinimalReportsInOrderAndUsesOnlyMatchingAnnotations() throws Exception {
        String bug = "<BugInstance type='VENDOR_RULE'>";
        JsonArray results = read(bug + "<Class classname='demo.Broken'>" + SOURCE + "start='2'/></Class>"
                + "<Type>" + SOURCE + "start='8'/></Type>"
                + "<Method classname='demo.Broken' name='fail'>" + SOURCE + "start='5'/></Method>"
                + "<ci:SourceLine xmlns:ci='urn:ci' classname='demo.Helper' sourcefile='Helper.java' start='4'/>"
                + SOURCE + "synthetic='true' start='10'/></BugInstance>"
                + "<ci:BugInstance xmlns:ci='urn:ci' type='EXTRA'/>"
                + "<ci:metadata xmlns:ci='urn:ci'><BugInstance type='NESTED'/></ci:metadata>"
                + bug + "<ShortMessage>Second occurrence</ShortMessage></BugInstance>").getAsJsonArray("results");
        assertEquals(2, results.size());
        JsonObject first = results.get(0).getAsJsonObject();
        assertEquals("VENDOR_RULE", first.get("message").getAsString());
        assertFalse(first.has("rank"));
        assertEquals("primaryMethod", first.get("locationOrigin").getAsString());
        assertEquals("demo/Broken.java", first.get("realSourcePath").getAsString());
        assertEquals(5, first.get("startLine").getAsInt());
        assertEquals(5, first.get("endLine").getAsInt());
        assertEquals("Second occurrence", results.get(1).getAsJsonObject().get("message").getAsString());

        String primary = "<Method classname='demo.Broken' name='foo' signature='()V' primary='true'/>";
        String field = "<Field classname='demo.Broken' name='value'>" + SOURCE + "start='7'/></Field>";
        for (String annotations : List.of(primary + field + CALLED, CALLED + field + primary)) {
            JsonObject result = readBug(annotations);
            assertEquals("foo", result.get("methodName").getAsString());
            assertEquals("primaryField", result.get("locationOrigin").getAsString());
            assertEquals("demo/Broken.java", result.get("realSourcePath").getAsString());
            assertEquals(7, result.get("startLine").getAsInt());
        }
    }

    @Test
    public void retainsOnlyUnambiguousRelativeLocations() throws Exception {
        JsonObject selected = readBug(CALLED + METHOD);
        assertEquals("real", selected.get("methodName").getAsString());
        assertEquals("()V", selected.get("methodSignature").getAsString());
        assertEquals(new JsonPrimitive("demo/Broken.java"), selected.get("realSourcePath"));
        assertEquals(6, selected.get("startLine").getAsInt());

        String other = "<Method classname='demo.Broken' name='second' signature='(I)V'>"
                + SOURCE + "start='31'/></Method>";
        JsonObject tied = readBug(METHOD + other);
        assertFalse(tied.has("methodName"));
        assertFalse(tied.has("methodSignature"));
        assertEquals(new JsonPrimitive("demo/Broken.java"), tied.get("realSourcePath"));
        assertFalse(tied.has("startLine"));

        JsonObject nested = readBug("<Method classname='demo.Broken' name='run' signature='()V'>"
                + SOURCE + "start='2'/>" + SOURCE + "start='10'/></Method>");
        assertEquals(new JsonPrimitive("demo/Broken.java"), nested.get("realSourcePath"));
        assertFalse(nested.has("startLine"));
        assertFalse(nested.has("endLine"));

        String bug = "<BugInstance type='X'>" + METHOD + SOURCE + "start='5'/>";
        JsonArray results = read(bug + SOURCE + "start='7'/></BugInstance>"
                + bug + "<SourceLine classname='other.Broken' sourcefile='Broken.java' start='5'/></BugInstance>"
                + bug + SOURCE + "primary='true' sourcepath='/ci/demo/Broken.java' start='8'/></BugInstance>")
                .getAsJsonArray("results");
        assertEquals("demo/Broken.java", results.get(0).getAsJsonObject().get("realSourcePath").getAsString());
        for (int i = 0; i < results.size(); i++) {
            JsonObject result = results.get(i).getAsJsonObject();
            assertFalse(result.has("startLine"));
            assertFalse(result.has("endLine"));
            if (i > 0) {
                assertFalse(result.has("realSourcePath"));
                assertFalse(result.has("sourceFile"));
            }
        }
    }

    @Test
    public void distinguishesMissingSourcesFromAmbiguousLocations() throws Exception {
        String missing = "<Method classname='demo.Broken' name='real' signature='()V'/>";
        String field = "<Field classname='demo.Broken' name='value'>" + SOURCE + "start='7'/></Field>";
        String helper = "<Method classname='alt.Helper' name='called' signature='()V'>"
                + "<SourceLine classname='alt.Helper' sourcefile='Helper.java' start='99'/></Method>";
        for (String pair : List.of(missing + helper, helper + missing)) {
            JsonObject ambiguous = readBug(pair + field);
            assertEquals("primaryMethod", ambiguous.get("locationOrigin").getAsString());
            assertFalse(ambiguous.has("realSourcePath"));
            assertFalse(ambiguous.has("sourceFile"));
            assertFalse(ambiguous.has("startLine"));
            assertFalse(ambiguous.has("endLine"));
        }

        String synthetic = "<Method classname='demo.Broken' name='second' signature='(I)V'>"
                + SOURCE + "synthetic='true' start='31'/></Method>";
        JsonObject absent = readBug(missing + synthetic + field);
        assertEquals("primaryField", absent.get("locationOrigin").getAsString());
        assertEquals(7, absent.get("startLine").getAsInt());
        assertFalse(readBug(synthetic + METHOD).has("realSourcePath"));

        for (String pair : List.of(missing + METHOD, METHOD + missing)) {
            JsonObject repeated = readBug(pair);
            assertEquals(new JsonPrimitive("demo/Broken.java"), repeated.get("realSourcePath"));
            assertEquals(6, repeated.get("startLine").getAsInt());
        }

        String primary = "<Method classname='demo.Broken' name='winner' signature='()V' primary='true'>"
                + SOURCE + "start='10'/></Method>";
        String promoted = missing + helper + primary;
        JsonObject winner = readBug(promoted);
        assertEquals("winner", winner.get("methodName").getAsString());
        assertEquals(new JsonPrimitive("demo/Broken.java"), winner.get("realSourcePath"));
        assertEquals(10, winner.get("startLine").getAsInt());

        String repeatedPrimary = "<Method classname='demo.Broken' name='winner' signature='()V' primary='true'/>";
        String otherPrimary = "<Method classname='demo.Broken' name='also' signature='()V' primary='true'>"
                + SOURCE + "start='10'/></Method>";
        for (String next : List.of(repeatedPrimary, otherPrimary)) {
            JsonObject result = readBug(promoted + next);
            assertEquals(next, new JsonPrimitive("demo/Broken.java"), result.get("realSourcePath"));
            assertEquals(10, result.get("startLine").getAsInt());
        }
    }

    @Test
    public void distinguishesReportErrorsFromCommandFailuresEvenWithoutFindings() throws Exception {
        for (String errors : List.of("<Errors errors='1'/>", "<Errors missingClasses='1'/>",
                "<Errors errors='0'><Error><ErrorMessage>Failed</ErrorMessage></Error></Errors>")) {
            JsonObject response = read(errors);
            assertEquals(0, response.getAsJsonArray("results").size());
            assertIncomplete(response);
        }
        JsonObject response = read("<BugInstance type='X'/><Errors><MissingClass>demo.Gone</MissingClass></Errors>"
                + "<FindBugsSummary total_classes='1'/>");
        assertIncomplete(response);
        assertEquals(1, response.getAsJsonArray("results").size());
        assertEquals("demo.Gone", response.getAsJsonArray("missingClasses").get(0).getAsString());
        assertFalse(response.has("reportSummary"));
        assertFalse(read("").has("warnings"));
        assertEquals(0, read("<FindBugsSummary total_size='0' total_classes='0' num_packages='0'/>")
                .getAsJsonObject("reportSummary").get("analyzedClassCount").getAsInt());
    }

    @Test
    public void importsOnlyLiveBugsFromHistoryReports() throws Exception {
        JsonArray bugs = read("<BugInstance type='RETURNED' last='0'><Class classname='demo.Old'/></BugInstance>"
                + "<BugInstance type='ACTIVE' xmlns:ci='urn:ci' ci:last='0'/>"
                + "<BugInstance type='OLD' first='1' last='2147483648'/>"
                + "<BugInstance type='RETURNED' first='3'><Class classname='demo.Current'/></BugInstance>"
                + "<BugInstance type='LIVE' last='-1'/>").getAsJsonArray("results");

        assertEquals(3, bugs.size());
        assertEquals("ACTIVE", bugs.get(0).getAsJsonObject().get("type").getAsString());
        JsonObject returned = bugs.get(1).getAsJsonObject();
        assertEquals("RETURNED", returned.get("type").getAsString());
        assertEquals("demo.Current", returned.get("className").getAsString());
        assertEquals("LIVE", bugs.get(2).getAsJsonObject().get("type").getAsString());
        assertEquals(0, read("<BugInstance type='RESOLVED' last='0'/>").getAsJsonArray("results").size());
    }

    @Test
    public void rejectsInvalidReportsWithoutPublishingPartialResults() throws Exception {
        for (String xml : List.of("<FindBugsFilter/>", "<BugCollection><BugInstance/></BugCollection>",
                "<BugCollection xmlns='urn:ci'><BugInstance type='X'/></BugCollection>",
                "<BugCollection><BugInstance last='0'/></BugCollection>",
                "<BugCollection><BugInstance type='X' last='invalid'/></BugCollection>",
                "<BugCollection><BugInstance type='X' last='-2'/></BugCollection>",
                "<BugCollection><BugInstance type='X' first='3' last='1'/></BugCollection>",
                "<BugCollection><BugInstance type='X'/></BugCollection><broken/>",
                "<!DOCTYPE BugCollection SYSTEM 'file:///unused'><BugCollection/>")) {
            JsonObject response = execute(xml, null);
            assertEquals(0, response.getAsJsonArray("results").size());
            assertEquals(xml, 1, response.getAsJsonArray("errors").size());
            assertEquals("INVALID_XML_REPORT", response.getAsJsonArray("errors").get(0).getAsJsonObject()
                    .get("code").getAsString());
        }
    }

    @Test
    public void doesNotMistakeMavenSiteReportsForEmptyCollections() throws Exception {
        JsonObject response = execute("<BugCollection><file classname='demo.Broken'>"
                + "<BugInstance type='X' lineNumber='5'/></file></BugCollection>", null);
        JsonObject error = response.getAsJsonArray("errors").get(0).getAsJsonObject();
        assertEquals("UNSUPPORTED_XML_REPORT", error.get("code").getAsString());
        assertTrue(error.get("message").getAsString().contains("spotbugsXml.xml"));
    }

    @Test
    public void checksCancellationDuringTraversal() throws Exception {
        JsonObject response = execute("<BugCollection><BugInstance type='X'/><Project/></BugCollection>",
                new NullProgressMonitor() {
                    private int checks;

                    @Override
                    public boolean isCanceled() {
                        return ++checks >= 5;
                    }
                });
        assertEquals("ANALYSIS_CANCELLED", response.getAsJsonArray("errors").get(0).getAsJsonObject()
                .get("code").getAsString());
        assertEquals(0, response.getAsJsonArray("results").size());
    }

    private void assertIncomplete(JsonObject response) {
        JsonObject warning = response.getAsJsonArray("warnings").get(0).getAsJsonObject();
        assertEquals("ANALYSIS_INCOMPLETE", warning.get("code").getAsString());
        assertFalse(warning.get("message").getAsString().isBlank());
    }

    private JsonObject readBug(String annotations) throws Exception {
        return read("<BugInstance type='X'>" + annotations + "</BugInstance>")
                .getAsJsonArray("results").get(0).getAsJsonObject();
    }

    private JsonObject read(String body) throws Exception {
        JsonObject response = execute("<BugCollection>" + body + "</BugCollection>", null);
        assertEquals(response.toString(), 0, response.getAsJsonArray("errors").size());
        return response;
    }

    private JsonObject execute(String xml, NullProgressMonitor monitor) throws Exception {
        Path path = Files.writeString(folder.newFile().toPath(), xml);
        Object result = handler.executeCommand("java.spotbugs.importXmlReport", List.of(path.toString()), monitor);
        return JsonParser.parseString((String) result).getAsJsonObject();
    }
}
