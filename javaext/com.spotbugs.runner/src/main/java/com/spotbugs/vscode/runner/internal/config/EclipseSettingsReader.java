package com.spotbugs.vscode.runner.internal.config;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.function.Function;
import java.util.regex.Pattern;

import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.OperationCanceledException;

import com.spotbugs.vscode.runner.api.ConfigError;

import edu.umd.cs.findbugs.BugRanker;
import edu.umd.cs.findbugs.config.ProjectFilterSettings;
import edu.umd.cs.findbugs.config.UserPreferences;

/** Reads explicit project preferences without injecting UserPreferences defaults. */
public final class EclipseSettingsReader {
    private static final Pattern ECLIPSE_PREFIX = Pattern.compile(
            "^/instance/(?:edu\\.umd\\.cs\\.findbugs|com\\.github\\.spotbugs)\\.plugin\\.eclipse/");
    private static final Pattern FILTER_KEY = Pattern.compile("(includefilter|excludefilter|excludebugs)[0-9]+");

    private EclipseSettingsReader() {
    }

    public static final class Result {
        final String sourcePath;
        String effort;
        String minimumConfidence;
        Integer priorityThreshold;
        List<String> includeFilterPaths;
        List<String> excludeFilterPaths;
        List<String> excludeBaselineBugsPaths;
        final List<Map<String, String>> skipped = new ArrayList<>();

        private Result(Path source) {
            sourcePath = source.toString();
        }

        private void skip(String key, String reason) {
            skipped.add(Map.of("key", key, "reason", reason));
        }
    }

    /** Returns null when neither the core preferences nor the legacy file exists. */
    public static Result read(Path root, IProgressMonitor monitor) throws IOException {
        Path settings = root.resolve(".settings");
        Path core = settings.resolve("edu.umd.cs.findbugs.core.prefs");
        Path legacy = root.resolve(".fbprefs");
        Path source = Files.notExists(core) ? legacy : core;
        if (Files.notExists(source)) return null;

        Result result = new Result(source);
        if (source.equals(core) && Files.isRegularFile(legacy)) result.skip(".fbprefs", "superseded");
        Path plugin = settings.resolve("com.github.spotbugs.plugin.eclipse.prefs");
        if (Files.notExists(plugin)) plugin = settings.resolve("edu.umd.cs.findbugs.plugin.eclipse.prefs");
        if (!Files.notExists(plugin)) {
            Properties options = load(plugin);
            String disabled = (String) options.remove("disableProjectProps");
            if ("true".equalsIgnoreCase(disabled)) {
                result.skip("disableProjectProps", "projectSettingsDisabled");
                return result;
            }
            if (disabled != null && !"false".equalsIgnoreCase(disabled)) {
                throw new IllegalArgumentException("Invalid disableProjectProps");
            }
            options.remove("eclipse.preferences.version");
            for (String key : new TreeSet<>(options.stringPropertyNames())) {
                result.skip(plugin.getFileName() + "/" + key, "unsupported");
            }
        }

        Map<String, String> values = readCorePreferences(source);
        String effort = values.remove("effort");
        if (effort != null) {
            switch (effort) {
                case UserPreferences.EFFORT_MIN:
                case UserPreferences.EFFORT_DEFAULT:
                case UserPreferences.EFFORT_MAX:
                    result.effort = effort;
                    break;
                default:
                    result.skip("effort", "invalidValue");
            }
        }
        readThresholds(values, result);
        result.includeFilterPaths = readFilters(root, values, UserPreferences.KEY_INCLUDE_FILTER,
                FilterFileValidator::validateIncludeFilters, result, monitor);
        result.excludeFilterPaths = readFilters(root, values, UserPreferences.KEY_EXCLUDE_FILTER,
                FilterFileValidator::validateExcludeFilters, result, monitor);
        result.excludeBaselineBugsPaths = readFilters(root, values, UserPreferences.KEY_EXCLUDE_BUGS,
                FilterFileValidator::validateBaselineFilters, result, monitor);
        for (String key : values.keySet()) {
            boolean gap = FILTER_KEY.matcher(key).matches();
            result.skip(key, gap ? "indexGap" : "unsupported");
        }
        return result;
    }

    private static Map<String, String> readCorePreferences(Path source) throws IOException {
        Properties preferences = load(source);
        Map<String, String> values = new TreeMap<>();
        for (String name : preferences.stringPropertyNames()) {
            String key = ECLIPSE_PREFIX.matcher(name).replaceFirst("");
            // Keep conflicting keys present so they cannot trigger legacy fallback or a filter index gap.
            values.merge(key, preferences.getProperty(name),
                    (existing, incoming) -> existing.equals(incoming) ? existing : "");
        }
        return values;
    }

    private static Properties load(Path file) throws IOException {
        if (!Files.isRegularFile(file)) throw new IOException("Expected a preferences file");
        Properties values = new Properties();
        try (var stream = Files.newInputStream(file)) {
            values.load(stream);
        }
        return values;
    }

    private static void readThresholds(Map<String, String> values, Result result) {
        String encoded = values.remove("filter_settings");
        String legacy = values.remove("detector_threshold");
        if (encoded == null) {
            if (legacy == null) return;
            switch (legacy) {
                case "1": result.minimumConfidence = "high"; break;
                case "2": result.minimumConfidence = "medium"; break;
                case "3": result.minimumConfidence = "low"; break;
                default: result.skip("detector_threshold", "unsupportedValue");
            }
            return;
        }

        // Eclipse prefers filter_settings even when the legacy threshold is also present.
        String[] fields = encoded.split("\\|", -1);
        switch (fields[0]) {
            case ProjectFilterSettings.HIGH_PRIORITY:
            case ProjectFilterSettings.MEDIUM_PRIORITY:
            case ProjectFilterSettings.LOW_PRIORITY:
                result.minimumConfidence = fields[0].toLowerCase(Locale.ROOT);
                break;
            default:
                result.skip("filter_settings.minimumConfidence", "unsupportedValue");
        }
        if (fields.length > 1 && !fields[1].isEmpty()) {
            result.skip("filter_settings.categories", "unsupported");
        }
        if (fields.length > 2 && !fields[2].isEmpty()) {
            result.skip("filter_settings.displayFalseWarnings", "unsupported");
        }
        if (fields.length > 4) {
            result.skip("filter_settings.extraFields", "unsupported");
        }

        if (fields.length <= 3 || fields[3].isEmpty()) return;
        try {
            int rank = Integer.parseInt(fields[3]);
            if (rank >= BugRanker.VISIBLE_RANK_MIN && rank <= BugRanker.VISIBLE_RANK_MAX) {
                result.priorityThreshold = rank;
                return;
            }
        } catch (NumberFormatException ignored) {
            // Keep other valid fields when the rank is malformed.
        }
        result.skip("filter_settings.rank", "invalidValue");
    }

    private static List<String> readFilters(Path root, Map<String, String> values, String prefix,
            Function<List<String>, ConfigError> validate, Result result, IProgressMonitor monitor) {
        // Eclipse stops at the first gap. For repeated paths the last enabled flag wins.
        Map<String, String> lastKeyByPath = new LinkedHashMap<>();
        boolean hasInvalidEntry = false;
        for (int index = 0; ; index++) {
            String key = prefix + index;
            String value = values.get(key);
            if (value == null) break;
            if (value.isEmpty()) {
                values.remove(key);
                result.skip(key, "invalidValue");
                hasInvalidEntry = true;
                continue;
            }
            int separator = value.indexOf('|');
            String path = separator < 0 ? value : value.substring(0, separator);
            String previous = lastKeyByPath.remove(path);
            if (previous != null) {
                values.remove(previous);
                result.skip(previous, "superseded");
            }
            lastKeyByPath.put(path, key);
        }

        Map<String, String> accepted = new LinkedHashMap<>();
        for (var entry : lastKeyByPath.entrySet()) {
            if (monitor != null && monitor.isCanceled()) throw new OperationCanceledException();
            String path = entry.getKey();
            String key = entry.getValue();
            String value = values.remove(key);
            String enabledFlag = value.equals(path) ? "true" : value.substring(path.length() + 1);
            if ("false".equalsIgnoreCase(enabledFlag)) {
                result.skip(key, "disabled");
                continue;
            }
            if (!"true".equalsIgnoreCase(enabledFlag)) {
                result.skip(key, "invalidValue");
                hasInvalidEntry = true;
                continue;
            }
            if (!path.toLowerCase(Locale.ROOT).endsWith(".xml") || path.contains("${")
                    || (root.getFileSystem().getSeparator().equals("/") && path.matches("^[A-Za-z]:.*"))) {
                result.skip(key, "unsupportedPath");
                hasInvalidEntry = true;
                continue;
            }
            try {
                String file = root.resolve(path).normalize().toString();
                if (accepted.containsKey(file)) {
                    result.skip(key, "duplicate");
                    continue;
                }
                ConfigError error = validate.apply(List.of(file));
                if (error != null) {
                    result.skip(key, error.getCode());
                    hasInvalidEntry = true;
                } else {
                    accepted.put(file, key);
                }
            } catch (InvalidPathException e) {
                result.skip(key, "unsupportedPath");
                hasInvalidEntry = true;
            }
        }

        // Applying only some include filters would broaden the imported selection.
        if (hasInvalidEntry && UserPreferences.KEY_INCLUDE_FILTER.equals(prefix)) {
            for (String key : accepted.values()) result.skip(key, "incompleteIncludeGroup");
            return null;
        }
        return accepted.isEmpty() ? null : new ArrayList<>(accepted.keySet());
    }
}
