package com.spotbugs.vscode.runner.internal;

import static com.spotbugs.vscode.runner.internal.ExecutorTestSupport.input;
import static com.spotbugs.vscode.runner.internal.ExecutorTestSupport.options;

import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.IOException;
import java.nio.file.Path;
import java.util.Collections;
import java.util.concurrent.CancellationException;
import java.util.concurrent.atomic.AtomicBoolean;

import org.eclipse.core.runtime.NullProgressMonitor;
import org.junit.Test;

import com.spotbugs.vscode.runner.internal.config.ConfigParser;
import com.spotbugs.vscode.runner.internal.config.ConfigValidator;
import com.spotbugs.vscode.runner.internal.fixtures.NegativeShiftFixture;

import edu.umd.cs.findbugs.FindBugs2;
import edu.umd.cs.findbugs.FindBugsProgress;

public class SpotBugsExecutorCancellationTest {

    @Test
    public void outputDepthValidationCanBeCanceledAfterReleasingTheRuntimeLock() throws Exception {
        var schema = new ConfigParser().parse("{\"priorityThreshold\":20,\"includeAnalyzedSourcePaths\":true}")
                .getSchema();
        var options = new ConfigValidator().validate(schema).getConfig().getExecutionOptions();
        Path fixture = Path.of(NegativeShiftFixture.class.getResource("NegativeShiftFixture.class").toURI());
        Thread caller = Thread.currentThread();
        NullProgressMonitor monitor = new NullProgressMonitor() {
            private int unlockedChecks;

            @Override
            public boolean isCanceled() {
                if (Thread.currentThread() != caller || Thread.holdsLock(SpotBugsRuntime.LOCK)) return false;
                // Cancel on the third unlocked check to rule out a single check after validation.
                return ++unlockedChecks > 2;
            }
        };
        assertThrows(CancellationException.class, () -> new SpotBugsExecutor().execute(
                input(fixture.toString()), options, monitor, true, fixture.getParent().toString()));
    }

    @Test
    public void progressCancellationInterruptsTheCurrentSpotBugsExecution() throws Exception {
        NullProgressMonitor monitor = new NullProgressMonitor();
        AtomicBoolean interrupted = new AtomicBoolean(false);
        StubFindBugs findBugs = new StubFindBugs(progress -> {
            if (progress == null) {
                throw new AssertionError("Cancellation progress callback was not installed");
            }
            monitor.setCanceled(true);
            progress.finishClass();
            interrupted.set(Thread.interrupted());
            if (interrupted.get()) {
                throw new InterruptedException("cancelled");
            }
        });
        SpotBugsExecutor executor = new SpotBugsExecutor(() -> findBugs, PluginLifecycle.DEFAULT);

        try {
            executor.execute(input(), options(9, Collections.emptyList()), monitor, false);
            fail("Expected current SpotBugs execution to be interrupted");
        } catch (InterruptedException expected) {
            assertTrue(interrupted.get());
            assertTrue(findBugs.closed);
        }
    }

    private static final class StubFindBugs extends FindBugs2 {

        private final Execution execution;
        private FindBugsProgress progress;
        private boolean closed;

        private StubFindBugs(Execution execution) {
            this.execution = execution;
        }

        @Override
        public void setProgressCallback(FindBugsProgress progress) {
            this.progress = progress;
        }

        @Override
        public void close() {
            closed = true;
            super.close();
        }

        @Override
        public void execute() throws IOException, InterruptedException {
            execution.run(progress);
        }
    }

    @FunctionalInterface
    private interface Execution {
        void run(FindBugsProgress progress) throws IOException, InterruptedException;
    }
}
