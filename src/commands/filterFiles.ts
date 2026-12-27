import { l10n, Uri, window, workspace } from 'vscode';
import * as path from 'path';
import { SETTINGS_SECTION, settingKeys } from '../constants/settings';
import { formatAnalysisErrors } from '../model/analysisErrors';
import type { AnalysisError } from '../model/analysisProtocol';
import type { FilterFileCommandTarget, FilterKind } from '../model/filterFiles';
import { validateFilterFiles } from '../services/filterFileValidation';
import {
  type PathSettingState,
  planPathAdditions,
  planFilterPathRemoval,
  readPathSetting,
  updateProjectBaselines,
} from '../services/pathSetting';

export interface FilterConfigurationDeps {
  selectFilterKind(): Thenable<FilterKind | undefined>;
  selectFilterFiles(kind: FilterKind): Thenable<readonly Uri[] | undefined>;
  readConfiguration(kind: FilterKind): PathSettingState;
  writeConfiguration(
    kind: FilterKind,
    paths: string[],
    target: PathSettingState['target'],
  ): Promise<void>;
  validateFilterFiles(kind: FilterKind, paths: string[]): Promise<AnalysisError | undefined>;
}

const FILTER_CONFIGURATION: Record<FilterKind, string> = {
  include: settingKeys.filtersIncludePaths,
  exclude: settingKeys.filtersExcludePaths,
  baseline: settingKeys.filtersExcludeBaselineBugsPaths,
};

export async function addFilterFiles(
  target?: FilterFileCommandTarget,
  deps: FilterConfigurationDeps = defaultFilterConfigurationDeps(),
): Promise<void> {
  const kind = target?.filterKind ?? (await deps.selectFilterKind());
  if (!kind || kind === 'projectBaseline') {
    return;
  }

  const selected = await deps.selectFilterFiles(kind);
  if (!selected?.length) {
    return;
  }

  const selectedPaths = selected.map((uri) => path.resolve(uri.fsPath));
  const nonXmlPath = selectedPaths.find((selectedPath) => !/\.xml$/i.test(selectedPath));
  if (nonXmlPath) {
    await window.showErrorMessage(
      l10n.t(
        'Could not add SpotBugs filter files: {0} is not an XML file.',
        path.basename(nonXmlPath),
      ),
    );
    return;
  }

  const validationError = await deps.validateFilterFiles(kind, selectedPaths);
  if (validationError) {
    await window.showErrorMessage(
      l10n.t('Could not add SpotBugs filter files: {0}', formatAnalysisErrors([validationError])),
    );
    return;
  }

  const state = deps.readConfiguration(kind);
  const plan = planPathAdditions(state, selectedPaths);

  if (plan.additions.length === 0) {
    await window.showInformationMessage(
      l10n.t('The selected SpotBugs filter files are already configured.'),
    );
    return;
  }

  await deps.writeConfiguration(kind, plan.paths, state.target);
  await window.showInformationMessage(
    l10n.t(
      'Added {0} SpotBugs filter file(s) to {1} settings.',
      plan.additions.length,
      state.target === 'workspace' ? l10n.t('Workspace') : l10n.t('User'),
    ),
  );
}

export async function removeFilterFile(
  target: FilterFileCommandTarget | undefined,
  deps: FilterConfigurationDeps = defaultFilterConfigurationDeps(),
): Promise<void> {
  if (!target?.filterKind || !target.filterPath) {
    await window.showInformationMessage(
      l10n.t('Select a filter file in the Filters view to remove it.'),
    );
    return;
  }

  const { filterKind, filterPath } = target;
  let removed: boolean;
  if (filterKind === 'projectBaseline') {
    removed = await updateProjectBaselines((state) => planFilterPathRemoval(state, filterPath));
  } else {
    const state = deps.readConfiguration(filterKind);
    const remainingPaths = planFilterPathRemoval(state, filterPath);
    if (remainingPaths) await deps.writeConfiguration(filterKind, remainingPaths, state.target);
    removed = !!remainingPaths;
  }
  if (!removed) {
    await window.showInformationMessage(
      l10n.t('The filter configuration changed. Refresh the Filters view and try again.'),
    );
    return;
  }

  await window.showInformationMessage(
    l10n.t('Removed SpotBugs filter file: {0}', path.basename(filterPath)),
  );
}

function defaultFilterConfigurationDeps(): FilterConfigurationDeps {
  const xmlFilesLabel = l10n.t('XML files');
  return {
    selectFilterKind: async () => {
      const selected = await window.showQuickPick(
        [
          { label: l10n.t('Include filter'), filterKind: 'include' as const },
          { label: l10n.t('Exclude filter'), filterKind: 'exclude' as const },
          { label: l10n.t('Baseline bugs'), filterKind: 'baseline' as const },
        ],
        { placeHolder: l10n.t('Select the SpotBugs filter type') },
      );
      return selected?.filterKind;
    },
    selectFilterFiles: () =>
      window.showOpenDialog({
        title: l10n.t('Select SpotBugs XML filter files'),
        openLabel: l10n.t('Add Filters'),
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: true,
        filters: { [xmlFilesLabel]: ['xml'] },
      }),
    readConfiguration: (kind) => readPathSetting(FILTER_CONFIGURATION[kind]),
    writeConfiguration: async (kind, paths, target) => {
      await workspace
        .getConfiguration(SETTINGS_SECTION)
        .update(FILTER_CONFIGURATION[kind], paths, target === 'global');
    },
    validateFilterFiles,
  };
}
