package com.spotbugs.vscode.runner.internal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.lang.reflect.Proxy;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.function.BiFunction;

import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.NullProgressMonitor;
import org.eclipse.core.runtime.OperationCanceledException;
import org.eclipse.jdt.core.IBuffer;
import org.eclipse.jdt.core.ICompilationUnit;
import org.eclipse.jdt.core.IJavaProject;
import org.eclipse.jdt.core.JavaCore;
import org.eclipse.jdt.core.WorkingCopyOwner;
import org.eclipse.jdt.core.dom.AST;
import org.eclipse.jdt.core.dom.ASTParser;
import org.eclipse.jdt.core.dom.CompilationUnit;
import org.junit.Test;

import edu.umd.cs.findbugs.annotations.SuppressFBWarnings;

public class SuppressionEditPlannerTest {
    private static final String RULE = "EI_EXPOSE_REP";
    private static final String OWNER = "demo.Example$Nested";
    private static final String SIGNATURE = "([ILjava/lang/Number;)[I";
    private static final String REASON = "reviewed \"here\"";
    private static final String METHOD = "int[] run(int[] a, T value) { return a; }";
    private static final SuppressionEditPlanner PLANNER = new SuppressionEditPlanner(OWNER, "run", SIGNATURE, RULE);

    private enum Phase { NORMAL, NULL_AST, ACQUIRE, RECONCILE }

    @Test
    public void rejectsUnverifiedPlansAndReleasesCancelledCopies() throws Exception {
        String source = source("");
        assertNull(plan(source, null, PLANNER, true, Phase.NULL_AST));
        assertNull(plan(source, REASON, PLANNER, true, Phase.NULL_AST));
        for (Phase phase : List.of(Phase.ACQUIRE, Phase.RECONCILE)) {
            assertThrows(OperationCanceledException.class, () -> plan(source, REASON, PLANNER, true, phase));
        }
    }

    @Test
    public void rejectsShadowedNamesOnlyWhenTheyChangeTheGeneratedAnnotation() throws Exception {
        for (String declaration : List.of("int edu;", "static class edu {}")) {
            String source = source(declaration);
            assertNull(plan(source, null));
            assertNull(plan(source, REASON));
        }
        for (String declaration : List.of("void edu() {}", "@interface SuppressFBWarnings {}")) {
            String source = source(declaration);
            assertEquals("EXACT", plan(source, REASON).matchType);
        }
    }

    @Test
    public void rejectsAnEditThatCompilesButBindsToAnotherAnnotation() throws Exception {
        String source = source("static class edu { static class umd { static class cs { static class findbugs { "
                + "static class annotations { @interface SuppressFBWarnings { String value(); String justification(); } "
                + "} } } } }");
        assertNull(plan(source, null, PLANNER, false));
        assertNull(plan(source, REASON, PLANNER, false));
    }

    @Test
    public void targetsOnlyTheDeclaredOverloadAndEscapesNewJustification() throws Exception {
        String source = source("");
        var prompt = plan(source, null);
        assertTrue(prompt.requiresJustification);
        assertTrue(prompt.edits.isEmpty());
        assertNull(prompt.matchType);
        assertEquals(List.of(), prompt.additionalPatternTypes);

        var edit = plan(source, REASON);
        assertNull(edit.existingJustification);
        assertEquals("EXACT", edit.matchType);
        assertTrue(edit.additionalPatternTypes.isEmpty());
        String updated = apply(source, edit);
        assertTrue(updated.indexOf("@edu.umd.cs.findbugs.annotations.SuppressFBWarnings") > updated.indexOf("run(int a)"));
        assertTrue(updated.contains("SuppressMatchType.EXACT"));
        assertTrue(updated.contains("reviewed \\\"here\\\""));
        assertNull(plan(updated, null));
        assertNull(plan(source, null, new SuppressionEditPlanner(OWNER, "run", "(J)V", RULE), true));
        assertNull(plan(source, null, new SuppressionEditPlanner("demo.Other", "run", SIGNATURE, RULE), true));
    }

    @Test
    public void appendsDefaultWithoutChangingConstantsCommentsOrReason() throws Exception {
        String source = source("@SuppressFBWarnings(value = OLD, justification = WHY /* keep */)");
        var plan = plan(source, "do not replace");
        assertFalse(plan.requiresJustification);
        assertEquals("keep me", plan.existingJustification);
        assertEquals("DEFAULT", plan.matchType);
        assertEquals(List.of("EI_EXPOSE_REP2"), plan.additionalPatternTypes);
        String updated = apply(source, plan);
        assertTrue(updated.contains("justification = WHY /* keep */"));
        assertTrue(updated.contains("OLD, \"EI_EXPOSE_REP\""));
        assertNull(plan(updated, null));
    }

    @Test
    public void excludesAlreadyCoveredPatternsAndPreservesArrayOrder() throws Exception {
        String source = source("@SuppressFBWarnings(value = {OLD, \"EI_EXPOSE_REP2\",}, "
                + "matchType = SuppressMatchType.DEFAULT, justification = WHY)");
        var plan = plan(source, null);
        assertTrue(plan.additionalPatternTypes.isEmpty());
        String updated = apply(source, plan);
        assertTrue(updated.contains("OLD, \"EI_EXPOSE_REP2\", \"EI_EXPOSE_REP\""));
        assertTrue(updated.contains("matchType = SuppressMatchType.DEFAULT"));
        assertNull(plan(updated, null));
    }

    @Test
    public void keepsExactAndHandlesShorthandAndLegacyDefaults() throws Exception {
        String source = source("@SuppressFBWarnings(value = \"EI_EXPOSE\", matchType = SuppressMatchType.EXACT)");
        var exact = plan(source, REASON);
        assertEquals("EXACT", exact.matchType);
        assertTrue(exact.additionalPatternTypes.isEmpty());
        assertNull(plan(apply(source, exact), null));

        for (String value : List.of("OLD", "OLD /* after */", "/* before */ OLD", "OLD // keep\n",
                "/* before */ OLD /* after */", "{OLD, /* keep */ \"OTHER\"}")) {
            String shorthand = source("@SuppressFBWarnings(" + value + ")");
            assertTrue(plan(shorthand, null).requiresJustification);
            String updated = apply(shorthand, plan(shorthand, REASON));
            String original = value.startsWith("{") ? value.substring(1, value.length() - 1) : value;
            assertTrue(updated.contains(original + ", \"EI_EXPOSE_REP\""));
            assertTrue(updated.contains("justification = \"reviewed \\\"here\\\"\""));
            assertNull(plan(updated, null));
        }
        var legacy = plan(source(""), REASON, PLANNER, false);
        assertEquals("DEFAULT", legacy.matchType);
        assertEquals(List.of("EI_EXPOSE_REP2"), legacy.additionalPatternTypes);
        assertFalse(apply(source(""), legacy).contains("matchType"));
    }

    @Test
    public void updatesOnlyBlankStringLiteralsAndKeepsJustificationComments() throws Exception {
        for (String value : List.of("\"\"", "\"   \"")) {
            String source = source("@SuppressFBWarnings(value = OLD, justification = /* why */ " + value + " /* keep */)");
            assertTrue(plan(source, null).requiresJustification);
            String updated = apply(source, plan(source, REASON));
            assertTrue(updated.contains("justification = /* why */ \"reviewed \\\"here\\\"\" /* keep */"));
            assertNull(plan(updated, null));
        }
        for (String value : List.of("EMPTY", "(\"\")", "\"\" /* keep */ + \"\"")) {
            String source = source("@SuppressFBWarnings(value = OLD, justification = " + value + ")");
            assertNull(plan(source, null));
            assertNull(plan(source, REASON));
        }
    }

    @Test
    public void skipsBroadDuplicateRegexAndUnsupportedSuppressions() throws Exception {
        for (String args : List.of("", "({})", "(\"\")", "(\"EI_EXPOSE\")", "(\"ei\")", "(\"malicious_code\")",
                "(value = OLD, matchType = SuppressMatchType.REGEX)")) {
            assertNull(args, plan(source("@SuppressFBWarnings" + args), REASON));
        }
        assertNull(plan(source(""), REASON, new SuppressionEditPlanner(OWNER, "run", SIGNATURE,
                "US_USELESS_SUPPRESSION_ON_METHOD"), true));
    }

    private static String source(String annotation) {
        return "package demo; import edu.umd.cs.findbugs.annotations.*; class Example {\n"
                + "static final String OLD = \"ES_COMPARING_PARAMETER_STRING_WITH_EQ\", WHY = \"keep me\", EMPTY = \"\";\n"
                + "static class Nested<T extends Number> { int run(int a) { return a; }\n"
                + annotation + "\n" + METHOD + "\n}}";
    }

    private static <T> T stub(Class<T> type, BiFunction<String, Object[], Object> answer) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] { type },
                (proxy, method, args) -> answer.apply(method.getName(), args)));
    }

    private static String apply(String source, SuppressionEditPlanner.Plan plan) {
        assertEquals(1, plan.edits.size());
        var edit = plan.edits.get(0);
        int offset = (int) edit.get("offset");
        int length = (int) edit.get("length");
        return source.substring(0, offset) + edit.get("newText") + source.substring(offset + length);
    }

    private static SuppressionEditPlanner.Plan plan(String source, String reason) throws Exception {
        return plan(source, reason, PLANNER, true);
    }

    private static SuppressionEditPlanner.Plan plan(String source, String reason, SuppressionEditPlanner planner,
            boolean exact) throws Exception {
        return plan(source, reason, planner, exact, Phase.NORMAL);
    }

    private static SuppressionEditPlanner.Plan plan(String source, String reason, SuppressionEditPlanner planner,
            boolean exact, Phase phase) throws Exception {
        var options = JavaCore.getOptions();
        JavaCore.setComplianceOptions(JavaCore.VERSION_11, options);
        String annotations = Path.of(SuppressFBWarnings.class.getProtectionDomain().getCodeSource()
                .getLocation().toURI()).toString();
        CompilationUnit ast = parse(source, annotations, options);
        for (var problem : ast.getProblems()) assertFalse(problem.toString(), problem.isError());

        var parent = new NullProgressMonitor();
        class WorkingCopyFixture {
            WorkingCopyOwner registeredOwner;
            String bufferContents;
            int discardCount;

            void cancel(IProgressMonitor child) {
                assertNotNull(child);
                assertNotSame(parent, child);
                parent.setCanceled(true);
                assertTrue("Cancellation was not propagated", child.isCanceled());
                throw new OperationCanceledException();
            }

            final IBuffer buffer = stub(IBuffer.class, (name, args) -> {
                assertEquals("setContents", name);
                bufferContents = (String) args[0];
                return null;
            });

            final ICompilationUnit copy = stub(ICompilationUnit.class, (name, args) -> {
                switch (name) {
                    case "getBuffer": return buffer;
                    case "reconcile":
                        assertSame(registeredOwner, args[2]);
                        assertNotNull(bufferContents);
                        if (phase == Phase.RECONCILE) cancel((IProgressMonitor) args[3]);
                        return phase == Phase.NULL_AST ? null : parse(bufferContents, annotations, options);
                    case "discardWorkingCopy":
                        registeredOwner = null;
                        discardCount++;
                        return null;
                    default: throw new AssertionError(name);
                }
            });

            final IJavaProject project = stub(IJavaProject.class, (name, args) -> {
                assertEquals("getOptions", name);
                return options;
            });

            final ICompilationUnit unit = stub(ICompilationUnit.class, (name, args) -> {
                switch (name) {
                    case "getJavaProject": return project;
                    case "getWorkingCopy":
                        assertNull(registeredOwner);
                        registeredOwner = (WorkingCopyOwner) args[0];
                        assertTrue(registeredOwner.getProblemRequestor(copy).isActive());
                        // JDT can register the copy before getWorkingCopy returns.
                        if (phase == Phase.ACQUIRE) cancel((IProgressMonitor) args[1]);
                        return copy;
                    case "findWorkingCopy": return registeredOwner == args[0] ? copy : null;
                    default: throw new AssertionError(name);
                }
            });
        }

        var fixture = new WorkingCopyFixture();
        try {
            return planner.prepare(fixture.unit, ast, source, exact, reason, parent);
        } finally {
            assertNull(fixture.registeredOwner);
            if (phase != Phase.NORMAL || fixture.bufferContents != null) assertEquals(1, fixture.discardCount);
        }
    }

    private static CompilationUnit parse(String source, String annotations, Map<String, String> options) {
        var parser = ASTParser.newParser(AST.getJLSLatest());
        parser.setEnvironment(new String[] { annotations }, null, null, true);
        parser.setCompilerOptions(options);
        parser.setUnitName("demo/Example.java");
        parser.setSource(source.toCharArray());
        parser.setResolveBindings(true);
        return (CompilationUnit) parser.createAST(null);
    }
}
