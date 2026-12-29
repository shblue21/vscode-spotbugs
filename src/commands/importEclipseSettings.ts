import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import {
  type CancellationToken,
  l10n,
  ProgressLocation,
  type QuickPickItem,
  window,
  workspace,
  type WorkspaceConfiguration,
} from 'vscode';
import { SETTINGS_SECTION, settingKeys } from '../constants/settings';
import { Logger } from '../core/logger';
import { type EclipseSettings, readEclipseSettings } from '../lsp/javaLsGateway';
import { createPathSettingState, planPathAdditions } from '../services/pathSetting';
import { uniquePaths } from '../workspace/pathIdentity';
import { getWorkspaceFolderUris } from '../workspace/workspaceRoots';
import { javaProjectItems } from './analysis';

interface SettingChange extends QuickPickItem {
  key: string;
  current: { source: 'workspace' | 'user' | 'default'; value: unknown };
  next: string | number | string[];
}

function readCurrentSetting(config: WorkspaceConfiguration, key: string): SettingChange['current'] {
  const inspected = config.inspect(key);
  if (inspected?.workspaceValue !== undefined) {
    return { source: 'workspace', value: inspected.workspaceValue };
  }
  if (inspected?.globalValue !== undefined) {
    return { source: 'user', value: inspected.globalValue };
  }
  return { source: 'default', value: config.get(key) };
}

async function selectProject(token: CancellationToken): Promise<string | undefined> {
  const files = await workspace.findFiles(
    '**/{.settings/edu.umd.cs.findbugs.core.prefs,.fbprefs}',
    '**/{.git,.gradle,node_modules,build,target}/**',
    undefined,
    token,
  );
  if (token.isCancellationRequested) return undefined;
  const projects = uniquePaths(
    files.map(({ fsPath }) =>
      path.basename(fsPath) === '.fbprefs'
        ? path.dirname(fsPath)
        : path.dirname(path.dirname(fsPath)),
    ),
  );
  if (!projects.length) {
    void window.showInformationMessage(
      l10n.t('No Eclipse SpotBugs or FindBugs project settings were found.'),
    );
    return undefined;
  }
  if (projects.length === 1) return projects[0];
  const selected = await window.showQuickPick(
    javaProjectItems(projects.sort()),
    {
      placeHolder: l10n.t('Select a project to import Eclipse settings from'),
      matchOnDescription: true,
    },
    token,
  );
  return selected?.uri.fsPath;
}

function workspaceRootPaths(): string[] {
  return getWorkspaceFolderUris().map((folder) => folder.fsPath);
}

function planChanges(settings: EclipseSettings, roots: readonly string[]): SettingChange[] {
  const config = workspace.getConfiguration(SETTINGS_SECTION);
  const changes: SettingChange[] = [];
  for (const [key, next] of [
    [settingKeys.analysisEffort, settings.effort],
    [settingKeys.analysisMinimumConfidence, settings.minimumConfidence],
    [settingKeys.analysisPriorityThreshold, settings.priorityThreshold],
  ] as const) {
    if (next === undefined) continue;
    const current = readCurrentSetting(config, key);
    if (current.value === next) continue;
    changes.push({
      key,
      current,
      next,
      label: `${SETTINGS_SECTION}.${key}`,
      description: `${current.value} → ${next}`,
      picked: current.source === 'default',
    });
  }

  for (const [key, paths] of [
    [settingKeys.filtersIncludePaths, settings.includeFilterPaths],
    [settingKeys.filtersExcludePaths, settings.excludeFilterPaths],
    [settingKeys.filtersExcludeBaselineBugsPaths, settings.excludeBaselineBugsPaths],
  ] as const) {
    if (!paths?.length) continue;
    const current = readCurrentSetting(config, key);
    const existing = current.value;
    if (!Array.isArray(existing)) {
      throw new Error(l10n.t('Expected an array in spotbugs.{0}.', key));
    }
    const state = createPathSettingState({ workspaceValue: existing }, roots);
    const { additions } = planPathAdditions(state, paths);
    if (!additions.length) continue;
    // A workspace array replaces the entire inherited list, so copying user paths requires opt-in.
    const copiesUserPaths = current.source === 'user' && existing.length > 0;
    changes.push({
      key,
      current,
      next: [...existing, ...additions],
      label: `${SETTINGS_SECTION}.${key}`,
      description: copiesUserPaths
        ? l10n.t('Also copy from User settings — {0}', existing.join(', '))
        : undefined,
      detail: l10n.t('Add {0}', additions.join(', ')),
      picked: !copiesUserPaths,
    });
  }
  return changes;
}

async function selectChanges(
  settings: EclipseSettings,
  roots: readonly string[],
): Promise<SettingChange[] | undefined> {
  const { sourcePath, skipped } = settings;
  if (skipped.some(({ reason }) => reason === 'projectSettingsDisabled')) {
    void window.showInformationMessage(
      l10n.t('Eclipse project settings are disabled for {0}.', sourcePath),
    );
    return;
  }
  if (skipped.length) {
    Logger.log([sourcePath, ...skipped.map(({ key, reason }) => `${key} (${reason})`)].join('\n'));
  }
  const notice = skipped.length
    ? l10n.t('{0} entries skipped. See the SpotBugs output for details.', skipped.length)
    : '';
  const changes = planChanges(settings, roots);
  if (!changes.length) {
    void window.showInformationMessage(
      [l10n.t('No changes to import from {0}.', sourcePath), notice].filter(Boolean).join(' '),
    );
    return;
  }
  return window.showQuickPick(changes, {
    title: l10n.t('Import into workspace settings from {0}', sourcePath),
    placeHolder: [l10n.t('Select changes to apply to the entire workspace.'), notice]
      .filter(Boolean)
      .join(' '),
    canPickMany: true,
    ignoreFocusOut: true,
  });
}

export async function importEclipseSettings(): Promise<void> {
  const roots = workspaceRootPaths();
  if (!roots.length) {
    void window.showInformationMessage(l10n.t('Open a workspace to import Eclipse settings.'));
    return;
  }
  let applied = 0;
  try {
    const settings = await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: l10n.t('Reading Eclipse SpotBugs settings…'),
        cancellable: true,
      },
      async (_, token) => {
        try {
          const project = await selectProject(token);
          if (!project || token.isCancellationRequested) return;
          return await readEclipseSettings(project, token);
        } catch (error) {
          if (!token.isCancellationRequested) throw error;
        }
      },
    );
    if (!settings) return;

    const selected = await selectChanges(settings, roots);
    if (!selected?.length) return;

    const config = workspace.getConfiguration(SETTINGS_SECTION);
    const changedMessage = l10n.t('Workspace settings changed. Review the import again.');
    if (
      !isDeepStrictEqual(roots, workspaceRootPaths()) ||
      selected.some(
        ({ key, current }) => !isDeepStrictEqual(current, readCurrentSetting(config, key)),
      )
    ) {
      void window.showWarningMessage(changedMessage);
      return;
    }
    for (const { key, current, next } of selected) {
      // Each awaited write can leave the previous configuration snapshot stale.
      const latest = workspace.getConfiguration(SETTINGS_SECTION);
      if (!isDeepStrictEqual(current, readCurrentSetting(latest, key))) {
        throw new Error(changedMessage);
      }
      await latest.update(key, next, false);
      applied++;
    }
    void window.showInformationMessage(
      l10n.t('Imported {0} SpotBugs workspace settings.', applied),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void window.showErrorMessage(
      applied
        ? l10n.t('Import stopped after updating {0} workspace settings. {1}', applied, message)
        : l10n.t('Could not import Eclipse settings. {0}', message),
    );
  }
}
