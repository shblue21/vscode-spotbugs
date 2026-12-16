package com.spotbugs.vscode.runner.internal;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

import org.eclipse.core.runtime.IProgressMonitor;

public final class InputMaterializer {
    public List<String> resolveTargets(AnalysisInput[] inputs, List<File> outputs,
            List<String> sources, Map<String, String> sourceOutputs, IProgressMonitor monitor) throws IOException {
        if (inputs.length == 1 && inputs[0].kind == AnalysisInput.Kind.COMPILATION_UNIT) {
            if (outputs.size() != 1) return List.of();
            return new CompilationUnitInputMaterializer().resolveTargets(inputs[0].path, outputs.get(0), monitor);
        }

        LinkedHashSet<String> targets = new LinkedHashSet<>();
        SourceInputMaterializer source = new SourceInputMaterializer();
        ArtifactInputMaterializer artifact = new ArtifactInputMaterializer();
        for (AnalysisInput input : inputs) {
            if (input.kind == AnalysisInput.Kind.SOURCE) {
                targets.addAll(source.resolveTargets(
                        new String[] { input.path }, outputs, sources, sourceOutputs, input.nestedSourceRoots, monitor));
            } else if (input.kind == AnalysisInput.Kind.ARTIFACT) {
                targets.addAll(artifact.resolveTargets(input.path, monitor));
            } else {
                throw new IllegalArgumentException("A compilation unit must be analyzed alone");
            }
        }
        return new ArrayList<>(targets);
    }
}
