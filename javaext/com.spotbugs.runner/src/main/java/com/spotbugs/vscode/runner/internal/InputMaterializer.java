package com.spotbugs.vscode.runner.internal;

import java.io.File;
import java.io.IOException;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

import org.eclipse.core.runtime.IProgressMonitor;

public final class InputMaterializer {
    private final SourceInputMaterializer sourceMaterializer;

    public InputMaterializer() {
        this(new SourceInputMaterializer());
    }

    InputMaterializer(SourceInputMaterializer sourceMaterializer) {
        this.sourceMaterializer = Objects.requireNonNull(sourceMaterializer, "sourceMaterializer");
    }

    ResolvedTargets resolveTargets(AnalysisInput[] inputs, List<File> outputs,
            List<String> sources, Map<String, String> sourceOutputs, IProgressMonitor monitor) throws IOException {
        if (inputs.length == 1 && inputs[0].kind == AnalysisInput.Kind.COMPILATION_UNIT) {
            List<String> paths = outputs.size() == 1
                    ? new CompilationUnitInputMaterializer().resolveTargets(inputs[0].path, outputs.get(0), monitor)
                    : List.of();
            return new ResolvedTargets(paths, Map.of());
        }

        Map<String, Optional<Path>> verifiedSources = new HashMap<>();
        LinkedHashSet<String> targets = new LinkedHashSet<>();
        boolean missingSourceOutputs = false;
        ArtifactInputMaterializer artifactMaterializer = new ArtifactInputMaterializer();
        for (AnalysisInput input : inputs) {
            if (input.kind == AnalysisInput.Kind.SOURCE) {
                ResolvedTargets selected = sourceMaterializer.resolveTargetsWithSources(
                        new String[] { input.path }, outputs, sources, sourceOutputs, input.nestedSourceRoots,
                        input.checkMissingOutputs, monitor);
                targets.addAll(selected.paths);
                selected.mergeSourcesInto(verifiedSources);
                missingSourceOutputs |= selected.missingSourceOutputs;
            } else if (input.kind == AnalysisInput.Kind.ARTIFACT) {
                targets.addAll(artifactMaterializer.resolveTargets(input.path, monitor));
            } else {
                throw new IllegalArgumentException("A compilation unit must be analyzed alone");
            }
        }
        return new ResolvedTargets(targets, verifiedSources, missingSourceOutputs);
    }
}
