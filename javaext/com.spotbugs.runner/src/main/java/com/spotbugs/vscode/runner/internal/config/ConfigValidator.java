package com.spotbugs.vscode.runner.internal.config;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

import com.spotbugs.vscode.runner.api.ConfigError;
import com.spotbugs.vscode.runner.api.AnalysisPlugin;
import com.spotbugs.vscode.runner.api.ConfigSchema;

import edu.umd.cs.findbugs.BugRanker;
import edu.umd.cs.findbugs.Priorities;

/** Validates a wire schema and maps to a domain AnalysisConfig. */
public class ConfigValidator {

    public ConfigValidationResult validate(ConfigSchema schema) {
        if (schema == null) {
            return ConfigValidationResult.error("CFG_BAD_JSON", "Missing configuration");
        }

        Integer confidenceThreshold = null;
        String confidence = schema.getMinimumConfidence();
        if (confidence != null) {
            switch (confidence) {
                case "default": break;
                case "high": confidenceThreshold = Priorities.HIGH_PRIORITY; break;
                case "medium": confidenceThreshold = Priorities.NORMAL_PRIORITY; break;
                case "low": confidenceThreshold = Priorities.LOW_PRIORITY; break;
                default: return ConfigValidationResult.error("CFG_CONFIDENCE_INVALID",
                        "minimumConfidence must be default, high, medium, or low");
            }
        }

        // Effort normalization (default on unknown)
        Effort effort = Effort.fromString(schema.getEffort());

        List<String> targetResolutionRoots = normalizeList(schema.getTargetResolutionRoots());
        List<String> runtimeClasspaths = normalizeList(schema.getRuntimeClasspaths());
        List<String> extraAuxClasspaths = normalizeList(schema.getExtraAuxClasspaths());
        List<String> targetSourceRoots = normalizeList(schema.getSourcepaths());
        List<String> sourceLookupPaths = schema.getSourceLookupPaths() == null
                ? targetSourceRoots : normalizeList(schema.getSourceLookupPaths());
        Map<String, String> sourceOutputs = normalizeMap(schema.getSourceOutputs());

        Integer priorityThreshold = schema.getPriorityThreshold();
        // Resolve confidence before defaulting rank: omitted rank historically means HIGH confidence.
        if (confidenceThreshold == null) {
            confidenceThreshold = priorityThreshold == null ? Priorities.HIGH_PRIORITY : Priorities.LOW_PRIORITY;
        }
        priorityThreshold = priorityThreshold == null ? BugRanker.VISIBLE_RANK_MAX
                : Math.max(BugRanker.VISIBLE_RANK_MIN, Math.min(BugRanker.VISIBLE_RANK_MAX, priorityThreshold));
        List<String> includeFilterPaths = normalizeList(schema.getIncludeFilterPaths());
        List<String> excludeFilterPaths = normalizeList(schema.getExcludeFilterPaths());
        List<String> excludeBaselineBugsPaths = normalizeList(schema.getExcludeBaselineBugsPaths());
        List<AnalysisPlugin> plugins = new ArrayList<>();
        Map<String, Boolean> detectors = schema.getDetectors() == null ? java.util.Collections.emptyMap() : schema.getDetectors();
        if (!validDetectors(detectors)) return ConfigValidationResult.error("CFG_DETECTORS_INVALID", "Invalid core detector overrides");
        if (schema.getPlugins() != null) for (AnalysisPlugin plugin : schema.getPlugins()) {
            if (plugin == null || plugin.getPath() == null || plugin.getPath().trim().isEmpty()
                    || !validDetectors(plugin.getDetectors())) {
                return ConfigValidationResult.error("CFG_PLUGINS_INVALID", "Each plugin requires a nonempty path and boolean detector overrides");
            }
            plugins.add(new AnalysisPlugin(plugin.getPath().trim(), plugin.getDetectors()));
        }

        ConfigError includeFilterError = FilterFileValidator.validateIncludeFilters(includeFilterPaths);
        if (includeFilterError != null) {
            return ConfigValidationResult.error(includeFilterError.getCode(), includeFilterError.getMessage());
        }
        ConfigError excludeFilterError = FilterFileValidator.validateExcludeFilters(excludeFilterPaths);
        if (excludeFilterError != null) {
            return ConfigValidationResult.error(excludeFilterError.getCode(), excludeFilterError.getMessage());
        }
        ConfigError baselineFilterError = FilterFileValidator.validateBaselineFilters(excludeBaselineBugsPaths);
        if (baselineFilterError != null) {
            return ConfigValidationResult.error(baselineFilterError.getCode(), baselineFilterError.getMessage());
        }
        ConfigError extraAuxClasspathError = FilterFileValidator.validateExtraAuxClasspaths(extraAuxClasspaths);
        if (extraAuxClasspathError != null) {
            return ConfigValidationResult.error(extraAuxClasspathError.getCode(), extraAuxClasspathError.getMessage());
        }
        List<String> pluginPaths = new ArrayList<>();
        for (AnalysisPlugin plugin : plugins) {
            pluginPaths.add(plugin.getPath());
        }
        ConfigError pluginJarError = PluginJarValidator.validatePluginJars(pluginPaths);
        if (pluginJarError != null) {
            return ConfigValidationResult.error(pluginJarError.getCode(), pluginJarError.getMessage());
        }

        AnalysisExecutionOptions executionOptions = new AnalysisExecutionOptions(
                effort, priorityThreshold, confidenceThreshold, includeFilterPaths,
                excludeFilterPaths, excludeBaselineBugsPaths, plugins, detectors,
                Boolean.TRUE.equals(schema.getIncludeAnalyzedClassNames()),
                Boolean.TRUE.equals(schema.getIncludeAnalyzedSourcePaths()));

        AnalysisConfig cfg = AnalysisConfig
            .newBuilder()
            .executionOptions(executionOptions)
            .targetResolutionRoots(targetResolutionRoots)
            .runtimeClasspaths(runtimeClasspaths)
            .extraAuxClasspaths(extraAuxClasspaths)
            .targetSourceRoots(targetSourceRoots)
            .sourceLookupPaths(sourceLookupPaths)
            .sourceOutputs(sourceOutputs)
            .build();

        return ConfigValidationResult.ok(cfg);
    }

    private static boolean validDetectors(Map<String, Boolean> detectors) {
        return detectors.entrySet().stream().allMatch(entry -> entry.getKey() != null
                && !entry.getKey().trim().isEmpty() && entry.getValue() != null);
    }

    private static List<String> normalizeList(List<String> in) {
        if (in == null || in.isEmpty()) return java.util.Collections.emptyList();
        Set<String> set = new LinkedHashSet<>();
        for (String v : in) {
            if (v == null) continue;
            String t = v.trim();
            if (!t.isEmpty()) set.add(t);
        }
        return new ArrayList<>(set);
    }

    private static Map<String, String> normalizeMap(Map<String, String> in) {
        Map<String, String> normalized = new LinkedHashMap<>();
        if (in == null) return normalized;
        for (Map.Entry<String, String> entry : in.entrySet()) {
            if (entry.getKey() == null || entry.getValue() == null) continue;
            String source = entry.getKey().trim();
            String output = entry.getValue().trim();
            if (!source.isEmpty() && !output.isEmpty()) normalized.put(source, output);
        }
        return normalized;
    }
}
