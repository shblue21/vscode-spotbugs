import { l10n } from 'vscode';
import type { AnalysisNotice } from '../model/analysisOutcome';
import type { AnalysisResolutionIssue } from '../lsp/javaLsOutcome';
import { buildResolutionIssueNotices, dedupeNotices } from './analysisNotices';
import { projectFailureStatus, type ProjectResult } from '../services/projectResult';
import type { ProjectAnalysisWarning } from '../services/analysisService';

export type RetainedDiagnostics = 'project' | 'standalone';

interface WorkspaceNoticeOptions {
  resolutionIssues?: AnalysisResolutionIssue[];
  projectWarnings?: ProjectAnalysisWarning[];
  retainedDiagnostics?: RetainedDiagnostics;
}

export function buildWorkspaceCompletionNotices(
  projectResults: ProjectResult[],
  findingCount: number,
  options: WorkspaceNoticeOptions = {},
): AnalysisNotice[] {
  const { resolutionIssues = [], projectWarnings = [], retainedDiagnostics } = options;
  const skippedCount = projectResults.filter(
    (result) => projectFailureStatus(result) === 'skipped',
  ).length;
  const failedCount = projectResults.filter(
    (result) => projectFailureStatus(result) === 'failed',
  ).length;
  const succeededCount = projectResults.length - skippedCount - failedCount;
  const hasTerminalFailure =
    (projectResults.length > 0 && skippedCount === projectResults.length) ||
    (failedCount > 0 && succeededCount === 0);
  const projectWarningSentence = buildProjectWarningSentence(projectWarnings);
  const retainedDiagnosticsSentence = buildRetainedDiagnosticsSentence(retainedDiagnostics);
  const hasIncompleteAnalysis = projectResults.some((result) => result.analysisIncomplete);
  const notices: AnalysisNotice[] = [];

  const skippedMessage =
    skippedCount > 0 && skippedCount < projectResults.length
      ? l10n.t(
          'Skipped {0} of {1} projects because no compiled classes were found.',
          skippedCount,
          projectResults.length,
        )
      : '';

  if (projectResults.length > 0 && skippedCount === projectResults.length) {
    notices.push({
      level: 'warn',
      message:
        l10n.t(
          'SpotBugs could not find compiled classes to analyze. Run a manual build, then try again.',
        ) + projectWarningSentence,
    });
  } else if (failedCount > 0) {
    const skippedSentence = skippedMessage ? ` ${skippedMessage}` : '';
    if (succeededCount === 0) {
      notices.push({
        level: 'error',
        message:
          l10n.t('SpotBugs: Workspace analysis failed. Failed projects: {0}.', failedCount) +
          `${skippedSentence} ${l10n.t('See the SpotBugs view for project errors.')}` +
          projectWarningSentence,
      });
    } else {
      const successSummary =
        findingCount === 0
          ? l10n.t('Successful projects produced no findings.')
          : l10n.t('Findings in successful projects: {0}.', findingCount);

      notices.push({
        level: 'warn',
        message:
          l10n.t('SpotBugs: Analysis completed. Failed projects: {0}.', failedCount) +
          `${skippedSentence} ${successSummary}` +
          projectWarningSentence +
          retainedDiagnosticsSentence,
      });
    }
  } else {
    if (skippedCount > 0) {
      notices.push({
        level: 'warn',
        message:
          skippedMessage +
          ' ' +
          l10n.t('Run a manual build, then try again.') +
          projectWarningSentence,
      });
    }

    notices.push({
      level: projectWarningSentence.length > 0 && skippedCount === 0 ? 'warn' : 'info',
      message:
        (findingCount === 0
          ? hasIncompleteAnalysis
            ? l10n.t('SpotBugs: Workspace analysis completed - No findings reported.')
            : skippedCount > 0 || retainedDiagnostics === 'project'
              ? l10n.t(
                  'SpotBugs: Workspace analysis completed - No issues found in analyzed projects.',
                )
              : l10n.t('SpotBugs: Workspace analysis completed - No issues found.')
          : l10n.t('SpotBugs: Workspace analysis completed. Findings: {0}.', findingCount)) +
        (skippedCount === 0 ? projectWarningSentence : '') +
        retainedDiagnosticsSentence,
    });
  }

  notices.push(
    ...buildResolutionIssueNotices(resolutionIssues, {
      terminal: hasTerminalFailure,
    }),
  );
  return dedupeNotices(notices);
}

function buildProjectWarningSentence(projectWarnings: ProjectAnalysisWarning[]): string {
  const uniqueProjectCount = new Set(projectWarnings.map((warning) => warning.projectUri)).size;
  if (uniqueProjectCount === 0) {
    return '';
  }
  return (
    ' ' +
    l10n.t('Projects with warnings: {0}. See the SpotBugs output for details.', uniqueProjectCount)
  );
}

function buildRetainedDiagnosticsSentence(retained?: RetainedDiagnostics): string {
  if (retained === 'project') {
    return (
      ' ' + l10n.t('Problems still shows earlier diagnostics for projects that were not analyzed.')
    );
  }
  if (retained === 'standalone') {
    return (
      ' ' +
      l10n.t(
        'Earlier diagnostics remain in Problems. Reanalyze the original files, folders, or artifacts to refresh them.',
      )
    );
  }
  return '';
}
