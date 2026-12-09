package com.spotbugs.vscode.runner.internal;

import java.util.List;

/** Engine-independent paths prepared for one analysis. Contains no owned resources. */
public final class PreparedAnalysisInput {
    private final List<String> targets;
    private final List<String> sourceLookupPaths;
    private final List<String> auxClasspaths;

    public PreparedAnalysisInput(List<String> targets, List<String> sourceLookupPaths, List<String> auxClasspaths) {
        this.targets = List.copyOf(targets);
        this.sourceLookupPaths = List.copyOf(sourceLookupPaths);
        this.auxClasspaths = List.copyOf(auxClasspaths);
    }

    public List<String> getTargets() { return targets; }
    public List<String> getSourceLookupPaths() { return sourceLookupPaths; }
    public List<String> getAuxClasspaths() { return auxClasspaths; }
}
