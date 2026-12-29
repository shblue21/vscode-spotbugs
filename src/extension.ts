import {
  CancellationTokenSource,
  type ExtensionContext,
  languages,
  l10n,
  window,
  type Uri,
  workspace,
} from 'vscode';
import { SETTINGS_SECTION } from './constants/settings';
import { SpotBugsTreeDataProvider } from './ui/spotbugsTreeDataProvider';
import { PluginInventoryTreeDataProvider } from './ui/pluginInventoryTreeDataProvider';
import { FilterTreeDataProvider } from './ui/filterTreeDataProvider';
import { SpotBugsCommands } from './constants/commands';
import { getJavaExtension } from './core/utils';
import { analyzeResource, runWorkspaceAnalysis } from './commands/analysis';
import {
  createAnalysisEnvironmentInspector,
  ENVIRONMENT_SCHEME,
} from './commands/analysisEnvironment';
import { revealFindingSource } from './commands/navigation';
import { Config } from './core/config';
import { Logger } from './core/logger';
import { defaultNotifier } from './core/notifier';
import { selectFindingFilter } from './commands/filter';
import { exportHtmlReport, exportSarifReport } from './commands/export';
import { resetResults } from './commands/reset';
import { openSettings } from './commands/settings';
import { importEclipseSettings } from './commands/importEclipseSettings';
import {
  addPluginJars,
  configureDetectors,
  invalidatePluginInventoryRefresh,
  type PluginJarCommandTarget,
  removePluginJar,
  setPluginEnabled,
  refreshPluginInventory,
} from './commands/pluginInventory';
import { addFilterFiles, removeFilterFile } from './commands/filterFiles';
import type { FilterFileCommandTarget, FilterPaths } from './model/filterFiles';
import {
  bindReportContext,
  clearResultsSearch,
  groupResultsBy,
  searchResults,
  sortResultsBy,
} from './commands/resultsExplorer';
import { resolveFindingCommandTarget } from './commands/findingCommandTarget';
import { suppressFindings } from './commands/suppressFindings';
import { suppressWithAnnotation } from './commands/suppressWithAnnotation';
import { importXmlReport } from './commands/importReport';
import { createBaseline } from './commands/createBaseline';
import {
  clearInspectorBeforeOperation,
  reconcileInspectorAfterOperation,
} from './commands/findingInspectorLifecycle';
import { SpotBugsDiagnosticsManager } from './services/diagnosticsManager';
import { SpotBugsDiagnosticCodeActionProvider } from './services/spotbugsDiagnosticCodeActionProvider';
import { AnalysisRunCoordinator } from './orchestration/analysisRunCoordinator';
import { FindingDescriptionPanel } from './ui/findingDescriptionPanel';
import { bindFindingInspectorToTree } from './ui/findingInspectorController';
import { FindingInspectorState } from './ui/findingInspectorState';
import {
  FINDING_INSPECTOR_VIEW_ID,
  FindingInspectorViewProvider,
} from './ui/findingInspectorViewProvider';
import {
  dispose as disposeTelemetryWrapper,
  initializeFromJsonFile,
  instrumentOperation,
  instrumentOperationAsVsCodeCommand,
} from 'vscode-extension-telemetry-wrapper';

export async function activate(context: ExtensionContext) {
  await initializeFromJsonFile(context.asAbsolutePath('./package.json'), {
    firstParty: true,
  });
  await instrumentOperation('activation', doActivate)(context);
}

export async function deactivate(): Promise<void> {
  await disposeTelemetryWrapper();
}

async function doActivate(_operationId: string, context: ExtensionContext): Promise<void> {
  Logger.initialize();
  Logger.log('SpotBugs extension is now active.');

  try {
    await getJavaExtension();

    const config = new Config(context);
    const environmentInspector = createAnalysisEnvironmentInspector(config);

    const findingInspectorState = new FindingInspectorState();
    const spotbugsTreeDataProvider = new SpotBugsTreeDataProvider(() =>
      findingInspectorState.clear(),
    );
    const filterTreeDataProvider = new FilterTreeDataProvider(filterPaths(config));
    const pluginInventoryTreeDataProvider = new PluginInventoryTreeDataProvider();
    const diagnosticsManager = new SpotBugsDiagnosticsManager();
    const analysisRunCoordinator = new AnalysisRunCoordinator(() => new CancellationTokenSource());
    const findingDescriptionPanel = new FindingDescriptionPanel();
    const findingInspectorViewProvider = new FindingInspectorViewProvider(findingInspectorState);
    const diagnosticCodeActionProvider = new SpotBugsDiagnosticCodeActionProvider(
      diagnosticsManager,
    );
    const reconcileInspector = (operation: () => Promise<void>) =>
      reconcileInspectorAfterOperation(findingInspectorState, operation, () =>
        spotbugsTreeDataProvider.getAllFindings(),
      );

    const spotbugsTreeView = window.createTreeView('spotbugs-view', {
      treeDataProvider: spotbugsTreeDataProvider,
    });
    const filterTreeView = window.createTreeView('spotbugs-filters-view', {
      treeDataProvider: filterTreeDataProvider,
    });
    const pluginInventoryTreeView = window.createTreeView('spotbugs-plugins-view', {
      treeDataProvider: pluginInventoryTreeDataProvider,
    });

    async function updatePlugins(update: () => Promise<boolean>): Promise<void> {
      let changed = false;
      try {
        changed = await update();
      } catch (error) {
        changed = true; // Re-read settings after an update error.
        defaultNotifier.error(
          l10n.t(
            'Could not update SpotBugs plugins: {0}',
            error instanceof Error ? error.message : String(error),
          ),
        );
        throw error;
      } finally {
        if (changed) {
          config.init();
          void refreshPluginInventory(config, pluginInventoryTreeDataProvider);
        }
      }
    }

    context.subscriptions.push(
      spotbugsTreeView,
      bindReportContext(spotbugsTreeDataProvider, spotbugsTreeView),
      filterTreeView,
      pluginInventoryTreeView,
      diagnosticsManager,
      analysisRunCoordinator,
      findingDescriptionPanel,
      findingInspectorState,
      findingInspectorViewProvider,
      window.registerWebviewViewProvider(FINDING_INSPECTOR_VIEW_ID, findingInspectorViewProvider),
      bindFindingInspectorToTree(spotbugsTreeView, findingInspectorState, {
        isVisibleFinding: (finding) => spotbugsTreeDataProvider.hasVisibleFinding(finding),
        revealSourceOnSelection: () => config.revealSourceOnSelection,
        revealFindingSource,
      }),
      languages.registerCodeActionsProvider({ language: 'java' }, diagnosticCodeActionProvider, {
        providedCodeActionKinds: SpotBugsDiagnosticCodeActionProvider.providedCodeActionKinds,
      }),
      // Refresh cached configuration on settings change
      workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(SETTINGS_SECTION)) {
          Logger.log('SpotBugs configuration changed; reinitializing.');
          config.init();
          filterTreeDataProvider.update(filterPaths(config));
          if (
            e.affectsConfiguration(`${SETTINGS_SECTION}.plugins`) ||
            e.affectsConfiguration(`${SETTINGS_SECTION}.analysis.detectors`)
          ) {
            invalidatePluginInventoryRefresh();
            void refreshPluginInventory(config, pluginInventoryTreeDataProvider);
          }
        }
      }),

      environmentInspector,
      workspace.registerTextDocumentContentProvider(ENVIRONMENT_SCHEME, environmentInspector),
      workspace.onDidCloseTextDocument((document) => environmentInspector.close(document.uri)),
      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.INSPECT_ANALYSIS_ENVIRONMENT,
        environmentInspector.inspect,
      ),

      ...(
        [
          [SpotBugsCommands.ANALYZE_SOURCE, 'source'],
          [SpotBugsCommands.ANALYZE_ARTIFACTS, 'artifact'],
          [SpotBugsCommands.ANALYZE_PROJECT, 'project'],
        ] as const
      ).map(([command, kind]) =>
        instrumentOperationAsVsCodeCommand(command, (uri: Uri | undefined) =>
          analyzeResource({
            config,
            tree: spotbugsTreeDataProvider,
            diagnostics: diagnosticsManager,
            inspector: findingInspectorState,
            coordinator: analysisRunCoordinator,
            kind,
            uri,
          }),
        ),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.IMPORT_XML_REPORT, () =>
        importXmlReport(spotbugsTreeDataProvider, analysisRunCoordinator),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.ANALYZE_WORKSPACE, () =>
        clearInspectorBeforeOperation(findingInspectorState, () =>
          runWorkspaceAnalysis(
            config,
            spotbugsTreeDataProvider,
            diagnosticsManager,
            analysisRunCoordinator,
          ),
        ),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.REVEAL_FINDING_SOURCE, async (bug) => {
        const target = await resolveFindingCommandTarget(bug, findingInspectorState, 'go to code');
        if (!target) {
          return;
        }
        await revealFindingSource(target);
      }),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.OPEN_FINDING_DETAILS, async (bug) => {
        const target = await resolveFindingCommandTarget(
          bug,
          findingInspectorState,
          'open details',
        );
        if (!target) {
          return;
        }
        findingDescriptionPanel.show(target);
      }),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.SUPPRESS_FINDINGS, (item: unknown) =>
        suppressFindings(spotbugsTreeDataProvider, item),
      ),
      instrumentOperationAsVsCodeCommand(SpotBugsCommands.SUPPRESS_WITH_ANNOTATION, (target) =>
        suppressWithAnnotation(diagnosticsManager, target),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.CREATE_BASELINE, () =>
        createBaseline(spotbugsTreeDataProvider),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.FILTER_RESULTS, () =>
        reconcileInspector(() => selectFindingFilter(spotbugsTreeDataProvider)),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.SEARCH_RESULTS, () =>
        reconcileInspector(() => searchResults(spotbugsTreeDataProvider)),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.CLEAR_SEARCH, () =>
        reconcileInspector(() => clearResultsSearch(spotbugsTreeDataProvider)),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.GROUP_RESULTS_BY, () =>
        reconcileInspector(() => groupResultsBy(spotbugsTreeDataProvider)),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.SORT_RESULTS_BY, () =>
        reconcileInspector(() => sortResultsBy(spotbugsTreeDataProvider)),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.OPEN_SETTINGS, openSettings),
      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.IMPORT_ECLIPSE_SETTINGS,
        importEclipseSettings,
      ),

      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.REFRESH_PLUGIN_INVENTORY,
        (uri: Uri | undefined) =>
          refreshPluginInventory(config, pluginInventoryTreeDataProvider, uri),
      ),

      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.CONFIGURE_DETECTORS,
        (item: PluginJarCommandTarget | undefined) =>
          updatePlugins(() => configureDetectors(config, item)),
      ),
      instrumentOperationAsVsCodeCommand(SpotBugsCommands.ADD_PLUGIN_JARS, () =>
        updatePlugins(() => addPluginJars()),
      ),

      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.REMOVE_PLUGIN_JAR,
        (item: PluginJarCommandTarget | undefined) => updatePlugins(() => removePluginJar(item)),
      ),

      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.ENABLE_PLUGIN,
        (item: PluginJarCommandTarget | undefined) =>
          updatePlugins(() => setPluginEnabled(item, true)),
      ),
      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.DISABLE_PLUGIN,
        (item: PluginJarCommandTarget | undefined) =>
          updatePlugins(() => setPluginEnabled(item, false)),
      ),

      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.ADD_FILTER_FILES,
        (item: FilterFileCommandTarget | undefined) => addFilterFiles(item),
      ),

      instrumentOperationAsVsCodeCommand(
        SpotBugsCommands.REMOVE_FILTER_FILE,
        (item: FilterFileCommandTarget | undefined) => removeFilterFile(item),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.EXPORT_SARIF, (element?: unknown) =>
        exportSarifReport(spotbugsTreeDataProvider, element),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.EXPORT_HTML, (element?: unknown) =>
        exportHtmlReport(spotbugsTreeDataProvider, element),
      ),

      instrumentOperationAsVsCodeCommand(SpotBugsCommands.RESET_RESULTS, () =>
        clearInspectorBeforeOperation(findingInspectorState, () =>
          resetResults(spotbugsTreeDataProvider, diagnosticsManager, analysisRunCoordinator),
        ),
      ),
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    defaultNotifier.error(l10n.t('Failed to activate SpotBugs extension: {0}', errorMessage));
  }
}

function filterPaths(config: Config): FilterPaths {
  return {
    include: config.includeFilterPaths ?? [],
    exclude: config.excludeFilterPaths ?? [],
    baseline: config.excludeBaselineBugsPaths ?? [],
    projectBaseline: config.projectBaselinePaths,
  };
}
