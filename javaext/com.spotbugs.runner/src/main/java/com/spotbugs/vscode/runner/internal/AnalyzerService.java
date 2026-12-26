package com.spotbugs.vscode.runner.internal;

import java.nio.file.Path;
import java.util.List;
import java.util.Objects;

import com.spotbugs.vscode.runner.api.BugInfo;
import com.spotbugs.vscode.runner.internal.config.AnalysisConfig;

import org.eclipse.core.runtime.IProgressMonitor;

/** Coordinates input preparation, execution, and source location enrichment. */
public class AnalyzerService {

    private final AnalysisConfig config;
    private final InputMaterializer materializer;
    private int lastTargetCount = 0;
    private int lastTargetResolutionRootCount = 0;
    private int lastAuxClasspathCount = 0;

    public AnalyzerService(AnalysisConfig config) {
        this(config, new InputMaterializer());
    }

    AnalyzerService(AnalysisConfig config, InputMaterializer materializer) {
        this.config = Objects.requireNonNull(config, "config");
        this.materializer = Objects.requireNonNull(materializer, "materializer");
    }

    public AnalysisPreparationStats getPreparationStats() {
        return new AnalysisPreparationStats(lastTargetCount, lastTargetResolutionRootCount, lastAuxClasspathCount);
    }

    public SpotBugsAnalysisResult analyzeToBugsWithWarnings(
            IProgressMonitor monitor,
            boolean includeBaselineXml,
            AnalysisInput[] inputs
    ) throws java.io.IOException, InterruptedException {
        AnalysisInput[] selectedInputs = inputs.clone();
        PreparedAnalysisInput prepared = prepareAnalysis(monitor, selectedInputs);
        if (prepared == null) {
            return SpotBugsAnalysisResult.empty();
        }
        checkCanceled(monitor);
        String selectedPath = selectedInputs.length == 1 && selectedInputs[0].kind == AnalysisInput.Kind.SOURCE
                ? selectedInputs[0].path : null;
        SpotBugsAnalysisResult result = new SpotBugsExecutor().execute(
                prepared, config.getExecutionOptions(), monitor, includeBaselineXml, selectedPath);
        checkCanceled(monitor);
        List<BugInfo> bugs = result.getBugs();
        applyFullPaths(bugs, monitor, selectedInputs, prepared);
        return result;
    }

    PreparedAnalysisInput prepareAnalysis(IProgressMonitor monitor, AnalysisInput[] inputs) throws java.io.IOException {
        checkCanceled(monitor);
        this.lastTargetCount = 0;
        this.lastTargetResolutionRootCount = 0;
        this.lastAuxClasspathCount = 0;
        if (inputs.length == 0) {
            return null;
        }

        ClasspathConfigurer cpCfg = new ClasspathConfigurer();
        List<java.io.File> targetResolutionRootDirs = cpCfg.directoriesFrom(config.getTargetResolutionRoots());
        this.lastTargetResolutionRootCount = targetResolutionRootDirs.size();
        ResolvedTargets targets = materializer.resolveTargets(
                inputs, targetResolutionRootDirs, config.getTargetSourceRoots(),
                config.getSourceOutputs(), monitor);
        this.lastTargetCount = targets.paths.size();
        if (targets.paths.isEmpty()) {
            return null;
        }
        checkCanceled(monitor);
        List<String> auxClasspaths = cpCfg.buildEffectiveAuxClasspath(
                config.getRuntimeClasspaths(), config.getExtraAuxClasspaths());
        this.lastAuxClasspathCount = auxClasspaths.size();
        return new PreparedAnalysisInput(targets, config.getSourceLookupPaths(), auxClasspaths);
    }

    private void applyFullPaths(List<BugInfo> bugs, IProgressMonitor monitor, AnalysisInput[] inputs,
            PreparedAnalysisInput prepared) {
        if (bugs == null || bugs.isEmpty()) {
            return;
        }
        List<String> sourceLookupPaths = prepared.getSourceLookupPaths();
        SourcePathResolver resolver = new SourcePathResolver();
        for (BugInfo bug : bugs) {
            checkCanceled(monitor);
            if (bug == null) {
                continue;
            }
            if (bug.getFullPath() != null && !bug.getFullPath().isEmpty()) {
                continue;
            }
            Path verifiedSource = prepared.verifiedSource(bug.getLocationClassName());
            for (AnalysisInput input : inputs) {
                String fullPath = resolver.resolve(
                        bug.getRealSourcePath(), sourceLookupPaths, input.path, verifiedSource, monitor);
                if (fullPath != null && !fullPath.isEmpty()) {
                    bug.setFullPath(fullPath);
                    break;
                }
            }
        }
    }

    private static void checkCanceled(IProgressMonitor monitor) {
        if (monitor != null && monitor.isCanceled()) {
            throw new java.util.concurrent.CancellationException("Command cancelled");
        }
    }

}
