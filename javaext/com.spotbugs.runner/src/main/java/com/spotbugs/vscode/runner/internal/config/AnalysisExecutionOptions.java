package com.spotbugs.vscode.runner.internal.config;

import java.util.List;
import java.util.ArrayList;
import java.util.Map;
import java.util.LinkedHashMap;
import java.util.Collections;

import com.spotbugs.vscode.runner.api.AnalysisPlugin;

/** Validated, fully resolved options for one engine execution. */
public final class AnalysisExecutionOptions {
    private final Effort effort;
    private final int rankThreshold;
    private final int confidenceThreshold;
    private final List<String> includeFilterPaths;
    private final List<String> excludeFilterPaths;
    private final List<String> excludeBaselineBugsPaths;
    private final List<AnalysisPlugin> plugins;
    private final Map<String, Boolean> detectors;
    private final boolean includeAnalyzedClassNames;
    private final boolean includeAnalyzedSourcePaths;

    AnalysisExecutionOptions(Effort effort, int rankThreshold, int confidenceThreshold,
            List<String> includeFilterPaths, List<String> excludeFilterPaths,
            List<String> excludeBaselineBugsPaths, List<AnalysisPlugin> plugins, Map<String, Boolean> detectors,
            boolean includeAnalyzedClassNames, boolean includeAnalyzedSourcePaths) {
        this.effort = effort;
        this.rankThreshold = rankThreshold;
        this.confidenceThreshold = confidenceThreshold;
        this.includeFilterPaths = List.copyOf(includeFilterPaths);
        this.excludeFilterPaths = List.copyOf(excludeFilterPaths);
        this.excludeBaselineBugsPaths = List.copyOf(excludeBaselineBugsPaths);
        this.plugins = List.copyOf(plugins);
        this.detectors = Collections.unmodifiableMap(new LinkedHashMap<>(detectors));
        this.includeAnalyzedClassNames = includeAnalyzedClassNames;
        this.includeAnalyzedSourcePaths = includeAnalyzedSourcePaths;
    }

    public Effort getEffort() { return effort; }
    public int getRankThreshold() { return rankThreshold; }
    public int getConfidenceThreshold() { return confidenceThreshold; }
    public List<String> getIncludeFilterPaths() { return includeFilterPaths; }
    public List<String> getExcludeFilterPaths() { return excludeFilterPaths; }
    public List<String> getExcludeBaselineBugsPaths() { return excludeBaselineBugsPaths; }
    public List<AnalysisPlugin> getPlugins() { return plugins; }
    public Map<String, Boolean> getDetectors() { return detectors; }
    public boolean isIncludeAnalyzedClassNames() { return includeAnalyzedClassNames; }
    public boolean isIncludeAnalyzedSourcePaths() { return includeAnalyzedSourcePaths; }
    public List<String> getPluginPaths() {
        List<String> paths = new ArrayList<>();
        for (AnalysisPlugin plugin : plugins) paths.add(plugin.getPath());
        return paths;
    }
}
