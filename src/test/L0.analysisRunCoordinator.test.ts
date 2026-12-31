import * as assert from 'assert';
import { AnalysisRunCoordinator } from '../orchestration/analysisRunCoordinator';

function createCancellationFactory() {
  const sources: Array<{
    token: { isCancellationRequested: boolean };
    cancelCalls: number;
    disposeCalls: number;
    cancel(): void;
    dispose(): void;
  }> = [];

  return {
    sources,
    create: () => {
      const source = {
        token: { isCancellationRequested: false },
        cancelCalls: 0,
        disposeCalls: 0,
        cancel() {
          this.cancelCalls += 1;
          this.token.isCancellationRequested = true;
        },
        dispose() {
          this.disposeCalls += 1;
        },
      };
      sources.push(source);
      return source as any;
    },
  };
}

describe('AnalysisRunCoordinator', () => {
  it('reserves input checks without cancelling the current run or older pending checks', () => {
    const cancellation = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(cancellation.create);
    const active = coordinator.begin();
    const first = coordinator.prepare();
    const second = coordinator.prepare();

    assert.strictEqual(cancellation.sources.length, 1);
    assert.ok(active.isCurrent() && !active.token?.isCancellationRequested);
    const accepted = first.begin();
    assert.ok(accepted && accepted.isCurrent());
    assert.strictEqual(first.begin(), undefined);
    assert.strictEqual(second.canStart(), true);
    const latest = second.begin();
    assert.ok(latest?.isCurrent());
    assert.strictEqual(accepted.isCurrent(), false);
    assert.strictEqual(active.isCurrent(), false);
    assert.deepStrictEqual(
      cancellation.sources.map((s) => [s.cancelCalls, s.disposeCalls]),
      [
        [1, 1],
        [1, 1],
        [0, 0],
      ],
    );
    coordinator.dispose();
  });

  it('supersedes only older reports when project selection starts', () => {
    const coordinator = new AnalysisRunCoordinator();
    const active = coordinator.begin();
    const input = coordinator.prepare();
    const older = coordinator.prepareReportImport();
    const selection = coordinator.prepareProjectSelection();
    assert.strictEqual(older.canStart(), false);
    const newer = coordinator.prepareReportImport();
    selection.dispose();

    assert.strictEqual(older.begin(), undefined);
    assert.ok(active.isCurrent());
    assert.ok(input.begin()?.isCurrent());
    coordinator.prepare();
    coordinator.prepareReportImport();
    assert.ok(newer.begin()?.isCurrent());
  });

  it('keeps a report requested while replacing a project picker', () => {
    const { create, sources } = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(create);
    coordinator.prepareProjectSelection();
    let report: ReturnType<typeof coordinator.prepareReportImport> | undefined;
    sources[0].cancel = () => {
      report = coordinator.prepareReportImport();
    };

    const selection = coordinator.prepareProjectSelection();
    assert.ok(report?.begin()?.isCurrent());
    assert.ok(selection.token?.isCancellationRequested);
    coordinator.dispose();
  });

  it('transfers the project lookup token only when the selection starts a run', () => {
    const { create, sources } = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(create);
    const earlier = coordinator.prepare();
    const selection = coordinator.prepareProjectSelection();
    const active = earlier.begin()!;
    assert.ok(selection.canStart());
    assert.ok(active.isCurrent() && !active.token?.isCancellationRequested);

    const run = selection.begin()!;
    selection.dispose();
    assert.strictEqual(run.token, selection.token);
    assert.ok(run.isCurrent() && active.token?.isCancellationRequested);
    assert.strictEqual(selection.begin(), undefined);
    assert.strictEqual(sources[0].disposeCalls, 0);

    coordinator.dispose();
    assert.deepStrictEqual(
      sources.map((s) => s.disposeCalls),
      [1, 1],
    );
  });

  it('replaces only the pending project selection and never revives a dismissed request', () => {
    const { create, sources } = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(create);
    const active = coordinator.begin();
    const first = coordinator.prepareProjectSelection();
    const second = coordinator.prepareProjectSelection();
    assert.ok(first.token?.isCancellationRequested);
    assert.strictEqual(sources[1].disposeCalls, 1);
    first.dispose();
    assert.ok(second.canStart());

    second.dispose();
    second.dispose();
    assert.strictEqual(first.begin(), undefined);
    assert.strictEqual(second.begin(), undefined);
    assert.ok(active.isCurrent() && !active.token?.isCancellationRequested);
    assert.deepStrictEqual(
      sources.map((s) => s.disposeCalls),
      [0, 1, 1],
    );
    coordinator.dispose();
  });

  it('cancels pending lookups immediately on reset, disposal or a newer run', () => {
    for (const action of ['invalidate', 'dispose', 'begin'] as const) {
      const { create, sources } = createCancellationFactory();
      const coordinator = new AnalysisRunCoordinator(create);
      const pending = coordinator.prepareProjectSelection();
      coordinator[action]();
      assert.ok(pending.token?.isCancellationRequested, action);
      assert.strictEqual(sources[0].disposeCalls, 1, action);
      pending.dispose();
      assert.strictEqual(pending.begin(), undefined, action);
      coordinator.dispose();
      assert.strictEqual(sources[0].disposeCalls, 1, action);
    }
  });

  it('keeps a newer selection started while the previous picker is being cancelled', () => {
    const { create, sources } = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(create);
    coordinator.prepareProjectSelection();
    let latest: ReturnType<typeof coordinator.prepareProjectSelection> | undefined;
    sources[0].cancel = () => {
      latest = coordinator.prepareProjectSelection();
    };
    const superseded = coordinator.prepareProjectSelection();
    assert.strictEqual(superseded.begin(), undefined);
    assert.ok(latest?.begin()?.isCurrent());
    coordinator.dispose();
    assert.deepStrictEqual(
      sources.map((s) => s.disposeCalls),
      [1, 1, 1],
    );
  });

  it('rejects stale checks after a newer start, reset or disposal', () => {
    const cancellation = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(cancellation.create);
    const earlier = coordinator.prepare();
    const active = coordinator.prepare().begin()!;
    assert.strictEqual(earlier.canStart(), false);
    assert.strictEqual(earlier.begin(), undefined);
    active.cancel();
    assert.ok(active.isCurrent());
    assert.ok(active.token?.isCancellationRequested);
    const beforeImmediate = coordinator.prepare();
    coordinator.begin();
    assert.strictEqual(beforeImmediate.begin(), undefined);
    const beforeReset = coordinator.prepare();
    coordinator.invalidate();
    assert.strictEqual(beforeReset.begin(), undefined);
    const beforeDispose = coordinator.prepare();
    coordinator.dispose();
    assert.strictEqual(beforeDispose.begin(), undefined);
    assert.strictEqual(coordinator.prepare().begin(), undefined);
    assert.deepStrictEqual(
      cancellation.sources.map((s) => [s.cancelCalls, s.disposeCalls]),
      [
        [1, 1],
        [1, 1],
      ],
    );
  });

  it('keeps a run started by a synchronous cancellation listener current', () => {
    const cancellation = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(cancellation.create);
    coordinator.begin();
    let latest: ReturnType<typeof coordinator.begin> | undefined;
    cancellation.sources[0].cancel = () => {
      latest = coordinator.begin();
    };
    const superseded = coordinator.prepare().begin()!;
    assert.strictEqual(superseded.isCurrent(), false);
    assert.ok(latest?.isCurrent());
    coordinator.dispose();
    assert.deepStrictEqual(
      cancellation.sources.map((s) => s.disposeCalls),
      [1, 1, 1],
    );
  });

  it('makes the previous lease stale when a newer run begins', () => {
    const cancellation = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(cancellation.create);
    const older = coordinator.begin();

    const newer = coordinator.begin();

    assert.strictEqual(older.isCurrent(), false);
    assert.strictEqual(newer.isCurrent(), true);
    assert.strictEqual(older.token?.isCancellationRequested, true);
    assert.strictEqual(newer.token?.isCancellationRequested, false);
    assert.strictEqual(cancellation.sources[0].cancelCalls, 1);
    assert.strictEqual(cancellation.sources[0].disposeCalls, 1);

    older.cancel();
    assert.strictEqual(cancellation.sources[0].cancelCalls, 1);
    assert.strictEqual(cancellation.sources[1].cancelCalls, 0);
  });

  it('invalidates the current lease explicitly and when disposed', () => {
    const cancellation = createCancellationFactory();
    const coordinator = new AnalysisRunCoordinator(cancellation.create);
    const invalidated = coordinator.begin();

    coordinator.invalidate();
    const disposed = coordinator.begin();
    coordinator.dispose();
    const afterDispose = coordinator.begin();

    assert.strictEqual(invalidated.isCurrent(), false);
    assert.strictEqual(disposed.isCurrent(), false);
    assert.strictEqual(afterDispose.isCurrent(), false);
    assert.strictEqual(invalidated.token?.isCancellationRequested, true);
    assert.strictEqual(disposed.token?.isCancellationRequested, true);
    assert.strictEqual(afterDispose.token, undefined);
    assert.deepStrictEqual(
      cancellation.sources.map((source) => [source.cancelCalls, source.disposeCalls]),
      [
        [1, 1],
        [1, 1],
      ],
    );
  });
});
