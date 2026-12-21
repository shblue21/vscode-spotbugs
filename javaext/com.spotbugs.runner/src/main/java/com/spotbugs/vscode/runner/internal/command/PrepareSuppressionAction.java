package com.spotbugs.vscode.runner.internal.command;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CancellationException;

import org.eclipse.core.runtime.OperationCanceledException;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.spotbugs.vscode.runner.api.CommandResponse;
import com.spotbugs.vscode.runner.internal.SuppressionEditPlanner;

public final class PrepareSuppressionAction extends AbstractCommandAction {
    @Override
    public String id() {
        return "java.spotbugs.prepareSuppression";
    }

    @Override
    protected String cancellationErrorCode() {
        return "ANALYSIS_CANCELLED";
    }

    @Override
    protected CommandResponse run(ActionContext context) throws Exception {
        Path path = Path.of(context.requireStringArg(0, "sourcePath"));
        String source = context.requireStringArg(1, "source");
        String json = context.requireStringArg(2, "finding");
        String reason = context.hasArg(3) ? context.requireStringArg(3, "justification") : null;
        if (!path.isAbsolute() || !Files.isRegularFile(path) || !path.toString().endsWith(".java")) {
            throw new CommandActionException("INVALID_ARGUMENT", "Expected an absolute Java source file path.");
        }

        JsonObject finding;
        try {
            finding = JsonParser.parseString(json).getAsJsonObject();
        } catch (RuntimeException e) {
            throw new CommandActionException("INVALID_ARGUMENT", "Expected a finding object.");
        }
        String declaringClassName = requireString(finding, "methodClassName");
        if (!declaringClassName.equals(requireString(finding, "className"))) {
            return CommandResponse.success(List.of(), null);
        }

        var planner = new SuppressionEditPlanner(
                declaringClassName,
                requireString(finding, "methodName"),
                requireString(finding, "methodSignature"),
                requireString(finding, "type")
        );
        try {
            var plan = planner.prepare(path, source, reason, context.monitor());
            return CommandResponse.success(plan == null ? List.of() : List.of(plan), null);
        } catch (OperationCanceledException | CancellationException e) {
            throw new CommandActionException(cancellationErrorCode(), "Command cancelled");
        }
    }

    private static String requireString(JsonObject finding, String name) throws CommandActionException {
        JsonElement value = finding.get(name);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()
                || value.getAsString().isBlank()) {
            throw new CommandActionException("INVALID_ARGUMENT", "Expected finding." + name);
        }
        return value.getAsString();
    }
}
