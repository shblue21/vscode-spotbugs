import { l10n, Uri, type CancellationToken } from 'vscode';
import type { Config } from '../core/config';
import type { AnalysisExecutionUnit } from '../model/analysisExecutionUnit';
import type {
  AnalysisPlan,
  AnalysisRun,
  AnalysisSelection,
  PlannedAnalysisUnit,
} from '../model/analysisPlan';
import type { DiagnosticUpdateScope, ProjectDiagnosticScope } from '../model/diagnosticScope';
import { NO_CLASS_TARGETS_MESSAGE } from '../workspace/analysisTargetCodes';
import { getProjectRootPaths } from '../workspace/projectDiscovery';
import { isPathInsideOrEqual, samePath } from '../workspace/pathIdentity';
import {
  resolveFileAnalysisTargetDetailed,
  resolveProjectAnalysisTargetDetailed,
} from '../workspace/analysisTargetResolver';
import { createAnalysisFailureOutcome } from './analysisExecution';

/** Resolve selections once; settings and result scopes travel with the plan. */
export async function planAnalysis(
  config: Pick<Config, 'getAnalysisSettings'>,
  run: AnalysisRun,
  token?: CancellationToken,
): Promise<AnalysisPlan> {
  const selections: readonly AnalysisSelection[] =
    run.kind === 'workspace'
      ? run.projects.map((resource) => ({ kind: 'project', resource }))
      : [run];
  const workspaceFolder = run.kind === 'workspace' ? run.workspaceFolder : undefined;
  const includeBaselineXml = run.options?.includeBaselineXml === true;
  const settings = selections.map(({ resource, kind }) =>
    structuredClone(config.getAnalysisSettings(resource, kind)),
  );
  const units: PlannedAnalysisUnit[] = [];
  const problems: Array<AnalysisPlan['problems'][number]> = [];
  const resolutionIssues: Array<AnalysisPlan['resolutionIssues'][number]> = [];
  for (const [selectionIndex, selection] of selections.entries()) {
    if (token?.isCancellationRequested) break;
    const { resource } = selection;
    try {
      const result = await resolveSelection(selection, workspaceFolder, token);
      resolutionIssues.push(...result.issues);
      if (token?.isCancellationRequested) {
        problems.push({
          selectionIndex,
          resource,
          outcome: createAnalysisFailureOutcome(
            resource.fsPath,
            'ANALYSIS_CANCELLED',
            'Analysis cancelled',
          ),
        });
        break;
      }
      if (result.resolution.status !== 'ok') {
        const { errorCode, reason } = result.resolution;
        let message = result.resolution.message;
        if (reason === 'test-only') {
          message = l10n.t(
            'Only test sources are registered. Project analysis skips test sources.',
          );
        } else if (reason === 'no-usable-output') {
          message = l10n.t(message);
        }
        problems.push({
          selectionIndex,
          resource,
          outcome: {
            findings: [],
            targetPath: resource.fsPath,
            failure: {
              kind: 'target',
              level: 'warn',
              code: errorCode,
              message,
              skipReason: reason,
            },
          },
        });
        continue;
      }
      const {
        unit,
        diagnosticScope: targetScope,
        isJavaSourceDirectory,
      } = result.resolution.target;
      let diagnosticScope = targetScope;
      if (run.kind === 'project') {
        diagnosticScope = await resolveProjectDiagnosticScope(resource, unit, targetScope, token);
      } else if (run.kind === 'workspace') {
        // Workspace diagnostics are refreshed together after analysis.
        diagnosticScope = undefined;
      }
      let skipIfNoClassTargetsMessage: string | undefined;
      if (selection.kind === 'project' || isJavaSourceDirectory) {
        skipIfNoClassTargetsMessage = NO_CLASS_TARGETS_MESSAGE;
      } else if (unit.inputs[0]?.kind === 'compilation-unit') {
        skipIfNoClassTargetsMessage = l10n.t(
          'SpotBugs could not verify the compiled classes for this file. Save the file and rebuild the project with the Java extension.',
        );
      }
      units.push({
        ...unit,
        selectionIndex,
        skipIfNoClassTargetsMessage,
        resource,
        settings: settings[selectionIndex],
        inputs: unit.inputs.map((input) => ({
          ...input,
          checkMissingOutputs: selection.kind === 'project' && input.kind === 'source',
        })),
        diagnosticScope,
        options: {
          ...unit.options,
          includeBaselineXml,
          includeAnalyzedClassNames:
            diagnosticScope?.kind === 'folder' && !!diagnosticScope.folderOwner,
        },
      });
    } catch (error) {
      if (token?.isCancellationRequested) {
        problems.push({
          selectionIndex,
          resource,
          outcome: createAnalysisFailureOutcome(
            resource.fsPath,
            'ANALYSIS_CANCELLED',
            'Analysis cancelled',
          ),
        });
        break;
      }
      problems.push({
        selectionIndex,
        resource,
        outcome: createAnalysisFailureOutcome(
          resource.fsPath,
          'ANALYSIS_FAILED',
          error instanceof Error ? error.message : String(error),
        ),
      });
    }
  }
  return {
    units,
    problems,
    resolutionIssues,
    cancelled: token?.isCancellationRequested === true,
  };
}

function resolveSelection(
  { kind, resource }: AnalysisSelection,
  workspaceFolder: Uri | undefined,
  token?: CancellationToken,
) {
  if (kind === 'project') {
    return resolveProjectAnalysisTargetDetailed(resource, workspaceFolder ?? resource, token);
  }
  return resolveFileAnalysisTargetDetailed(
    resource,
    token,
    kind === 'artifact' ? 'artifact' : undefined,
  );
}

async function resolveProjectDiagnosticScope(
  projectUri: Uri,
  unit: AnalysisExecutionUnit,
  targetScope: DiagnosticUpdateScope | undefined,
  token?: CancellationToken,
): Promise<ProjectDiagnosticScope> {
  const projectRoots = await getProjectRootPaths({ includeWorkspaceFallback: false, token });
  if (token?.isCancellationRequested) throw new Error('Analysis cancelled');

  const projectPath = projectUri.fsPath;
  const isKnownProject = projectRoots.some((root) => samePath(root, projectPath));
  if (isKnownProject && targetScope?.kind === 'project-output') return targetScope;

  const targetSourceRoots = isKnownProject ? (unit.targetSourceRoots ?? []) : [];
  return {
    kind: 'source-roots',
    projectUri,
    externalRoots: getExternalDiagnosticRoots(projectPath, targetSourceRoots, unit.inputs),
    uris: targetSourceRoots
      .filter((root) => isPathInsideOrEqual(projectPath, root))
      .map((root) => Uri.file(root)),
    excludedUris: projectRoots
      .filter((root) => !samePath(root, projectPath) && isPathInsideOrEqual(projectPath, root))
      .map((root) => Uri.file(root)),
  };
}

function getExternalDiagnosticRoots(
  projectPath: string,
  targetSourceRoots: readonly string[],
  inputs: AnalysisExecutionUnit['inputs'],
): ProjectDiagnosticScope['externalRoots'] {
  const sourceInputs = inputs.filter((input) => input.kind === 'source');
  if (!targetSourceRoots.length || !sourceInputs.length) return undefined;

  return [
    ...targetSourceRoots.map((path) => ({ path })),
    ...sourceInputs.map(({ path, nestedSourceRoots }) => ({ path, nestedSourceRoots })),
  ].filter((root) => !isPathInsideOrEqual(projectPath, root.path));
}
