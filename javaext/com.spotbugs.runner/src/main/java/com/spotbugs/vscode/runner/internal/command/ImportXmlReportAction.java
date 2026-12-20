package com.spotbugs.vscode.runner.internal.command;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import javax.xml.stream.XMLStreamException;

import com.spotbugs.vscode.runner.api.CommandResponse;
import com.spotbugs.vscode.runner.api.CommandWarning;

public final class ImportXmlReportAction extends AbstractCommandAction {
    @Override
    public String id() {
        return "java.spotbugs.importXmlReport";
    }

    @Override
    protected String cancellationErrorCode() {
        return "ANALYSIS_CANCELLED";
    }

    @Override
    protected CommandResponse run(ActionContext context) throws CommandActionException {
        Path path = Path.of(context.requireStringArg(0, "reportPath"));
        if (!path.isAbsolute() || !Files.isRegularFile(path)) {
            throw new CommandActionException("INVALID_ARGUMENT", "Expected an absolute path to a report file.");
        }

        SpotBugsXmlReader.Report report;
        try (var input = Files.newInputStream(path)) {
            report = SpotBugsXmlReader.read(input, context);
        } catch (XMLStreamException e) {
            throw new CommandActionException("INVALID_XML_REPORT", "Expected a valid SpotBugs XML report.");
        } catch (IOException e) {
            throw new CommandActionException("REPORT_READ_FAILED", "Could not read the SpotBugs XML report.");
        }

        List<CommandWarning> warnings = report.incomplete
                ? List.of(new CommandWarning(
                        "ANALYSIS_INCOMPLETE",
                        "SpotBugs analysis may be incomplete because classes were missing "
                                + "or recoverable errors occurred."
                ))
                : List.of();
        return CommandResponse.success(
                report.bugs,
                null,
                report.summary,
                warnings,
                null,
                null,
                report.missingClasses
        );
    }
}
