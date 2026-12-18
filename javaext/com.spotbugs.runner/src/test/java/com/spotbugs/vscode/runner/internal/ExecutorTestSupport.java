package com.spotbugs.vscode.runner.internal;

import java.util.List;
import java.util.Map;
import com.google.gson.JsonObject;
import com.google.gson.JsonArray;
import com.spotbugs.vscode.runner.internal.config.AnalysisExecutionOptions;
import com.spotbugs.vscode.runner.internal.config.ConfigParser;
import com.spotbugs.vscode.runner.internal.config.ConfigValidator;

final class ExecutorTestSupport {
    static PreparedAnalysisInput input(String... targets) {
        ResolvedTargets resolved = new ResolvedTargets(List.of(targets), Map.of());
        return new PreparedAnalysisInput(resolved, List.of(), List.of());
    }

    static AnalysisExecutionOptions options(int rank, List<String> paths) {
        JsonObject json = new JsonObject();
        json.addProperty("priorityThreshold", rank);
        json.addProperty("minimumConfidence", "low");
        JsonArray plugins = new JsonArray();
        for (String path : paths) {
            JsonObject plugin = new JsonObject();
            plugin.addProperty("path", path);
            plugins.add(plugin);
        }
        json.add("plugins", plugins);
        return new ConfigValidator().validate(new ConfigParser().parse(json.toString()).getSchema())
                .getConfig().getExecutionOptions();
    }
}
