package com.spotbugs.vscode.runner.internal.command;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.spotbugs.vscode.runner.api.ConfigError;
import com.spotbugs.vscode.runner.api.ConfigSchema;
import com.spotbugs.vscode.runner.internal.AnalysisInput;
import com.spotbugs.vscode.runner.internal.config.ConfigParseResult;
import com.spotbugs.vscode.runner.internal.config.ConfigParser;
import com.spotbugs.vscode.runner.internal.config.ConfigValidationResult;
import com.spotbugs.vscode.runner.internal.config.ConfigValidator;

final class RunAnalysisRequestParser {

    private final ConfigParser configParser = new ConfigParser();
    private final ConfigValidator configValidator = new ConfigValidator();

    RunAnalysisRequest parse(AbstractCommandAction.ActionContext context)
            throws AbstractCommandAction.CommandActionException {
        String targetPath = context.requireStringArg(0, "path");
        String configJson = context.optionalStringArg(1);
        if (configJson == null || configJson.trim().isEmpty()) {
            configJson = "{}";
        }

        return parseAndValidateRequest(targetPath, configJson);
    }

    private RunAnalysisRequest parseAndValidateRequest(String targetPath, String configJson)
            throws AbstractCommandAction.CommandActionException {
        ConfigParseResult parseResult = configParser.parse(configJson);
        if (parseResult.hasError()) {
            throw configFailure(parseResult.getError());
        }

        ConfigSchema schema = parseResult.getSchema();
        ConfigValidationResult validationResult = configValidator.validate(schema);
        if (validationResult.hasError()) {
            throw configFailure(validationResult.getError());
        }
        return new RunAnalysisRequest(targetPath, validationResult.getConfig(),
                Boolean.TRUE.equals(schema.getIncludeBaselineXml()), parseInputs(configJson));
    }

    private AnalysisInput[] parseInputs(String json) throws AbstractCommandAction.CommandActionException {
        try {
            JsonElement inputs = JsonParser.parseString(json).getAsJsonObject().get("inputs");
            if (inputs == null || !inputs.isJsonArray() || inputs.getAsJsonArray().size() == 0) {
                throw new IllegalArgumentException();
            }
            List<AnalysisInput> result = new ArrayList<>();
            for (JsonElement element : inputs.getAsJsonArray()) {
                JsonObject input = element.getAsJsonObject();
                if (!input.get("path").isJsonPrimitive() || !input.get("path").getAsJsonPrimitive().isString()
                        || !input.get("kind").isJsonPrimitive() || !input.get("kind").getAsJsonPrimitive().isString()) {
                    throw new IllegalArgumentException();
                }
                String kindName = input.get("kind").getAsString();
                String path = input.get("path").getAsString();
                List<String> nestedRoots = parseNestedSourceRoots(input);
                AnalysisInput.Kind kind;
                if (kindName.equals("source")) {
                    kind = AnalysisInput.Kind.SOURCE;
                } else if (kindName.equals("artifact")) {
                    kind = AnalysisInput.Kind.ARTIFACT;
                } else if (kindName.equals("compilation-unit")) {
                    if (!path.toLowerCase(Locale.ROOT).endsWith(".java") || !nestedRoots.isEmpty()) {
                        throw new AbstractCommandAction.CommandActionException("INVALID_ARGUMENT",
                                "A compilation unit requires a Java file without nested source roots");
                    }
                    kind = AnalysisInput.Kind.COMPILATION_UNIT;
                } else {
                    throw new IllegalArgumentException();
                }
                boolean checkMissingOutputs = parseCheckMissingOutputs(input, kind);
                result.add(new AnalysisInput(kind, path, nestedRoots, checkMissingOutputs));
            }
            return result.toArray(new AnalysisInput[0]);
        } catch (RuntimeException error) {
            throw new AbstractCommandAction.CommandActionException("INVALID_ARGUMENT",
                    "Analysis requires non-empty inputs with a valid kind and path");
        }
    }

    private static boolean parseCheckMissingOutputs(JsonObject input, AnalysisInput.Kind kind)
            throws AbstractCommandAction.CommandActionException {
        JsonElement value = input.get("checkMissingOutputs");
        if (value == null) return false;

        if (kind != AnalysisInput.Kind.SOURCE || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isBoolean()) {
            throw new AbstractCommandAction.CommandActionException("INVALID_ARGUMENT",
                    "checkMissingOutputs requires a boolean on a source input");
        }
        return value.getAsBoolean();
    }

    private static List<String> parseNestedSourceRoots(JsonObject input) {
        if (!input.has("nestedSourceRoots")) return List.of();
        List<String> roots = new ArrayList<>();
        for (JsonElement root : input.getAsJsonArray("nestedSourceRoots")) {
            if (!root.isJsonPrimitive() || !root.getAsJsonPrimitive().isString() || root.getAsString().isBlank()) {
                throw new IllegalArgumentException();
            }
            roots.add(root.getAsString());
        }
        return roots;
    }

    private AbstractCommandAction.CommandActionException configFailure(ConfigError error) {
        String code = error != null ? error.getCode() : "CFG_ERROR";
        String message = error != null ? error.getMessage() : "Configuration error";
        return new AbstractCommandAction.CommandActionException(code, message);
    }
}
