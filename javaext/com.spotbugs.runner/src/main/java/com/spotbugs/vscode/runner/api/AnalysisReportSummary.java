package com.spotbugs.vscode.runner.api;

import java.util.List;

public final class AnalysisReportSummary {
    private final int analyzedCodeSize;
    private final int analyzedClassCount;
    private final int analyzedPackageCount;
    private final List<String> analyzedClassNames;

    public AnalysisReportSummary(int analyzedCodeSize, int analyzedClassCount, int analyzedPackageCount) {
        this(analyzedCodeSize, analyzedClassCount, analyzedPackageCount, null);
    }

    public AnalysisReportSummary(int analyzedCodeSize, int analyzedClassCount, int analyzedPackageCount,
            List<String> analyzedClassNames) {
        this.analyzedCodeSize = analyzedCodeSize;
        this.analyzedClassCount = analyzedClassCount;
        this.analyzedPackageCount = analyzedPackageCount;
        this.analyzedClassNames = analyzedClassNames == null ? null : List.copyOf(analyzedClassNames);
    }

    public int getAnalyzedCodeSize() {
        return analyzedCodeSize;
    }

    public int getAnalyzedClassCount() {
        return analyzedClassCount;
    }

    public int getAnalyzedPackageCount() {
        return analyzedPackageCount;
    }

    /** Returns null when class names were not requested or are unavailable. */
    public List<String> getAnalyzedClassNames() {
        return analyzedClassNames;
    }
}
