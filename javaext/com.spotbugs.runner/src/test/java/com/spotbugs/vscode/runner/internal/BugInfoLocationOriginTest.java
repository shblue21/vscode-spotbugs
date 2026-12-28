package com.spotbugs.vscode.runner.internal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

import java.nio.file.Files;
import java.util.List;
import java.util.Map;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.spotbugs.vscode.runner.api.BugInfo;

import edu.umd.cs.findbugs.BugInstance;
import edu.umd.cs.findbugs.ClassAnnotation;
import edu.umd.cs.findbugs.FieldAnnotation;
import edu.umd.cs.findbugs.MethodAnnotation;
import edu.umd.cs.findbugs.Priorities;
import edu.umd.cs.findbugs.SourceLineAnnotation;
import edu.umd.cs.findbugs.classfile.ICodeBase;
import edu.umd.cs.findbugs.classfile.impl.ClassFactory;
import edu.umd.cs.findbugs.classfile.impl.ZipFileCodeBase;

public class BugInfoLocationOriginTest {

    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    private static final Gson GSON = new Gson();
    private static final String CLASS_NAME = "com.acme.Example";
    private static final String SOURCE_FILE = "Example.java";

    @Test
    public void classifiesSupportedLocationOrigins() {
        SourceLineAnnotation line = new SourceLineAnnotation("com.acme.Other", SOURCE_FILE, 10, 10, 0, 0);
        BugInfo direct = info(bug().addClass(CLASS_NAME).addSourceLine(line));
        assertEquals("directSourceLine", origin(direct));
        assertEquals(CLASS_NAME, direct.getClassName());
        assertEquals("com.acme.Other", direct.getLocationClassName());
        assertFalse(asJson(direct).has("locationClassName"));

        MethodAnnotation method = new MethodAnnotation(CLASS_NAME, "run", "()V", false);
        method.setSourceLines(source(20, 24));
        BugInfo methodInfo = info(bug().addClass(CLASS_NAME).addMethod(method));
        assertEquals("primaryMethod", origin(methodInfo));
        assertEquals(CLASS_NAME, methodInfo.getMethodClassName());

        FieldAnnotation field = new FieldAnnotation(CLASS_NAME, "value", "I", false);
        field.setSourceLines(source(30, 30));
        assertEquals("primaryField", origin(info(bug().addClass(CLASS_NAME).addField(field))));

        ClassAnnotation clazz = new ClassAnnotation(CLASS_NAME);
        clazz.setSourceLines(source(34, 289));
        BugInfo classInfo = info(bug().add(clazz));
        assertEquals("primaryClass", origin(classInfo));
        assertEquals(34, classInfo.getStartLine());
        assertEquals(289, classInfo.getEndLine());
        assertFalse(asJson(classInfo).has("methodClassName"));
        assertEquals("\"unknown\"", GSON.toJson(BugInfo.LocationOrigin.UNKNOWN));
    }

    @Test
    public void preservesMethodOwnerWhenItDiffersFromPrimaryClass() {
        MethodAnnotation method = new MethodAnnotation("com.acme.Other", "run", "()V", false);
        BugInfo info = info(bug().addClass(CLASS_NAME).addMethod(method));
        var json = asJson(info);

        assertEquals(CLASS_NAME, info.getClassName());
        assertEquals("com.acme.Other", json.get("methodClassName").getAsString());
        assertEquals("run", info.getMethodName());
        assertEquals("()V", info.getMethodSignature());
    }

    @Test
    public void jarMethodLocationRequiresTheSameClassAndAUsableMethodLine() {
        MethodAnnotation method = new MethodAnnotation(CLASS_NAME, "run", "()V", false);
        method.setSourceLines(source(20, 24));
        BugInfo match = info(bug().addClass(CLASS_NAME).addMethod(method));
        assertFalse(asJson(match).has("jarMethodLocation"));
        match.markJarMethodLocation();
        assertEquals(new JsonPrimitive(true), asJson(match).get("jarMethodLocation"));

        SourceLineAnnotation other = new SourceLineAnnotation("com.acme.Other", SOURCE_FILE, 20, 20, 0, 0);
        assertNotMarked(bug().addClass(CLASS_NAME).addMethod(method).addSourceLine(other));
        assertNotMarked(bug().addClass(CLASS_NAME).addMethod("com.acme.Other", "run", "()V", false)
                .addSourceLine(source(20, 20)));
        assertNotMarked(bug().addClass("com.acme.Other").addMethod(method).addSourceLine(source(20, 20)));
        assertNotMarked(bug().addClass(CLASS_NAME).addMethod(CLASS_NAME, "<init>", "()V", false)
                .addSourceLine(source(20, 20)));
        assertNotMarked(bug().addClass(CLASS_NAME).addSourceLine(source(20, 20)));

        SourceLineAnnotation kotlin = new SourceLineAnnotation(CLASS_NAME, "Example.kt", 20, 20, 0, 0);
        assertNotMarked(bug().addClass(CLASS_NAME).addMethod(method).addSourceLine(kotlin));

        FieldAnnotation field = new FieldAnnotation(CLASS_NAME, "value", "I", false);
        field.setSourceLines(source(20, 20));
        assertNotMarked(bug().addClass(CLASS_NAME).addMethod(CLASS_NAME, "run", "()V", false).addField(field));
    }

    @Test
    public void reportedOriginsSkipMissingAndAuxiliaryClassesWithoutLosingLaterMatches() throws Exception {
        try (var classPath = ClassFactory.instance().createClassPath()) {
            var app = jarWithClass("App", true);
            classPath.addCodeBase(app);
            classPath.addCodeBase(jarWithClass("Dependency", false));
            List<BugInstance> bugs = List.of(location("Missing"), location("Dependency"), location("App"));

            assertEquals(Map.of("q/App.class", app.getPathName()),
                    DeferredSarifBugReporter.reportedClassFiles(classPath, bugs));
        }
    }

    private ICodeBase jarWithClass(String name, boolean application) throws Exception {
        var file = temporary.newFile(name + ".jar");
        try (var jar = new JarOutputStream(Files.newOutputStream(file.toPath()))) {
            jar.putNextEntry(new JarEntry("q/" + name + ".class"));
        }
        var locator = ClassFactory.instance().createFilesystemCodeBaseLocator(file.getAbsolutePath());
        var base = new ZipFileCodeBase(locator, file);
        base.setApplicationCodeBase(application);
        return base;
    }

    private static BugInstance location(String name) {
        return bug().addClass("q." + name)
                .addSourceLine(new SourceLineAnnotation("q." + name, name + ".java", 5, 5, 0, 0));
    }

    private static void assertNotMarked(BugInstance bug) {
        BugInfo info = info(bug);
        info.markJarMethodLocation();
        assertFalse(asJson(info).has("jarMethodLocation"));
    }

    @Test
    public void sharedUnknownTopLevelSourceKeepsMemberOrigin() {
        SourceLineAnnotation unknown = SourceLineAnnotation.createUnknown(CLASS_NAME, SOURCE_FILE);
        MethodAnnotation method = new MethodAnnotation(CLASS_NAME, "run", "()V", false);
        method.setSourceLines(unknown);
        BugInstance bug = bug().addClass(CLASS_NAME).addSourceLine(unknown).addMethod(method);

        BugInfo unknownMethod = info(bug);
        assertEquals("primaryMethod", origin(unknownMethod));
        unknownMethod.markJarMethodLocation();
        assertFalse(asJson(unknownMethod).has("jarMethodLocation"));
    }

    private static String origin(BugInfo info) {
        return asJson(info).get("locationOrigin").getAsString();
    }

    private static JsonObject asJson(BugInfo info) {
        return GSON.toJsonTree(info).getAsJsonObject();
    }

    private static BugInfo info(BugInstance bug) {
        return new BugInfo(bug);
    }

    private static BugInstance bug() {
        return new BugInstance("ICAST_BAD_SHIFT_AMOUNT", Priorities.LOW_PRIORITY);
    }

    private static SourceLineAnnotation source(int startLine, int endLine) {
        return new SourceLineAnnotation(CLASS_NAME, SOURCE_FILE, startLine, endLine, 0, 0);
    }
}
