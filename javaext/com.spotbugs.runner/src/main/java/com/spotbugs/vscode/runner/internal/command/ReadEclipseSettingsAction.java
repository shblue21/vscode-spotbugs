package com.spotbugs.vscode.runner.internal.command;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.List;

import org.eclipse.core.runtime.OperationCanceledException;

import com.spotbugs.vscode.runner.api.CommandResponse;
import com.spotbugs.vscode.runner.internal.config.EclipseSettingsReader;

public final class ReadEclipseSettingsAction extends AbstractCommandAction {
    @Override
    public String id() {
        return "java.spotbugs.readEclipseSettings";
    }

    @Override
    protected String cancellationErrorCode() {
        return "ANALYSIS_CANCELLED";
    }

    @Override
    protected CommandResponse run(ActionContext context) throws CommandActionException {
        try {
            Path root = Path.of(context.requireStringArg(0, "projectRoot"));
            if (!root.isAbsolute() || !Files.isDirectory(root)) {
                throw new CommandActionException("INVALID_ARGUMENT", "Expected an absolute project directory.");
            }
            var settings = EclipseSettingsReader.read(root, context.monitor());
            if (settings == null) {
                throw new CommandActionException("ECLIPSE_SETTINGS_NOT_FOUND", "No Eclipse project preferences found.");
            }
            return CommandResponse.success(List.of(settings), null);
        } catch (InvalidPathException e) {
            throw new CommandActionException("INVALID_ARGUMENT", "Invalid project path.");
        } catch (IOException e) {
            throw new CommandActionException("ECLIPSE_SETTINGS_READ_FAILED",
                    "Could not read Eclipse project preferences.");
        } catch (IllegalArgumentException e) {
            throw new CommandActionException("INVALID_ECLIPSE_SETTINGS", "Invalid Eclipse project preferences.");
        } catch (OperationCanceledException e) {
            throw new CommandActionException(cancellationErrorCode(), "Command cancelled");
        }
    }
}
