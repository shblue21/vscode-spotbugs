package com.spotbugs.vscode.runner.internal;

import java.nio.file.Path;
import java.util.List;

/** Engine-independent paths prepared for one analysis. Contains no owned resources. */
public final class PreparedAnalysisInput {
    private final ResolvedTargets targets;
    private final List<String> sourceLookupPaths;
    private final List<String> auxClasspaths;

    PreparedAnalysisInput(ResolvedTargets targets, List<String> sourceLookupPaths, List<String> auxClasspaths) {
        this.targets = targets;
        this.sourceLookupPaths = List.copyOf(sourceLookupPaths);
        this.auxClasspaths = List.copyOf(auxClasspaths);
    }

    Path verifiedSource(String className) { return targets.verifiedSource(className); }
    boolean hasMissingSourceOutputs() { return targets.missingSourceOutputs; }
    public List<String> getTargets() { return targets.paths; }
    public List<String> getSourceLookupPaths() { return sourceLookupPaths; }
    public List<String> getAuxClasspaths() { return auxClasspaths; }
}
