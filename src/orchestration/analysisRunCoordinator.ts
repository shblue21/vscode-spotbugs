import type { CancellationToken, CancellationTokenSource } from 'vscode';

export interface AnalysisRunLease {
  readonly token?: CancellationToken;
  isCurrent(): boolean;
  cancel(): void;
}

interface AnalysisCancellationState {
  readonly source: CancellationTokenSource;
  cancelled: boolean;
}

export class AnalysisRunCoordinator {
  private requestSequence = 0;
  private generation = 0;
  private disposed = false;
  private currentCancellation?: AnalysisCancellationState;

  public constructor(private readonly createCancellationSource?: () => CancellationTokenSource) {}

  // Only a newer accepted run or an invalidation supersedes a pending request.
  public prepare() {
    const requestId = ++this.requestSequence;
    const canStart = () => !this.disposed && requestId > this.generation;
    return {
      canStart,
      begin: () => (canStart() ? this.start(requestId) : undefined),
    };
  }

  public begin(): AnalysisRunLease {
    return this.start(++this.requestSequence);
  }

  private start(generation: number): AnalysisRunLease {
    const previous = this.currentCancellation;
    this.generation = generation;
    const source = this.disposed ? undefined : this.createCancellationSource?.();
    const token = source?.token;
    const cancellation = source ? { source, cancelled: false } : undefined;
    this.currentCancellation = cancellation;
    // Cancellation handlers may synchronously begin another run.
    this.cancelSource(previous, true);

    return {
      token,
      isCurrent: () => !this.disposed && generation === this.generation,
      cancel: () => this.cancelSource(cancellation, false),
    };
  }

  public invalidate(): void {
    this.generation = ++this.requestSequence;
    this.cancelCurrent();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.invalidate();
  }

  private cancelCurrent(): void {
    const cancellation = this.currentCancellation;
    this.currentCancellation = undefined;
    this.cancelSource(cancellation, true);
  }

  private cancelSource(
    cancellation: AnalysisCancellationState | undefined,
    dispose: boolean,
  ): void {
    if (!cancellation) {
      return;
    }
    try {
      if (!cancellation.cancelled) {
        cancellation.cancelled = true;
        cancellation.source.cancel();
      }
    } finally {
      if (dispose) {
        cancellation.source.dispose();
      }
    }
  }
}
