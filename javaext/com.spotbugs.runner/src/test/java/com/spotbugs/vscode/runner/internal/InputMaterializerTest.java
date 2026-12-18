package com.spotbugs.vscode.runner.internal;

import static org.junit.Assert.*;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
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
        Path javaFile = Files.createFile(source.toPath().resolve("Example.java"));
        File compiled = new File(output, "Example.class");
        Files.createFile(compiled.toPath());
        InputMaterializer materializer = new InputMaterializer();
        var outputs = List.of(output);
        var roots = List.of(source.getPath());
        var mappings = Map.of(source.getPath(), output.getPath());

        var artifact = new AnalysisInput(AnalysisInput.Kind.ARTIFACT, source.getPath());
        var artifactTargets = materializer.resolveTargets(
                new AnalysisInput[] { artifact }, outputs, roots, mappings, null);
        assertTrue(artifactTargets.paths.isEmpty());

        var javaSource = new AnalysisInput(AnalysisInput.Kind.SOURCE, javaFile.toString());
        var sourceTargets = materializer.resolveTargets(
                new AnalysisInput[] { javaSource }, outputs, roots, mappings, null);
        assertEquals(List.of(compiled.getAbsolutePath()), sourceTargets.paths);
    }

    @Test
    public void sharedSourceWalkStopsAtNestedRootsAndIncludesSelectedChild() throws Exception {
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
        assertEquals(List.of(app.getAbsolutePath(), broken.getAbsolutePath(), keep.toString()), actualTargets.paths);
        var targetsWithoutOutput = materializer.resolveTargets(new AnalysisInput[] { sharedInput },
                List.of(), List.of(primary.getPath()), mappings, null);
        assertTrue(targetsWithoutOutput.paths.isEmpty());
    }

    @Test
    public void multipleExplicitInputsAreDeduplicatedInOrder() throws Exception {
        File a = temporary.newFile("A.class");
        File b = temporary.newFile("B.jar");
        var inputs = new AnalysisInput[] {
                new AnalysisInput(AnalysisInput.Kind.ARTIFACT, a.getPath()),
                new AnalysisInput(AnalysisInput.Kind.ARTIFACT, b.getPath()),
                new AnalysisInput(AnalysisInput.Kind.ARTIFACT, a.getPath())
        };

        var result = new InputMaterializer().resolveTargets(inputs, List.of(), List.of(), Map.of(), null);
        assertEquals(List.of(a.getAbsolutePath(), b.getAbsolutePath()), result.paths);
    }

    @Test
    public void conflictingSourcesStayUnverifiedWhenAnInputRepeats() {
        Path local = Path.of("src", "Definitions.java");
        Path shared = Path.of("shared", "Definitions.java");
        var localTargets = new ResolvedTargets(List.of(), Map.of("demo.A", Optional.of(local)));
        var sharedTargets = new ResolvedTargets(List.of(), Map.of("demo.A", Optional.of(shared)));
        Map<String, Optional<Path>> sources = new HashMap<>();

        localTargets.mergeSourcesInto(sources);
        localTargets.mergeSourcesInto(sources);
        assertEquals(Optional.of(local), sources.get("demo.A"));

        sharedTargets.mergeSourcesInto(sources);
        localTargets.mergeSourcesInto(sources);
        assertEquals(Optional.empty(), sources.get("demo.A"));
    }

    @Test(expected = java.util.concurrent.CancellationException.class)
    public void cancellationPreventsEnumeration() {
        NullProgressMonitor monitor = new NullProgressMonitor();
        monitor.setCanceled(true);
        new ArtifactInputMaterializer().resolveTargets(temporary.getRoot().getPath(), monitor);
    }
}
