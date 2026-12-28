package com.spotbugs.vscode.runner.internal;

import java.io.PrintWriter;
import java.io.StringWriter;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CancellationException;

import edu.umd.cs.findbugs.BugInstance;
import edu.umd.cs.findbugs.Project;
import edu.umd.cs.findbugs.classfile.Global;
import edu.umd.cs.findbugs.classfile.IClassPath;
import edu.umd.cs.findbugs.classfile.ResourceNotFoundException;
import edu.umd.cs.findbugs.sarif.SarifBugReporter;

final class DeferredSarifBugReporter extends SarifBugReporter {

    private final boolean captureLayout;
    private final boolean captureReportedOrigins;
    private Map<String, String> classFilesByResource = Map.of();

    DeferredSarifBugReporter(Project project, boolean captureLayout, boolean captureReportedOrigins) {
        super(project);
        this.captureLayout = captureLayout;
        this.captureReportedOrigins = captureReportedOrigins;
    }

    Map<String, String> getClassFilesByResource() {
        return classFilesByResource;
    }

    @Override
    public void finish() {
        // FindBugs2 clears the classpath before execute() returns. Keep only detached strings.
        if ((!captureLayout && !captureReportedOrigins) || Thread.currentThread().isInterrupted()) return;
        try {
            var cache = Global.getAnalysisCache();
            var bugs = getBugCollection();
            if (cache == null || bugs.getCollection().isEmpty()) return;
            if (!captureLayout) {
                classFilesByResource = reportedClassFiles(cache.getClassPath(), bugs);
                return;
            }

            // Layout verification also needs classes that produced no findings.
            var entries = cache.getClassPath().getApplicationCodebaseEntries();
            Map<String, String> files = new HashMap<>();
            for (var pkg : bugs.getProjectStats().getPackageStats()) {
                if (Thread.currentThread().isInterrupted()) return;
                for (var cls : pkg.getClassStats()) {
                    if (cls.size() <= 0) continue;
                    String resource = cls.getName().replace('.', '/') + ".class";
                    var entry = entries.get(resource);
                    if (entry == null) return;
                    String classFile = entry.getCodeBase().getPathName();
                    if (classFile == null) return;
                    files.put(resource, classFile);
                }
            }
            if (files.size() == entries.size()) {
                classFilesByResource = Collections.unmodifiableMap(files);
            }
        } catch (CancellationException cancelled) {
            throw cancelled;
        } catch (RuntimeException | LinkageError ignored) {
            // Optional origin metadata must not prevent analysis or deferred SARIF serialization.
        }
    }

    static Map<String, String> reportedClassFiles(IClassPath classPath, Iterable<BugInstance> bugs) {
        Map<String, String> files = new HashMap<>();
        for (var bug : bugs) {
            if (Thread.currentThread().isInterrupted()) return Map.of();
            var line = bug.getPrimarySourceLineAnnotation();
            if (line == null || line.getClassName() == null) continue;
            String resource = line.getClassName().replace('.', '/') + ".class";
            if (files.containsKey(resource)) continue;
            try {
                var base = classPath.lookupResource(resource).getCodeBase();
                // lookupResource also searches the auxiliary classpath.
                if (!base.isApplicationCodeBase()) continue;
                String origin = base.getPathName();
                if (origin != null) files.put(resource, origin);
            } catch (ResourceNotFoundException ignored) {
                // Other reported classes may still have a known origin.
            }
        }
        return Collections.unmodifiableMap(files);
    }

    String writeSarif() {
        StringWriter writer = new StringWriter();
        setWriter(new PrintWriter(writer));
        try {
            super.finish();
            return writer.toString();
        } finally {
            // SarifBugReporter skips this when serialization throws.
            getBugCollection().bugsPopulated();
        }
    }
}
