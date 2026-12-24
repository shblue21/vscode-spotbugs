package com.spotbugs.vscode.runner.api;

import java.util.List;
import java.util.Map;

/**
 * Wire/JSON configuration schema. Mirrors user-provided fields and is parsed
 * directly from JSON at the command boundary. Use with a validator/mapper to
 * produce the domain {@code AnalysisConfig}.
 */
public class ConfigSchema {
    private String effort;                    // "min" | "less" | "default" | "max"
    private List<String> targetResolutionRoots; // optional
    private List<String> runtimeClasspaths;   // optional
    private List<String> extraAuxClasspaths;  // optional
    private List<String> sourcepaths;         // optional source roots for target selection
    private List<String> sourceLookupPaths;   // optional roots for locating source files
    private Map<String, String> sourceOutputs; // optional source-to-output mapping
    private String minimumConfidence;
    private Integer priorityThreshold;        // optional
    private List<String> includeFilterPaths;  // optional
    private List<String> excludeFilterPaths;  // optional
    private List<String> excludeBaselineBugsPaths; // optional
    private List<AnalysisPlugin> plugins;
    private Map<String, Boolean> detectors;             // optional
    private Boolean includeBaselineXml;       // optional command output
    private Boolean includeAnalyzedClassNames; // optional command output
    private Boolean includeAnalyzedSourcePaths; // optional command output

    public String getEffort() { return effort; }
    public List<String> getTargetResolutionRoots() { return targetResolutionRoots; }
    public List<String> getRuntimeClasspaths() { return runtimeClasspaths; }
    public List<String> getExtraAuxClasspaths() { return extraAuxClasspaths; }
    public List<String> getSourcepaths() { return sourcepaths; }
    public List<String> getSourceLookupPaths() { return sourceLookupPaths; }
    public Map<String, String> getSourceOutputs() { return sourceOutputs; }
    public String getMinimumConfidence() { return minimumConfidence; }
    public Integer getPriorityThreshold() { return priorityThreshold; }
    public List<String> getIncludeFilterPaths() { return includeFilterPaths; }
    public List<String> getExcludeFilterPaths() { return excludeFilterPaths; }
    public List<String> getExcludeBaselineBugsPaths() { return excludeBaselineBugsPaths; }
    public Map<String, Boolean> getDetectors() { return detectors; }
    public List<AnalysisPlugin> getPlugins() { return plugins; }
    public Boolean getIncludeBaselineXml() { return includeBaselineXml; }
    public Boolean getIncludeAnalyzedClassNames() { return includeAnalyzedClassNames; }
    public Boolean getIncludeAnalyzedSourcePaths() { return includeAnalyzedSourcePaths; }
}
