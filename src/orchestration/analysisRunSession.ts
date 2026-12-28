import { l10n, type CancellationToken, type Disposable, type Uri } from 'vscode';
import type { Config } from '../core/config';
import type { AnalysisResolutionIssue } from '../lsp/javaLsOutcome';
import type { Notifier } from '../core/notifier';
import { isIncompleteAnalysisWarning } from '../model/analysisErrors';
import type { AnalysisNotice } from '../model/analysisOutcome';
import type { AnalysisSelection } from '../model/analysisPlan';
import type { DiagnosticUpdateScope, FolderDiagnosticScope } from '../model/diagnosticScope';
import type { Finding } from '../model/finding';
import type { AnalysisReportRun } from '../model/analysisReport';
import type {
  AnalysisExecutionResult,
  AnalysisProgressCallbacks,
  ProjectAnalysisWarning,
  WorkspaceExecutionResult,
} from '../services/analysisService';
import { canAnalyzeProjectAfterBuild, type buildJavaAuto } from '../services/workspaceBuildService';
import { projectFailureStatus, type ProjectResult } from '../services/projectResult';
import type { WorkspaceProjectDiscoveryResult } from '../workspace/projectDiscovery';
import { workspaceProjectKey } from '../workspace/workspaceRoots';
import type { AnalysisRunLease } from './analysisRunCoordinator';
import { JavaCompileWorkspaceStatus } from '../constants/commands';
import { buildAnalysisNotices } from './analysisNotices';
import { buildWorkspaceCompletionNotices, type RetainedDiagnostics } from './workspaceSummary';

const ERROR_ANALYSIS_CANCELLED = 'ANALYSIS_CANCELLED';

interface AnalysisLogger {
  log(message: string): void;
  error(message: string, error?: unknown): void;
}

interface AnalysisProgressReporter {
  report(value: { message?: string; increment?: number }): void;
}

export type AnalysisProgressRunner = (
  task: (progress: AnalysisProgressReporter, token: CancellationToken) => Promise<void>,
) => Promise<void>;

interface FileAnalysisSessionTree {
  showLoading(): void;
  showResults(findings: Finding[], resource: Uri, reportRuns: AnalysisReportRun[]): void;
  showAnalysisFailure(message: string, code?: string): void;
}

interface WorkspaceAnalysisSessionTree {
  showAnalysisFailure(message: string, code?: string): void;
  showWorkspaceProgress(projectUris: string[]): void;
  markProjectRunning(selectionIndex: number): void;
  updateProjectResult(selectionIndex: number, result: ProjectResult): void;
  showWorkspaceCancelled(): void;
  showWorkspaceResults(projectResults: ProjectResult[], workspaceFolderUris: readonly Uri[]): void;
}

interface AnalysisSessionDiagnostics {
  trackSourceChanges(): Disposable;
  prepareFolderScope(
    scope: FolderDiagnosticScope,
    findings: readonly Finding[],
    token?: CancellationToken,
  ): Promise<FolderDiagnosticScope>;
  replaceForScope(scope: DiagnosticUpdateScope, findings: Finding[]): void;
  replaceAll(
    projects: ProjectResult[],
    workspaceFolders: readonly Uri[],
    linkedRoots: ReadonlyMap<string, string>,
  ): boolean;
  replaceProjects(projects: ProjectResult[], linkedRoots: ReadonlyMap<string, string>): void;
  hasStandaloneDiagnosticsForEditedFiles(): boolean;
}

export interface AnalysisSessionDependencies {
  analyzeFileDetailed(
    config: Config,
    selection: AnalysisSelection,
    token?: CancellationToken,
  ): Promise<AnalysisExecutionResult>;
  analyzeWorkspaceFromProjectsDetailed(
    config: Config,
    workspaceFolder: Uri,
    projectUris: string[],
    notify?: AnalysisProgressCallbacks,
    token?: CancellationToken,
  ): Promise<WorkspaceExecutionResult>;
  buildJavaAuto: typeof buildJavaAuto;
  getWorkspaceFolderUris(): readonly Uri[];
  getWorkspaceProjectDiscovery(
    workspaceFolderUris: readonly Uri[],
    token?: CancellationToken,
  ): Promise<WorkspaceProjectDiscoveryResult>;
  logger: AnalysisLogger;
  now(): number;
}

export interface RunFileAnalysisSessionArgs {
  config: Config;
  tree: FileAnalysisSessionTree;
  diagnostics: AnalysisSessionDiagnostics;
  notifier: Notifier;
  selection: AnalysisSelection;
  startedAtMs: number;
  lease: AnalysisRunLease;
  dependencies: AnalysisSessionDependencies;
}

export interface RunWorkspaceAnalysisSessionArgs {
  config: Config;
  tree: WorkspaceAnalysisSessionTree;
  diagnostics: AnalysisSessionDiagnostics;
  notifier: Notifier;
  runWithProgress: AnalysisProgressRunner;
  lease: AnalysisRunLease;
  dependencies: AnalysisSessionDependencies;
}

async function runFileBody(args: RunFileAnalysisSessionArgs): Promise<void> {
  const { dependencies, selection } = args;
  const { resource, kind } = selection;
  if (!args.lease.isCurrent()) {
    return;
  }
  args.tree.showLoading();

  if (kind === 'project') {
    const build = await dependencies.buildJavaAuto(resource, args.lease.token);
    if (!args.lease.isCurrent()) return;
    if (
      args.lease.token?.isCancellationRequested ||
      build === JavaCompileWorkspaceStatus.cancelled
    ) {
      args.tree.showAnalysisFailure(l10n.t('Analysis cancelled'), ERROR_ANALYSIS_CANCELLED);
      return;
    }
    if (!canAnalyzeProjectAfterBuild(build)) {
      throw new Error(l10n.t('The Java project build did not complete.'));
    }
  }

  const result = await dependencies.analyzeFileDetailed(args.config, selection, args.lease.token);
  if (!args.lease.isCurrent()) {
    return;
  }
  const outcome = result.outcome;
  const findings = outcome.findings;

  if (outcome.failure) {
    args.tree.showAnalysisFailure(
      outcome.failure.code === ERROR_ANALYSIS_CANCELLED
        ? l10n.t('Analysis cancelled')
        : outcome.failure.message,
      outcome.failure.code,
    );
  } else {
    let scope: DiagnosticUpdateScope = result.context.diagnosticScope ?? {
      kind: 'file',
      uri: resource,
    };
    if (scope.kind === 'folder' && scope.folderOwner) {
      scope = await args.diagnostics.prepareFolderScope(scope, findings, args.lease.token);
      if (!args.lease.isCurrent()) return;
      if (args.lease.token?.isCancellationRequested) {
        args.tree.showAnalysisFailure(l10n.t('Analysis cancelled'), ERROR_ANALYSIS_CANCELLED);
        return;
      }
    }
    args.tree.showResults(findings, resource, result.reportRuns);
    const isIncompleteProject =
      kind === 'project' && outcome.warnings?.some(isIncompleteAnalysisWarning);
    if (!isIncompleteProject && !outcome.folderSourceLookupFailed) {
      args.diagnostics.replaceForScope(scope, findings);
    }
  }

  emitNotices(
    args.notifier,
    buildAnalysisNotices(outcome, {
      includeHints: true,
      resolutionIssues: result.context.resolutionIssues,
    }),
  );

  dependencies.logger.log(
    `File analysis finished: elapsedMs=${dependencies.now() - args.startedAtMs}, file=${resource.fsPath}, findings=${findings.length}`,
  );
}

async function runWorkspaceBody(args: RunWorkspaceAnalysisSessionArgs): Promise<void> {
  const { dependencies } = args;
  if (!args.lease.isCurrent()) {
    return;
  }

  let projectResults: ProjectResult[] = [];
  let resolutionIssues: AnalysisResolutionIssue[] = [];
  let projectWarnings: ProjectAnalysisWarning[] = [];
  let workspaceFolderUris: readonly Uri[] = [];
  let linkedRoots: ReadonlyMap<string, string> = new Map();
  let cancelled = false;

  await args.runWithProgress(async (progress, token) => {
    if (!args.lease.isCurrent()) {
      return;
    }
    progress.report({ message: l10n.t('Building Java workspace...') });
    const buildResult = await dependencies.buildJavaAuto('workspace', token);
    if (!args.lease.isCurrent()) {
      return;
    }
    if (token.isCancellationRequested || buildResult === JavaCompileWorkspaceStatus.cancelled) {
      cancelled = true;
      return;
    }
    if (buildResult !== undefined && buildResult !== 0) {
      dependencies.logger.log(
        `Java workspace build returned non-zero (${String(
          buildResult,
        )}). Proceeding with best-effort analysis...`,
      );
    }

    workspaceFolderUris = dependencies.getWorkspaceFolderUris();
    const primaryWorkspaceUri = workspaceFolderUris[0];
    if (!primaryWorkspaceUri) {
      dependencies.logger.error('No workspace folder found.');
      throw new Error(l10n.t('No workspace folder found.'));
    }

    let discovery: WorkspaceProjectDiscoveryResult;
    try {
      discovery = await dependencies.getWorkspaceProjectDiscovery(workspaceFolderUris, token);
    } catch (error) {
      if (token.isCancellationRequested) {
        cancelled = true;
        return;
      }
      throw error;
    }
    if (!args.lease.isCurrent()) {
      return;
    }
    if (token.isCancellationRequested) {
      cancelled = true;
      return;
    }
    linkedRoots = discovery.linkedRoots;
    args.tree.showWorkspaceProgress(discovery.projectUris);

    const res = await dependencies.analyzeWorkspaceFromProjectsDetailed(
      args.config,
      primaryWorkspaceUri,
      discovery.projectUris,
      {
        onStart: (selectionIndex, { uri, current, total }) => {
          if (!args.lease.isCurrent()) return;
          progress.report({ message: `${current}/${total} ${uri}` });
          args.tree.markProjectRunning(selectionIndex);
        },
        onResult: (selectionIndex, result) => {
          if (!args.lease.isCurrent()) return;
          args.tree.updateProjectResult(selectionIndex, result);
        },
      },
      token,
    );

    if (!args.lease.isCurrent()) {
      return;
    }
    projectResults = res.results;
    resolutionIssues = [...discovery.issues, ...res.context.resolutionIssues];
    projectWarnings = res.context.projectWarnings ?? [];
    cancelled =
      res.cancelled === true ||
      token.isCancellationRequested ||
      res.results.some(isAnalysisCancelledProjectResult);
  });

  if (!args.lease.isCurrent()) {
    return;
  }
  if (cancelled) {
    args.tree.showWorkspaceCancelled();
    return;
  }
  if (workspaceFolderUris.length === 0) {
    throw new Error(l10n.t('No workspace folder found.'));
  }

  args.tree.showWorkspaceResults(projectResults, workspaceFolderUris);
  // One incomplete run protects all previous diagnostics for the same project.
  const incompleteProjectKeys = new Set(
    projectResults
      .filter((result) => result.analysisIncomplete)
      .map(({ projectUri }) => workspaceProjectKey(projectUri, linkedRoots)),
  );
  const completeProjects = projectResults.filter((result) => {
    if (projectFailureStatus(result)) return false;
    if (!incompleteProjectKeys.size) return true;

    const key = workspaceProjectKey(result.projectUri, linkedRoots);
    return !incompleteProjectKeys.has(key);
  });
  let retainedDiagnostics: RetainedDiagnostics | undefined;
  if (completeProjects.length > 0) {
    if (completeProjects.length === projectResults.length) {
      const retained = args.diagnostics.replaceAll(
        projectResults,
        dependencies.getWorkspaceFolderUris(),
        linkedRoots,
      );
      if (retained) retainedDiagnostics = 'project';
    } else {
      args.diagnostics.replaceProjects(completeProjects, linkedRoots);
      if (args.diagnostics.hasStandaloneDiagnosticsForEditedFiles()) {
        retainedDiagnostics = 'standalone';
      }
    }
  }

  emitNotices(
    args.notifier,
    buildWorkspaceCompletionNotices(
      projectResults,
      projectResults.reduce((total, project) => total + project.findings.length, 0),
      {
        resolutionIssues,
        projectWarnings,
        retainedDiagnostics,
      },
    ),
  );
}

function messageFromUnknown(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  const message = String(error);
  return message.trim().length > 0 ? message.trim() : l10n.t('Unknown error');
}

function emitNotices(notifier: Notifier, notices: AnalysisNotice[]): void {
  for (const notice of notices) {
    const message =
      notice.code === ERROR_ANALYSIS_CANCELLED ? l10n.t('Analysis cancelled') : notice.message;
    if (notice.level === 'error') {
      notifier.error(message);
    } else if (notice.level === 'warn') {
      notifier.warn(message);
    } else {
      notifier.info(message);
    }
  }
}

function renderWorkspaceAnalysisFailure(
  args: RunWorkspaceAnalysisSessionArgs,
  error: unknown,
): void {
  const errorMessage = messageFromUnknown(error);
  args.dependencies.logger.error('An error occurred during workspace analysis', error);
  if (!args.lease.isCurrent()) {
    return;
  }
  args.notifier.error(l10n.t('SpotBugs: Workspace analysis failed - {0}', errorMessage));
  args.tree.showAnalysisFailure(
    l10n.t('SpotBugs workspace analysis failed: {0}', errorMessage),
    'WORKSPACE_ANALYSIS_FAILED',
  );
}

function isAnalysisCancelledProjectResult(result: ProjectResult): boolean {
  return result.errorCode === ERROR_ANALYSIS_CANCELLED;
}

/** Shared lease and terminal-failure boundary; scope-specific functions only prepare/present. */
async function runAnalysisSession(
  args:
    | { kind: 'resource'; value: RunFileAnalysisSessionArgs }
    | { kind: 'workspace'; value: RunWorkspaceAnalysisSessionArgs },
): Promise<void> {
  const value = args.value;
  if (!value.lease.isCurrent()) return;
  const tracking = value.diagnostics.trackSourceChanges();
  try {
    if (args.kind === 'resource') await runFileBody(args.value);
    else await runWorkspaceBody(args.value);
  } catch (error) {
    if (args.kind === 'workspace') {
      renderWorkspaceAnalysisFailure(args.value, error);
      return;
    }
    const failureMessage = l10n.t('SpotBugs analysis failed: {0}', messageFromUnknown(error));
    value.dependencies.logger.error('An error occurred during SpotBugs analysis', error);
    if (!value.lease.isCurrent()) return;
    value.notifier.error(failureMessage);
    value.tree.showAnalysisFailure(failureMessage, 'ANALYSIS_FAILED');
  } finally {
    tracking.dispose();
  }
}

export function runFileAnalysisSession(args: RunFileAnalysisSessionArgs): Promise<void> {
  return runAnalysisSession({ kind: 'resource', value: args });
}

export function runWorkspaceAnalysisSession(args: RunWorkspaceAnalysisSessionArgs): Promise<void> {
  return runAnalysisSession({ kind: 'workspace', value: args });
}
