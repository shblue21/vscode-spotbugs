package com.spotbugs.vscode.runner.internal;

import static org.junit.Assert.*;
import java.io.File;
import java.nio.file.Files;
import java.util.List;
import java.util.Map;
import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class InputMaterializerTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    @Test
    public void explicitArtifactDirectoryDoesNotResolveJavaSources() throws Exception {
        File source = temporary.newFolder("src");
        File output = temporary.newFolder("bin");
        Files.createFile(new File(source, "Example.java").toPath());
        File compiled = new File(output, "Example.class");
        Files.createFile(compiled.toPath());
        InputMaterializer materializer = new InputMaterializer();
        assertTrue(materializer.resolveTargets(new AnalysisInput[] {
                new AnalysisInput(AnalysisInput.Kind.ARTIFACT, source.getPath())
        }, List.of(output), List.of(source.getPath()), Map.of(source.getPath(), output.getPath()), null).isEmpty());
        assertEquals(List.of(compiled.getAbsolutePath()), materializer.resolveTargets(new AnalysisInput[] {
                new AnalysisInput(AnalysisInput.Kind.SOURCE, new File(source, "Example.java").getPath())
        }, List.of(output), List.of(source.getPath()), Map.of(source.getPath(), output.getPath()), null));
    }

    @Test
    public void additionalMappedSourceDirectoryUsesOnlyMatchingClassesInTheSharedOutput() throws Exception {
        File primary = temporary.newFolder("src");
        File shared = temporary.newFolder("shared");
        File output = temporary.newFolder("classes");
        Files.createFile(new File(primary, "App.java").toPath());
        Files.createFile(new File(shared, "Broken.java").toPath());
        File app = new File(output, "App.class");
        File broken = new File(output, "Broken.class");
        Files.createFile(app.toPath());
        Files.createFile(broken.toPath());
        Files.createFile(new File(output, "Other.class").toPath());
        Files.createFile(new File(shared, "stray.jar").toPath());
        var checks = Files.createDirectory(shared.toPath().resolve("checks"));
        var child = Files.createDirectory(shared.toPath().resolve("child"));
        Files.createFile(checks.resolve("Moved.java"));
        Files.createFile(child.resolve("Keep.java"));
        Files.createFile(Files.createDirectory(output.toPath().resolve("checks")).resolve("Moved.class"));
        Files.createFile(Files.createDirectory(output.toPath().resolve("child")).resolve("Keep.class"));
        var keep = Files.createFile(output.toPath().resolve("Keep.class"));

        var sharedInput = new AnalysisInput(AnalysisInput.Kind.SOURCE, shared.getPath(),
                List.of(child.toString(), checks.toString()));
        var inputs = new AnalysisInput[] {
                new AnalysisInput(AnalysisInput.Kind.SOURCE, primary.getPath()),
                sharedInput,
                new AnalysisInput(AnalysisInput.Kind.SOURCE, child.toString()) };
        var mappings = Map.of(primary.getPath(), output.getPath(), shared.getPath(), output.getPath(),
                child.toString(), output.getPath());
        var materializer = new InputMaterializer();
        var actualTargets = materializer.resolveTargets(
                inputs, List.of(output), List.of(primary.getPath()), mappings, null);
        assertEquals(List.of(app.getAbsolutePath(), broken.getAbsolutePath(), keep.toString()), actualTargets);
        var targetsWithoutOutput = materializer.resolveTargets(new AnalysisInput[] { sharedInput },
                List.of(), List.of(primary.getPath()), mappings, null);
        assertTrue(targetsWithoutOutput.isEmpty());
    }

    @Test
    public void multipleExplicitInputsAreDeduplicatedInOrder() throws Exception {
        File a = temporary.newFile("A.class");
        File b = temporary.newFile("B.jar");
        assertEquals(List.of(a.getAbsolutePath(), b.getAbsolutePath()), new InputMaterializer().resolveTargets(
                new AnalysisInput[] { new AnalysisInput(AnalysisInput.Kind.ARTIFACT, a.getPath()),
                    new AnalysisInput(AnalysisInput.Kind.ARTIFACT, b.getPath()), new AnalysisInput(AnalysisInput.Kind.ARTIFACT, a.getPath()) },
                List.of(), List.of(), Map.of(), null));
    }

    @Test(expected = java.util.concurrent.CancellationException.class)
    public void cancellationPreventsEnumeration() {
        NullProgressMonitor monitor = new NullProgressMonitor();
        monitor.setCanceled(true);
        new ArtifactInputMaterializer().resolveTargets(temporary.getRoot().getPath(), monitor);
    }
}
