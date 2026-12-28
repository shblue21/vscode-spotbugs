package com.spotbugs.vscode.runner.internal;

import java.io.IOException;
import java.io.StringWriter;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.function.Supplier;

import com.spotbugs.vscode.runner.internal.config.AnalysisExecutionOptions;
import com.spotbugs.vscode.runner.internal.config.PreferencesApplier;

import com.spotbugs.vscode.runner.api.AnalysisReportSummary;
import com.spotbugs.vscode.runner.api.BugInfo;
import com.spotbugs.vscode.runner.api.CommandWarning;

import org.eclipse.core.runtime.IProgressMonitor;

import edu.umd.cs.findbugs.BugInstance;
import edu.umd.cs.findbugs.DetectorFactoryCollection;
import edu.umd.cs.findbugs.FindBugs2;
import edu.umd.cs.findbugs.NoOpFindBugsProgress;
import edu.umd.cs.findbugs.PackageStats;
import edu.umd.cs.findbugs.Project;
import edu.umd.cs.findbugs.ProjectStats;
import edu.umd.cs.findbugs.SortedBugCollection;
import edu.umd.cs.findbugs.SourceLineAnnotation;
import edu.umd.cs.findbugs.config.UserPreferences;

public class SpotBugsExecutor {

    private final Supplier<FindBugs2> engineFactory;
    private final PluginLifecycle pluginLifecycle;

    public SpotBugsExecutor() {
        this(FindBugs2::new, PluginLifecycle.DEFAULT);
    }

    // A fresh engine is required for each call; the executor owns and closes it.
    SpotBugsExecutor(Supplier<FindBugs2> engineFactory, PluginLifecycle pluginLifecycle) {
        this.engineFactory = Objects.requireNonNull(engineFactory);
        this.pluginLifecycle = Objects.requireNonNull(pluginLifecycle);
    }

    public SpotBugsAnalysisResult execute(PreparedAnalysisInput input, AnalysisExecutionOptions options,
            IProgressMonitor monitor, boolean includeBaselineXml) throws IOException, InterruptedException {
        return execute(input, options, monitor, includeBaselineXml, null);
    }

    SpotBugsAnalysisResult execute(PreparedAnalysisInput input, AnalysisExecutionOptions options,
            IProgressMonitor monitor, boolean includeBaselineXml, String selectedPath)
            throws IOException, InterruptedException {
        SpotBugsAnalysisResult result;
        List<CommandWarning> warnings;
        Map<String, String> classFilesByResource;
        boolean captureLayout = selectedPath != null && options.isIncludeAnalyzedSourcePaths();
        synchronized (SpotBugsRuntime.LOCK) {
            checkCanceled(monitor);
            SpotBugsRuntime.LoadedPlugins loadedPlugins = null;
            try (FindBugs2 findBugs = engineFactory.get()) {
                // FindBugs2.close owns the attached Project, including exceptional exits.
                Project project = new Project();
                findBugs.setProject(project);
                boolean captureReportedOrigins = false;
                for (String target : input.getTargets()) {
                    project.addFile(target);
                    if (!captureLayout && !captureReportedOrigins && isJar(target)) {
                        captureReportedOrigins = true;
                    }
                }
                project.addSourceDirs(input.getSourceLookupPaths());
                for (String path : input.getAuxClasspaths()) project.addAuxClasspathEntry(path);
                DeferredSarifBugReporter reporter = new DeferredSarifBugReporter(
                        project, captureLayout, captureReportedOrigins);
                reporter.setPriorityThreshold(options.getConfidenceThreshold());
                reporter.setRankThreshold(options.getRankThreshold());
                findBugs.setBugReporter(reporter);
                UserPreferences preferences = UserPreferences.createDefaultUserPreferences();
                new PreferencesApplier().apply(preferences, findBugs, options);
                loadedPlugins = SpotBugsRuntime.LoadedPlugins.load(options.getPluginPaths(), project, pluginLifecycle);
                DetectorSelection.apply(preferences, options, loadedPlugins.byPath);
                // Bind filters after plugins are available and the reporter is attached.
                findBugs.setUserPreferences(preferences);
                result = runAndCollect(findBugs, reporter, options, monitor,
                        includeBaselineXml, input.hasMissingSourceOutputs());
                classFilesByResource = reporter.getClassFilesByResource();
            } catch (IOException | InterruptedException | RuntimeException | Error failure) {
                if (loadedPlugins != null) loadedPlugins.closeAfterFailure(failure);
                throw failure;
            }
            // Reports are detached before the engine closes; plugin classes remain loaded until then.
            warnings = loadedPlugins.closeAfterSuccess();
            warnings.addAll(result.getWarnings());
        }

        // Resolve filesystem aliases only after the engine and plugins release the runtime lock.
        AnalysisReportSummary summary = result.getReportSummary();
        if (captureLayout && !classFilesByResource.isEmpty()) {
            VerifiedClassOutput output = verifiedClassOutput(
                    selectedPath, input.getTargets(), classFilesByResource, monitor);
            if (output != null) {
                summary = output.hasArchiveTargets
                        ? summarizeMixedOutput(result, output.depth, classFilesByResource, monitor)
                        : summary.withAnalyzedOutputDepth(output.depth);
            }
            checkCanceled(monitor);
        }
        return new SpotBugsAnalysisResult(result.getBugs(), warnings, summary,
                result.getNativeSarif(), result.getBaselineXml(), result.getMissingClasses());
    }

    private static VerifiedClassOutput verifiedClassOutput(String selectedPath, List<String> targets,
            Map<String, String> classFilesByResource, IProgressMonitor monitor) {
        try {
            Path physicalRoot = null;
            boolean hasClassesFromArchives = false;
            Set<Path> unmatchedResources = new HashSet<>();
            for (var entry : classFilesByResource.entrySet()) {
                checkCanceled(monitor);
                if (isArchive(entry.getValue())) {
                    hasClassesFromArchives = true;
                    continue;
                }
                Path resourcePath = Path.of(entry.getKey());
                Path classFile = Path.of(entry.getValue());
                int rootNameCount = classFile.getNameCount() - resourcePath.getNameCount();
                if (!classFile.isAbsolute() || resourcePath.isAbsolute()
                        || rootNameCount <= 0 || !classFile.endsWith(resourcePath)) {
                    return null;
                }
                Path outputRoot = classFile.getRoot().resolve(classFile.subpath(0, rootNameCount));
                if (physicalRoot != null && !physicalRoot.equals(outputRoot)) return null;
                physicalRoot = outputRoot;
                unmatchedResources.add(resourcePath);
            }

            if (physicalRoot == null) return null;
            checkCanceled(monitor);
            Path selection = Path.of(selectedPath).toAbsolutePath().normalize();
            Path realSelection = selection.toRealPath();
            if (!realSelection.startsWith(physicalRoot)) return null;
            int depth = realSelection.getNameCount() - physicalRoot.getNameCount();
            if (depth >= selection.getNameCount()) return null;

            // A link may replace the entire output, but must preserve the package path below it.
            Path logicalRoot = selection;
            for (int i = 0; i < depth; i++) logicalRoot = logicalRoot.getParent();
            if (depth > 0) {
                if (!logicalRoot.relativize(selection).equals(physicalRoot.relativize(realSelection))) {
                    return null;
                }
                checkCanceled(monitor);
                if (!logicalRoot.equals(physicalRoot) && !logicalRoot.toRealPath().equals(physicalRoot)) {
                    return null;
                }
            }

            // Even an empty archive makes the selection a mixed output.
            boolean hasArchiveTargets = false;
            Path moduleDescriptor = logicalRoot.resolve("module-info.class");
            for (String target : targets) {
                checkCanceled(monitor);
                Path targetPath = Path.of(target).normalize();
                if (!targetPath.startsWith(selection) || targetPath.equals(selection)) return null;
                if (isArchive(target)) {
                    hasArchiveTargets = true;
                    continue;
                }
                // SpotBugs skips the root module descriptor. Every other loose class must match once.
                if (targetPath.equals(moduleDescriptor)) continue;
                if (!unmatchedResources.remove(logicalRoot.relativize(targetPath))) return null;
            }
            if (!unmatchedResources.isEmpty()) return null;
            // An archive origin without a corresponding archive input leaves the layout unverified.
            if (hasClassesFromArchives && !hasArchiveTargets) return null;
            return new VerifiedClassOutput(depth, hasArchiveTargets);
        } catch (IOException | IllegalArgumentException | SecurityException ignored) {
            return null;
        }
    }

    private static AnalysisReportSummary summarizeMixedOutput(SpotBugsAnalysisResult result, int depth,
            Map<String, String> classFilesByResource, IProgressMonitor monitor) {
        AnalysisReportSummary summary = result.getReportSummary();
        Set<String> looseSourcePaths = new LinkedHashSet<>();
        boolean hasArchiveFindings = false;
        for (BugInfo bug : result.getBugs()) {
            checkCanceled(monitor);
            String origin = locationCodebasePath(bug, classFilesByResource);
            if (origin == null) return summary;
            if (isArchive(origin)) {
                hasArchiveFindings = true;
                continue;
            }

            String sourcePath = bug.getRealSourcePath();
            if (sourcePath.isEmpty()) continue;
            if (SourceLineAnnotation.UNKNOWN_SOURCE_FILE.equals(bug.getSourceFile())) continue;
            looseSourcePaths.add(sourcePath);
        }
        if (!hasArchiveFindings) return summary.withLooseClassOutputDepth(depth);
        if (looseSourcePaths.isEmpty()) return summary;

        return summary.withMixedOutput(depth, looseSourcePaths);
    }

    private static String locationCodebasePath(BugInfo bug, Map<String, String> classFilesByResource) {
        if (classFilesByResource.isEmpty()) return null;
        String className = bug.getLocationClassName();
        return className == null ? null : classFilesByResource.get(className.replace('.', '/') + ".class");
    }

    private static boolean isJar(String path) {
        return path.toLowerCase(Locale.ROOT).endsWith(".jar");
    }

    private static boolean isArchive(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        return lower.endsWith(".jar") || lower.endsWith(".zip");
    }

    private static final class VerifiedClassOutput {
        private final int depth;
        private final boolean hasArchiveTargets;

        private VerifiedClassOutput(int depth, boolean hasArchiveTargets) {
            this.depth = depth;
            this.hasArchiveTargets = hasArchiveTargets;
        }
    }

    private SpotBugsAnalysisResult runAndCollect(FindBugs2 findBugs, DeferredSarifBugReporter defaultBugReporter,
            AnalysisExecutionOptions options, IProgressMonitor monitor,
            boolean includeBaselineXml, boolean missingSourceOutputs)
            throws IOException, InterruptedException {
        String nativeSarif = null;
        String baselineXml = null;
        CommandWarning sarifWarning = null;
        CommandWarning baselineWarning = null;
        List<String> missingClasses = new ArrayList<>();
        execute(findBugs, monitor);
        try {
            nativeSarif = defaultBugReporter.writeSarif();
        } catch (RuntimeException | LinkageError e) {
            sarifWarning = new CommandWarning(
                    "SARIF_REPORT_UNAVAILABLE",
                    "Failed to generate the native SpotBugs SARIF report: " + failureMessage(e)
            );
        }
        var collection = (SortedBugCollection) defaultBugReporter.getBugCollection();
        Collection<BugInstance> instances = collection.getCollection();
        List<BugInfo> bugs = collectBugs(instances, defaultBugReporter.getClassFilesByResource(), monitor);
        boolean includeSourcePaths = options.isIncludeAnalyzedSourcePaths() && !bugs.isEmpty();
        AnalysisReportSummary reportSummary = collectReportSummary(collection.getProjectStats(),
                options.isIncludeAnalyzedClassNames(), includeSourcePaths, monitor);
        collection.missingClassIterator().forEachRemaining(missingClasses::add);
        boolean analysisIncomplete = missingSourceOutputs
                || !defaultBugReporter.getQueuedErrors().isEmpty()
                || !missingClasses.isEmpty();
        if (includeBaselineXml && !analysisIncomplete) {
            try {
                checkCanceled(monitor);
                baselineXml = writeBaselineXml(instances);
                checkCanceled(monitor);
            } catch (CancellationException cancellation) {
                throw cancellation;
            } catch (IOException | RuntimeException | LinkageError e) {
                baselineWarning = new CommandWarning(
                        "BASELINE_REPORT_UNAVAILABLE",
                        "Failed to generate the native SpotBugs baseline report: " + failureMessage(e)
                );
            }
        }
        List<CommandWarning> warnings = new ArrayList<>();
        if (sarifWarning != null) {
            warnings.add(sarifWarning);
        }
        if (baselineWarning != null) {
            warnings.add(baselineWarning);
        }
        if (analysisIncomplete) {
            String message = missingSourceOutputs
                    ? "Some compiled classes are missing. Rebuild the Java project and run SpotBugs again."
                    : "SpotBugs analysis may be incomplete because classes were missing or recoverable errors occurred.";
            warnings.add(new CommandWarning("ANALYSIS_INCOMPLETE", message));
        }
        return new SpotBugsAnalysisResult(bugs, warnings, reportSummary, nativeSarif, baselineXml,
                missingClasses);
    }

    private static String writeBaselineXml(Collection<BugInstance> source) throws IOException {
        try (Project baselineProject = new Project()) {
            SortedBugCollection baseline = new SortedBugCollection(baselineProject);
            baseline.addAll(source, false);
            baseline.setWithMessages(false);
            baseline.setMinimalXML(true);
            StringWriter writer = new StringWriter();
            baseline.writeXML(writer);
            return writer.toString();
        }
    }

    private void execute(FindBugs2 findBugs, IProgressMonitor monitor)
            throws IOException, InterruptedException {
        DetectorFactoryCollection dfc = DetectorFactoryCollection.instance();
        findBugs.setDetectorFactoryCollection(dfc);
        if (monitor == null) {
            findBugs.execute();
            return;
        }

        findBugs.setProgressCallback(new NoOpFindBugsProgress() {
            private void interruptIfCanceled() {
                if (monitor.isCanceled()) {
                    Thread.currentThread().interrupt();
                }
            }

            @Override
            public void finishArchive() {
                interruptIfCanceled();
            }

            @Override
            public void startAnalysis(int numClasses) {
                interruptIfCanceled();
            }

            @Override
            public void finishClass() {
                interruptIfCanceled();
            }
        });
        try {
            findBugs.execute();
            checkCanceled(monitor);
        } finally {
            findBugs.setProgressCallback(new NoOpFindBugsProgress());
        }
    }

    private static void checkCanceled(IProgressMonitor monitor) {
        if (monitor != null && monitor.isCanceled()) {
            Thread.interrupted();
            throw new CancellationException("Command cancelled");
        }
    }

    private static List<BugInfo> collectBugs(Collection<BugInstance> instances,
            Map<String, String> classFilesByResource, IProgressMonitor monitor) {
        List<BugInfo> bugList = new ArrayList<>(instances.size());
        for (BugInstance bug : instances) {
            checkCanceled(monitor);
            BugInfo info = new BugInfo(bug);
            String origin = locationCodebasePath(info, classFilesByResource);
            if (origin != null && isJar(origin)) info.markJarMethodLocation();
            bugList.add(info);
        }
        return bugList;
    }

    private static AnalysisReportSummary collectReportSummary(ProjectStats stats, boolean includeClassNames,
            boolean includeSourcePaths, IProgressMonitor monitor) {
        int packageCount = stats.getPackageStats().size();
        if (!includeClassNames && !includeSourcePaths) {
            return new AnalysisReportSummary(stats.getCodeSize(), stats.getNumClasses(), packageCount);
        }

        List<String> classNames = includeClassNames ? new ArrayList<>(stats.getNumClasses()) : null;
        Set<String> sourcePaths = includeSourcePaths ? new LinkedHashSet<>() : null;
        Set<String> unknownPackages = includeSourcePaths ? new LinkedHashSet<>() : null;
        for (PackageStats pkg : stats.getPackageStats()) {
            checkCanceled(monitor);
            String packageName = pkg.getPackageName();
            String directory = includeSourcePaths ? sourceDirectory(packageName) : null;
            for (PackageStats.ClassStats cls : pkg.getClassStats()) {
                // A reported source location alone can create a zero-size entry for an unvisited class.
                if (cls.size() <= 0) continue;
                if (includeClassNames) classNames.add(cls.getName());
                if (directory == null) continue;

                String file = SourcePathPolicy.sourceFileName(cls.getSourceFile());
                if (file == null || SourceLineAnnotation.UNKNOWN_SOURCE_FILE.equals(file)) {
                    unknownPackages.add(packageName);
                } else {
                    sourcePaths.add(directory.isEmpty() ? file : directory + "/" + file);
                }
            }
        }
        return new AnalysisReportSummary(stats.getCodeSize(), stats.getNumClasses(), packageCount,
                classNames, sourcePaths, unknownPackages);
    }

    private static String sourceDirectory(String packageName) {
        // The default package has no directory. A null path means the package is invalid.
        return packageName.isEmpty() ? "" : SourcePathPolicy.relativeSourcePath(packageName.replace('.', '/'));
    }

    private static String failureMessage(Throwable failure) {
        String message = failure.getMessage();
        return message != null && !message.trim().isEmpty()
                ? message.trim()
                : failure.getClass().getSimpleName();
    }

}
