package com.spotbugs.vscode.runner.internal;

import java.util.List;

public final class AnalysisInput {
    public enum Kind { SOURCE, ARTIFACT, COMPILATION_UNIT }
    public final Kind kind;
    public final String path;
    public final List<String> nestedSourceRoots;

    public AnalysisInput(Kind kind, String path) {
        this(kind, path, List.of());
    }

    public AnalysisInput(Kind kind, String path, List<String> nestedSourceRoots) {
        if (kind == null || path == null || path.trim().isEmpty()) throw new IllegalArgumentException("Analysis input requires kind and path");
        this.kind = kind;
        this.path = path;
        this.nestedSourceRoots = List.copyOf(nestedSourceRoots);
    }
}
