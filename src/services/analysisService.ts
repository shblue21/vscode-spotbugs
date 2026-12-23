import { CancellationToken, Uri } from 'vscode';
import type { Config } from '../core/config';
import type { AnalysisResolutionIssue } from '../lsp/javaLsOutcome';
import type { AnalysisOutcome } from '../model/analysisOutcome';
import type { AnalysisWarning } from '../model/analysisProtocol';
import type { DiagnosticUpdateScope } from '../model/diagnosticScope';
import type { AnalysisPlan, AnalysisSelection } from '../model/analysisPlan';
import type { AnalysisReportRun } from '../model/analysisReport';
import { createAnalysisFailureOutcome, runAnalysisTarget } from './analysisExecution';
import { projectResultFromOutcome, resourceReportRun, type ProjectResult } from './projectResult';
import { planAnalysis } from './analysisPlanner';
import { NO_CLASS_TARGETS_CODE, NO_CLASS_TARGETS_MESSAGE } from '../workspace/analysisTargetCodes';

export interface ProjectAnalysisWarning {
  projectUri: string;
  warning: AnalysisWarning;
}
interface AnalysisExecutionContext {
  resolutionIssues: AnalysisResolutionIssue[];
  projectWarnings?: ProjectAnalysisWarning[];
  diagnosticScope?: DiagnosticUpdateScope;
}
export interface AnalysisExecutionResult {
  outcome: AnalysisOutcome;
  cancelled?: boolean;
  reportRuns: AnalysisReportRun[];
  context: AnalysisExecutionContext;
}
export interface WorkspaceExecutionResult {
  results: ProjectResult[];
  cancelled?: boolean;
  context: AnalysisExecutionContext;
}
export interface AnalysisProgressCallbacks {
  onStart?: (
    selectionIndex: number,
    progress: { uri: string; current: number; total: number },
  ) => void;
  onResult?: (selectionIndex: number, result: ProjectResult) => void;
}
interface PlanExecutionResult extends WorkspaceExecutionResult {
  outcomes: Array<{
    selectionIndex: number;
    outcome: AnalysisOutcome;
    diagnosticScope?: DiagnosticUpdateScope;
  }>;
}

/** The only loop executing SpotBugs runs, for every public analysis command. */
export async function executeAnalysisPlan(
  plan: AnalysisPlan,
  notify?: AnalysisProgressCallbacks,
  token?: CancellationToken,
): Promise<PlanExecutionResult> {
  const result: PlanExecutionResult = {
    results: [],
    outcomes: [],
    cancelled: plan.cancelled,
    context: { resolutionIssues: [...plan.resolutionIssues], projectWarnings: [] },
  };
  if (plan.cancelled) {
    for (const problem of plan.problems.filter(
      (item) => item.outcome.failure?.code === 'ANALYSIS_CANCELLED',
    )) {
      result.outcomes.push({ selectionIndex: problem.selectionIndex, outcome: problem.outcome });
      result.results.push(projectResultFromOutcome(problem.resource.toString(), problem.outcome));
    }
    return result;
  }
  const work = [
    ...plan.units.map((unit) => ({
      selectionIndex: unit.selectionIndex,
      resource: unit.resource,
      unit,
      outcome: undefined as AnalysisOutcome | undefined,
    })),
    ...plan.problems.map((problem) => ({ ...problem, unit: undefined })),
  ].sort((left, right) => left.selectionIndex - right.selectionIndex);
  for (const [index, item] of work.entries()) {
    if (result.cancelled || token?.isCancellationRequested) {
      result.cancelled = true;
      break;
    }
    const uri = item.resource.toString();
    notify?.onStart?.(item.selectionIndex, { uri, current: index + 1, total: work.length });
    const unit = item.unit;
    let outcome = item.outcome;
    if (unit) {
      try {
        outcome = await runAnalysisTarget(unit.settings, unit, token);
      } catch (error) {
        outcome = createAnalysisFailureOutcome(
          unit.inputs[0].path,
          'ANALYSIS_FAILED',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (!outcome) throw new Error('Analysis plan has no unit or problem for its selection');
    if (
      unit?.skipIfNoClassTargetsMessage !== undefined &&
      !outcome.failure &&
      outcome.stats?.targetCount === 0 &&
      outcome.findings.length === 0
    ) {
      outcome = {
        ...outcome,
        failure: {
          kind: 'target',
          level: 'warn',
          code: NO_CLASS_TARGETS_CODE,
          message: unit.skipIfNoClassTargetsMessage,
        },
      };
    }
    const project = projectResultFromOutcome(uri, outcome);
    let diagnosticScope = unit?.diagnosticScope;
    if (diagnosticScope?.kind === 'folder' && diagnosticScope.folderOwner) {
      // A partial run can still replace reported classes, but cannot clear the rest of the folder.
      if (project.analysisIncomplete || outcome.errors?.length) {
        diagnosticScope = { ...diagnosticScope, preserveUnreported: true };
      } else if (
        !outcome.failure &&
        outcome.analyzedClassNames &&
        (outcome.stats?.targetCount ?? 0) > 0
      ) {
        diagnosticScope = { ...diagnosticScope, analyzedClassNames: outcome.analyzedClassNames };
      }
    }
    result.outcomes.push({ selectionIndex: item.selectionIndex, outcome, diagnosticScope });
    result.results.push(project);
    result.context.projectWarnings?.push(
      ...(outcome.warnings ?? []).map((warning) => ({ projectUri: uri, warning })),
    );
    if (token?.isCancellationRequested || project.errorCode === 'ANALYSIS_CANCELLED') {
      result.cancelled = true;
      break;
    }
    notify?.onResult?.(item.selectionIndex, project);
  }
  return result;
}

export async function analyzeFileDetailed(
  config: Config,
  selection: AnalysisSelection,
  token?: CancellationToken,
): Promise<AnalysisExecutionResult> {
  const plan = await planAnalysis(config, selection, token);
  const result = await executeAnalysisPlan(plan, undefined, token);
  return summarizeResourceResults(selection.resource, result);
}

/** A single resource selection plans at most one unit, so it has at most one outcome. */
export function summarizeResourceResults(
  uri: Uri,
  result: PlanExecutionResult,
): AnalysisExecutionResult {
  const outcome: AnalysisOutcome = result.cancelled
    ? createAnalysisFailureOutcome(uri.fsPath, 'ANALYSIS_CANCELLED', 'Analysis cancelled')
    : (result.outcomes[0]?.outcome ??
      createAnalysisFailureOutcome(uri.fsPath, NO_CLASS_TARGETS_CODE, NO_CLASS_TARGETS_MESSAGE));
  return {
    cancelled: result.cancelled === true,
    outcome,
    reportRuns: result.outcomes.map((entry) => resourceReportRun(uri.toString(), entry.outcome)),
    context: { ...result.context, diagnosticScope: result.outcomes[0]?.diagnosticScope },
  };
}

export async function analyzeWorkspaceFromProjectsDetailed(
  config: Config,
  workspaceFolder: Uri,
  projectUris: string[],
  notify?: AnalysisProgressCallbacks,
  token?: CancellationToken,
): Promise<WorkspaceExecutionResult> {
  const plan = await planAnalysis(
    config,
    {
      kind: 'workspace',
      workspaceFolder,
      projects: projectUris.map((uri) => Uri.parse(uri)),
      options: { includeBaselineXml: true },
    },
    token,
  );
  return executeAnalysisPlan(plan, notify, token);
}
