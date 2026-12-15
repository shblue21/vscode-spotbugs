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
