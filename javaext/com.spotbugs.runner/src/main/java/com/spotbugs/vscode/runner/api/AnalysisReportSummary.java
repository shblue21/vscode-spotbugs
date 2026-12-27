package com.spotbugs.vscode.runner.api;

import java.util.Collection;
import java.util.List;

public final class AnalysisReportSummary {
    private final int analyzedCodeSize;
    private final int analyzedClassCount;
    private final int analyzedPackageCount;
    private final List<String> analyzedClassNames;
    private final List<String> analyzedSourcePaths;
    private final List<String> unknownSourcePackages;
    private final Integer analyzedOutputDepth;
    private final Integer looseClassOutputDepth;

    public AnalysisReportSummary(int analyzedCodeSize, int analyzedClassCount, int analyzedPackageCount) {
        this(analyzedCodeSize, analyzedClassCount, analyzedPackageCount, null);
    }

    public AnalysisReportSummary(int analyzedCodeSize, int analyzedClassCount, int analyzedPackageCount,
            List<String> analyzedClassNames) {
        this(analyzedCodeSize, analyzedClassCount, analyzedPackageCount, analyzedClassNames, null, null);
    }

    public AnalysisReportSummary(int analyzedCodeSize, int analyzedClassCount, int analyzedPackageCount,
            List<String> analyzedClassNames, Collection<String> analyzedSourcePaths,
            Collection<String> unknownSourcePackages) {
        this(analyzedCodeSize, analyzedClassCount, analyzedPackageCount, analyzedClassNames,
                analyzedSourcePaths, unknownSourcePackages, null, null);
    }

    private AnalysisReportSummary(int analyzedCodeSize, int analyzedClassCount, int analyzedPackageCount,
            List<String> analyzedClassNames, Collection<String> analyzedSourcePaths,
            Collection<String> unknownSourcePackages, Integer analyzedOutputDepth, Integer looseClassOutputDepth) {
        this.analyzedCodeSize = analyzedCodeSize;
        this.analyzedClassCount = analyzedClassCount;
        this.analyzedPackageCount = analyzedPackageCount;
        this.analyzedClassNames = analyzedClassNames == null ? null : List.copyOf(analyzedClassNames);
        this.analyzedSourcePaths = analyzedSourcePaths == null ? null : List.copyOf(analyzedSourcePaths);
        this.unknownSourcePackages = unknownSourcePackages == null || unknownSourcePackages.isEmpty()
                ? null : List.copyOf(unknownSourcePackages);
        this.analyzedOutputDepth = analyzedOutputDepth;
        this.looseClassOutputDepth = looseClassOutputDepth;
    }

    public AnalysisReportSummary withAnalyzedOutputDepth(int depth) {
        return new AnalysisReportSummary(analyzedCodeSize, analyzedClassCount, analyzedPackageCount,
                analyzedClassNames, analyzedSourcePaths, unknownSourcePackages, depth, null);
    }

    public AnalysisReportSummary withLooseClassOutputDepth(int depth) {
        return new AnalysisReportSummary(analyzedCodeSize, analyzedClassCount, analyzedPackageCount,
                analyzedClassNames, analyzedSourcePaths, unknownSourcePackages, null, depth);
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

    /**
     * Paths relative to a source root, or null when not collected.
     * An empty list means no source file was identified for any visited class.
     */
    public List<String> getAnalyzedSourcePaths() {
        return analyzedSourcePaths;
    }

    /**
     * Dotted names of packages with unidentified source files, or null when none were recorded.
     * The empty string represents the default package.
     */
    public List<String> getUnknownSourcePackages() {
        return unknownSourcePackages;
    }

    /** Package levels from the verified output root to the selection, or null if unverified. */
    public Integer getAnalyzedOutputDepth() {
        return analyzedOutputDepth;
    }

    /**
     * Package levels from the verified loose class output root to the selection.
     * Null unless all reported locations in a mixed output belong to loose classes.
     */
    public Integer getLooseClassOutputDepth() {
        return looseClassOutputDepth;
    }
}
