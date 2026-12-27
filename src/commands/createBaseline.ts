import { commands, l10n, Uri, window, workspace } from 'vscode';
import { realpath } from 'fs/promises';
import * as path from 'path';
import { SpotBugsCommands } from '../constants/commands';
import { SETTINGS_SECTION, settingKeys } from '../constants/settings';
import type { AnalysisReportRun } from '../model/analysisReport';
import { absolutePathKey, isPathInsideOrEqual, samePath } from '../workspace/pathIdentity';
import { getWorkspaceFolderUris } from '../workspace/workspaceRoots';
import { planBaselineFiles, writeBaselineFiles } from '../services/baselineManager';
import { planPathAdditions, updateProjectBaselines } from '../services/pathSetting';
import type { SpotBugsTreeDataProvider } from '../ui/spotbugsTreeDataProvider';

let baselineCreationInFlight = false;

function matchesWorkspace(folders: readonly Uri[]): boolean {
  const current = new Set(getWorkspaceFolderUris().map((uri) => uri.toString()));
  return (
    current.size > 0 &&
    current.size === folders.length &&
    folders.every((uri) => current.has(uri.toString()))
  );
}

async function resolveProjectRoot(project: Uri): Promise<string | undefined> {
  const folder = workspace.getWorkspaceFolder(project)?.uri;
  if (project.scheme !== 'file' || folder?.scheme !== 'file') return undefined;
  const root = await realpath(project.fsPath);
  return isPathInsideOrEqual(await realpath(folder.fsPath), root) ? root : undefined;
}

async function projectRootsMatch(roots: ReadonlyMap<Uri, string>): Promise<boolean> {
  for (const [project, expected] of roots) {
    const current = await resolveProjectRoot(project);
    if (!current || !samePath(current, expected)) return false;
  }
  return true;
}

async function planWorkspaceBaselines(folders: readonly Uri[], runs: readonly AnalysisReportRun[]) {
  const multiRoot = folders.length > 1;
  const groups = new Map<string, { project: Uri; xmls: string[] }>();
  for (const run of runs) {
    if (!run.findings.length) continue;
    const project = multiRoot ? Uri.parse(run.projectUri) : folders[0];
    const key = absolutePathKey(project.fsPath);
    let group = groups.get(key);
    if (!group) {
      group = { project, xmls: [] };
      groups.set(key, group);
    }
    group.xmls.push(run.baselineXml!);
  }

  const dirtyPaths = workspace.textDocuments
    .filter(
      ({ isDirty, uri }) =>
        isDirty &&
        folders.some(
          (folder) => folder.scheme === uri.scheme && folder.authority === uri.authority,
        ),
    )
    .map((document) => document.uri.fsPath);
  const plans = [];
  const projectRoots = new Map<Uri, string>();
  for (const { project, xmls } of groups.values()) {
    if (multiRoot) {
      const root = await resolveProjectRoot(project);
      if (!root) {
        throw new Error(
          l10n.t('The project is outside the current workspace: {0}', project.toString()),
        );
      }
      projectRoots.set(project, root);
    }
    plans.push(...(await planBaselineFiles(project.fsPath, xmls, dirtyPaths)));
  }
  return { plans, projectRoots };
}

async function registerBaselineFiles(folders: readonly Uri[], filePaths: string[]): Promise<void> {
  if (folders.length > 1) {
    await updateProjectBaselines((state) => {
      const plan = planPathAdditions(state, filePaths);
      return plan.additions.length ? plan.paths : undefined;
    });
    return;
  }

  const workspaceRoot = folders[0].fsPath;
  const configuration = workspace.getConfiguration(SETTINGS_SECTION);
  const rawPaths = configuration.get<unknown>(settingKeys.filtersExcludeBaselineBugsPaths);
  const paths = Array.isArray(rawPaths)
    ? rawPaths.filter((value): value is string => typeof value === 'string')
    : [];
  const configured = new Set(
    paths.map((value) => absolutePathKey(path.resolve(workspaceRoot, value.trim()))),
  );
  const additions = filePaths.filter((filePath) => !configured.has(absolutePathKey(filePath)));
  if (additions.length > 0) {
    await configuration.update(
      settingKeys.filtersExcludeBaselineBugsPaths,
      [...paths, ...additions.map((filePath) => path.relative(workspaceRoot, filePath))],
      false,
    );
  }
}

export async function createBaseline(provider: SpotBugsTreeDataProvider): Promise<void> {
  if (baselineCreationInFlight) {
    await window.showInformationMessage(
      l10n.t('SpotBugs baseline creation is already in progress.'),
    );
    return;
  }

  baselineCreationInFlight = true;
  let saved: { findingCount: number; filePaths: string[] };
  try {
    const runs = provider.getReportRuns();
    const findingCount = runs.reduce((count, run) => count + run.findings.length, 0);
    const scope = provider.getResultScope();
    if (
      scope?.kind !== 'workspace' ||
      !matchesWorkspace(scope.workspaceFolderUris) ||
      findingCount === 0 ||
      runs.some((run) => run.analysisStatus || run.analysisIncomplete || !run.baselineXml?.trim())
    ) {
      await window.showInformationMessage(
        l10n.t(
          'Run a complete SpotBugs workspace analysis with findings before creating a baseline.',
        ),
      );
      return;
    }

    const folders = scope.workspaceFolderUris;
    let filePaths: string[];
    try {
      const { plans, projectRoots } = await planWorkspaceBaselines(folders, runs);
      filePaths = plans.map((plan) => plan.filePath);
      const createLabel = l10n.t('Create Baseline');
      const detail =
        folders.length > 1
          ? l10n.t(
              'Findings: {0}\nThese absolute paths will be saved in workspace settings. Each baseline applies only to its project during project and workspace analysis.\n{1}\nExisting baseline files will remain configured.',
              findingCount,
              filePaths.join('\n'),
            )
          : l10n.t(
              'Findings: {0}\nBaseline file(s): {1}\nExisting baseline files will remain configured.',
              findingCount,
              filePaths.map((filePath) => path.basename(filePath)).join(', '),
            );
      if (
        (await window.showWarningMessage(
          l10n.t('Create a SpotBugs baseline from the current workspace results?'),
          { modal: true, detail },
          createLabel,
        )) !== createLabel
      ) {
        return;
      }
      if (
        !(await projectRootsMatch(projectRoots)) ||
        provider.getResultScope() !== scope ||
        !matchesWorkspace(folders)
      ) {
        await window.showInformationMessage(
          l10n.t('The workspace or analysis results changed. Run workspace analysis again.'),
        );
        return;
      }
      await writeBaselineFiles(plans);
    } catch (error) {
      await window.showErrorMessage(formatBaselineError(error));
      return;
    }
    try {
      await registerBaselineFiles(folders, filePaths);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await window.showErrorMessage(
        l10n.t(
          'The baseline file(s) were created but could not be added to the workspace settings: {0}',
          message,
        ),
      );
      return;
    }

    saved = { findingCount, filePaths };
  } finally {
    baselineCreationInFlight = false;
  }

  const runLabel = l10n.t('Run Analysis');
  if (
    (await window.showInformationMessage(
      l10n.t(
        'Created a SpotBugs baseline for {0} finding(s) in {1} file(s).',
        saved.findingCount,
        saved.filePaths.length,
      ),
      runLabel,
    )) === runLabel
  ) {
    await commands.executeCommand(SpotBugsCommands.ANALYZE_WORKSPACE);
  }
}

function formatBaselineError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return l10n.t('Could not create the SpotBugs baseline: {0}', message);
}
