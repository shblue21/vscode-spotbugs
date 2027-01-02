package com.spotbugs.vscode.runner.internal.command;

import java.util.HashSet;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;

import com.spotbugs.vscode.runner.api.CommandResponse;
import com.spotbugs.vscode.runner.api.RunAnalysisSummary;
import com.spotbugs.vscode.runner.internal.AnalysisInput;
import com.spotbugs.vscode.runner.internal.AnalyzerService;
import com.spotbugs.vscode.runner.internal.config.AnalysisConfig;

/**
 * Shared execution and response handling for the source and artifact command boundaries.
 */
public final class RunAnalysisAction extends AbstractCommandAction {

    private static final String ERROR_ANALYSIS_FAILED = "ANALYSIS_FAILED";
    private static final String ERROR_ANALYSIS_NO_SUCH_METHOD = "ANALYSIS_NO_SUCH_METHOD";
    private static final String ERROR_ANALYSIS_CANCELLED = "ANALYSIS_CANCELLED";

    public enum Command {
        SOURCES("java.spotbugs.analyzeSources", AnalysisInput.Kind.SOURCE),
        ARTIFACTS("java.spotbugs.analyzeArtifacts", AnalysisInput.Kind.ARTIFACT);

        private final String id;
        private final AnalysisInput.Kind expectedKind;

        Command(String id, AnalysisInput.Kind expectedKind) {
            this.id = id;
            this.expectedKind = expectedKind;
        }

        private void validate(AnalysisInput[] inputs) throws CommandActionException {
            if (this == SOURCES
                    && inputs.length == 1
                    && inputs[0].kind == AnalysisInput.Kind.COMPILATION_UNIT) {
                return;
            }
            for (AnalysisInput input : inputs) {
                if (input.kind != expectedKind) {
                    throw new CommandActionException("INVALID_ARGUMENT",
                            id + " requires only " + expectedKind.name().toLowerCase(Locale.ROOT) + " inputs");
                }
            }
        }
    }

    private final RunAnalysisRequestParser requestParser;
    private final Command command;
    private final AnalysisPipeline pipeline;
    private final RunAnalysisStatsBuilder statsBuilder = new RunAnalysisStatsBuilder();

    public RunAnalysisAction(Command command) {
        this(command, AnalyzerService::new);
    }

    RunAnalysisAction(Command command, AnalyzerServiceFactory analyzerFactory) {
        this.command = Objects.requireNonNull(command, "command");
        this.requestParser = new RunAnalysisRequestParser();
        this.pipeline = new AnalysisPipeline(analyzerFactory);
    }

    @Override
    public String id() {
        return command.id;
    }

    @Override
    protected String cancellationErrorCode() {
        return ERROR_ANALYSIS_CANCELLED;
    }

    @Override
    protected boolean shouldCheckCanceledAfterRun() {
        return false;
    }

    @Override
    protected CommandResponse run(ActionContext context) throws Exception {
        RunAnalysisRequest request = requestParser.parse(context);
        command.validate(request.getInputs());
        String targetPath = request.getTargetPath();
        AnalysisConfig config = request.getConfig();

        AnalysisPipelineResult pipelineResult = pipeline.run(context.monitor(), request);
        RunAnalysisSummary stats = statsBuilder.build(
                targetPath,
                pipelineResult.getStartMillis(),
                config,
                pipelineResult.getPreparationStats(),
                pipelineResult.getFindingCount()
        );

        if (pipelineResult.getStatus() == AnalysisPipelineResult.Status.CANCELLED) {
            return CommandResponse.error(
                    ERROR_ANALYSIS_CANCELLED,
                    "Command cancelled",
                    stats
            );
        }

        if (pipelineResult.getStatus() == AnalysisPipelineResult.Status.FAILED) {
            Throwable root = rootCause(pipelineResult.getFailure());
            String code = root instanceof NoSuchMethodError
                    ? ERROR_ANALYSIS_NO_SUCH_METHOD
                    : ERROR_ANALYSIS_FAILED;
            return CommandResponse.error(code, errorMessage(root), stats);
        }

        return CommandResponse.success(
                pipelineResult.getResults(),
                stats,
                pipelineResult.getReportSummary(),
                pipelineResult.getWarnings(),
                pipelineResult.getNativeSarif(),
                pipelineResult.getBaselineXml(),
                pipelineResult.getMissingClasses()
        );
    }

    private static Throwable rootCause(Throwable throwable) {
        Throwable root = throwable;
        Set<Throwable> seen = new HashSet<>();
        while (root != null && root.getCause() != null && !seen.contains(root.getCause())) {
            seen.add(root);
            root = root.getCause();
        }
        return root;
    }

    private static String errorMessage(Throwable root) {
        if (root == null) {
            return "Unknown error";
        }
        String message = root.getMessage();
        if (message != null && !message.trim().isEmpty()) {
            return message.trim();
        }
        String simpleName = root.getClass().getSimpleName();
        return simpleName != null && !simpleName.trim().isEmpty()
                ? simpleName
                : root.getClass().getName();
    }
}
