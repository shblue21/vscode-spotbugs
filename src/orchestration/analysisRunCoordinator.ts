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

interface PendingSelection {
  canStart(): boolean;
  readonly cancellation?: AnalysisCancellationState;
}

export class AnalysisRunCoordinator {
  private requestSequence = 0;
  private generation = 0;
  private lastProjectRequestId = 0;
  private disposed = false;
  private currentCancellation?: AnalysisCancellationState;
  private pendingSelection?: PendingSelection;

  public constructor(private readonly createCancellationSource?: () => CancellationTokenSource) {}

  public prepare() {
    return this.prepareRun();
  }

  public prepareReportImport() {
    return this.prepareRun('report');
  }

  // A second project request replaces the picker, but leaves the active run alone.
  public prepareProjectSelection() {
    const cancellation = this.createCancellation();
    const token = cancellation?.source.token;
    const request = this.prepareRun('project', cancellation);
    const selection = { canStart: request.canStart, cancellation };
    if (!this.disposed) this.replaceSelection(selection);
    const ownsSelection = () => this.pendingSelection === selection;

    return {
      token,
      canStart: ownsSelection,
      begin: () => {
        if (!ownsSelection()) return;
        this.pendingSelection = undefined;
        return request.begin();
      },
      dispose: () => {
        if (!ownsSelection()) return;
        this.pendingSelection = undefined;
        cancellation?.source.dispose();
      },
    };
  }

  public begin(): AnalysisRunLease {
    return this.start(++this.requestSequence);
  }

  public invalidate(): void {
    this.advance(++this.requestSequence);
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.invalidate();
  }

  private prepareRun(kind?: 'project' | 'report', cancellation?: AnalysisCancellationState) {
    const requestId = ++this.requestSequence;
    if (kind === 'project') this.lastProjectRequestId = requestId;

    // A project request supersedes older report imports even if the picker is dismissed.
    const canStart = () =>
      !this.disposed &&
      requestId > this.generation &&
      (kind !== 'report' || requestId > this.lastProjectRequestId);
    return {
      canStart,
      begin: () => (canStart() ? this.start(requestId, cancellation) : undefined),
    };
  }

  private createCancellation(): AnalysisCancellationState | undefined {
    const source = this.disposed ? undefined : this.createCancellationSource?.();
    return source && { source, cancelled: false };
  }

  private replaceSelection(next?: PendingSelection): void {
    const previous = this.pendingSelection;
    this.pendingSelection = next;
    this.cancelSource(previous?.cancellation, true);
  }

  private start(generation: number, cancellation = this.createCancellation()): AnalysisRunLease {
    const token = cancellation?.source.token;
    this.advance(generation, cancellation);
    return {
      token,
      isCurrent: () => !this.disposed && generation === this.generation,
      cancel: () => this.cancelSource(cancellation, false),
    };
  }

  private advance(generation: number, next?: AnalysisCancellationState): void {
    const previous = this.currentCancellation;
    this.generation = generation;
    this.currentCancellation = next;
    // Cancellation handlers may synchronously begin another run.
    try {
      if (this.pendingSelection && !this.pendingSelection.canStart()) this.replaceSelection();
    } finally {
      this.cancelSource(previous, true);
    }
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
