import { l10n, type CancellationToken, type Uri, type WorkspaceFolder } from 'vscode';
import type { Config } from '../core/config';
import type { AnalysisResolutionIssue } from '../lsp/javaLsOutcome';
import type { Notifier } from '../core/notifier';
import { isIncompleteAnalysisWarning } from '../model/analysisErrors';
import type { AnalysisNotice } from '../model/analysisOutcome';
import type { DiagnosticUpdateScope } from '../model/diagnosticScope';
import type { Finding } from '../model/finding';
import type { AnalysisReportRun } from '../model/analysisReport';
import type {
  AnalysisExecutionResult,
  ProjectAnalysisWarning,
  WorkspaceExecutionResult,
} from '../services/analysisService';
import type { ProjectResult } from '../services/projectResult';
import type { WorkspaceProjectDiscoveryResult } from '../workspace/projectDiscovery';
import type { AnalysisRunLease } from './analysisRunCoordinator';
import { JavaCompileWorkspaceStatus } from '../constants/commands';
import { buildAnalysisNotices } from './analysisNotices';
import { buildWorkspaceCompletionNotices } from './workspaceSummary';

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
  updateProjectStatus(
    uriString: string,
    status: 'pending' | 'running' | 'done' | 'failed' | 'skipped',
    extra?: { count?: number; error?: string },
  ): void;
  showWorkspaceCancelled(): void;
  showWorkspaceResults(projectResults: ProjectResult[], workspaceFolder: Uri): void;
}

interface AnalysisSessionDiagnostics {
  replaceForScope(scope: DiagnosticUpdateScope, findings: Finding[]): void;
  replaceAll(projects: ProjectResult[]): void;
  replaceProjects(projects: ProjectResult[]): void;
}

interface WorkspaceProgressCallbacks {
  onStart?: (uriString: string, index: number, total: number) => void;
  onDone?: (uriString: string, count: number) => void;
  onFail?: (uriString: string, message: string) => void;
}

export interface AnalysisSessionDependencies {
  analyzeFileDetailed(
    config: Config,
    uri: Uri,
    token?: CancellationToken,
    kind?: 'source' | 'artifact' | 'project',
  ): Promise<AnalysisExecutionResult>;
  analyzeWorkspaceFromProjectsDetailed(
    config: Config,
    workspaceFolder: Uri,
    projectUris: string[],
    notify?: WorkspaceProgressCallbacks,
    token?: CancellationToken,
  ): Promise<WorkspaceExecutionResult>;
  buildWorkspaceAuto(token?: CancellationToken): Promise<number | undefined>;
  getPrimaryWorkspaceFolder(): WorkspaceFolder | undefined;
  getWorkspaceProjectDiscovery(
    workspaceFolder: Uri,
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
  uri: Uri;
  startedAtMs: number;
  analysisKind?: 'source' | 'artifact' | 'project';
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
  const { dependencies } = args;
  if (!args.lease.isCurrent()) {
    return;
  }
  args.tree.showLoading();

  if (args.analysisKind === 'project') {
    const build = await dependencies.buildWorkspaceAuto(args.lease.token);
    if (!args.lease.isCurrent()) return;
    if (
      args.lease.token?.isCancellationRequested ||
      build === JavaCompileWorkspaceStatus.cancelled
    ) {
      args.tree.showAnalysisFailure(l10n.t('Analysis cancelled'), ERROR_ANALYSIS_CANCELLED);
      return;
    }
  }

  const result = await dependencies.analyzeFileDetailed(
    args.config,
    args.uri,
    args.lease.token,
    ...(args.analysisKind ? ([args.analysisKind] as const) : []),
  );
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
    args.tree.showResults(findings, args.uri, result.reportRuns);
    const isIncompleteProject =
      args.analysisKind === 'project' && outcome.warnings?.some(isIncompleteAnalysisWarning);
    if (!isIncompleteProject) {
      args.diagnostics.replaceForScope(
        result.context.diagnosticScope ?? { kind: 'file', uri: args.uri },
        findings,
      );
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
    `File analysis finished: elapsedMs=${dependencies.now() - args.startedAtMs}, file=${args.uri.fsPath}, findings=${findings.length}`,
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
  let workspaceFolderUri: Uri | undefined;
  let cancelled = false;

  await args.runWithProgress(async (progress, token) => {
    if (!args.lease.isCurrent()) {
      return;
    }
    progress.report({ message: l10n.t('Building Java workspace...') });
    const buildResult = await dependencies.buildWorkspaceAuto(token);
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

    const wsFolder = dependencies.getPrimaryWorkspaceFolder();
    if (!wsFolder) {
      dependencies.logger.error('No workspace folder found.');
      throw new Error(l10n.t('No workspace folder found.'));
    }
    workspaceFolderUri = wsFolder.uri;

    let discovery: WorkspaceProjectDiscoveryResult;
    try {
      discovery = await dependencies.getWorkspaceProjectDiscovery(wsFolder.uri, token);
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
    args.tree.showWorkspaceProgress(discovery.projectUris);

    const res = await dependencies.analyzeWorkspaceFromProjectsDetailed(
      args.config,
      wsFolder.uri,
      discovery.projectUris,
      {
        onStart: (uriString, index, total) => {
          if (!args.lease.isCurrent()) {
            return;
          }
          progress.report({ message: `${index}/${total} ${uriString}` });
          args.tree.updateProjectStatus(uriString, 'running');
        },
        onDone: (uriString, count) => {
          if (args.lease.isCurrent()) {
            args.tree.updateProjectStatus(uriString, 'done', { count });
          }
        },
        onFail: (uriString, message) => {
          if (args.lease.isCurrent()) {
            args.tree.updateProjectStatus(uriString, 'failed', { error: message });
          }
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
  if (!workspaceFolderUri) {
    throw new Error(l10n.t('No workspace folder found.'));
  }

  args.tree.showWorkspaceResults(projectResults, workspaceFolderUri);
  // One incomplete run protects all previous diagnostics for the same project URI.
  const incompleteProjectUris = new Set(
    projectResults
      .filter((result) => result.analysisIncomplete)
      .map(({ projectUri }) => projectUri),
  );
  const completeProjects = projectResults.filter(
    (result) => !result.error && !incompleteProjectUris.has(result.projectUri),
  );
  if (completeProjects.length > 0) {
    if (completeProjects.length === projectResults.length) {
      args.diagnostics.replaceAll(projectResults);
    } else {
      args.diagnostics.replaceProjects(completeProjects);
    }
  }

  emitNotices(
    args.notifier,
    buildWorkspaceCompletionNotices(
      projectResults,
      projectResults.reduce((total, project) => total + project.findings.length, 0),
      resolutionIssues,
      projectWarnings,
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
  }
}

export function runFileAnalysisSession(args: RunFileAnalysisSessionArgs): Promise<void> {
  return runAnalysisSession({ kind: 'resource', value: args });
}

export function runWorkspaceAnalysisSession(args: RunWorkspaceAnalysisSessionArgs): Promise<void> {
  return runAnalysisSession({ kind: 'workspace', value: args });
}
