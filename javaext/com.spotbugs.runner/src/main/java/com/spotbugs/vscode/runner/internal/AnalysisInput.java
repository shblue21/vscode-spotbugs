package com.spotbugs.vscode.runner.internal;

import java.util.List;

public final class AnalysisInput {
    public enum Kind { SOURCE, ARTIFACT, COMPILATION_UNIT }
    public final Kind kind;
    public final String path;
    public final List<String> nestedSourceRoots;
    public final boolean checkMissingOutputs;

    public AnalysisInput(Kind kind, String path) {
        this(kind, path, List.of());
    }

    public AnalysisInput(Kind kind, String path, List<String> nestedSourceRoots) {
        this(kind, path, nestedSourceRoots, false);
    }

    public AnalysisInput(Kind kind, String path, List<String> nestedSourceRoots, boolean checkMissingOutputs) {
        if (kind == null || path == null || path.trim().isEmpty()) throw new IllegalArgumentException("Analysis input requires kind and path");
        this.kind = kind;
        this.path = path;
        this.nestedSourceRoots = List.copyOf(nestedSourceRoots);
        this.checkMissingOutputs = checkMissingOutputs;
    }
}
