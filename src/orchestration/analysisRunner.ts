import { commands, l10n, ProgressLocation, window } from 'vscode';
import { SpotBugsCommands } from '../constants/commands';
import type { AnalysisSelection } from '../model/analysisPlan';
import type { Config } from '../core/config';
import { Logger } from '../core/logger';
import { type Notifier, defaultNotifier } from '../core/notifier';
import {
  analyzeFileDetailed,
  analyzeWorkspaceFromProjectsDetailed,
} from '../services/analysisService';
import type { SpotBugsDiagnosticsManager } from '../services/diagnosticsManager';
import { buildWorkspaceAuto } from '../services/workspaceBuildService';
import type { SpotBugsTreeDataProvider } from '../ui/spotbugsTreeDataProvider';
import { getWorkspaceProjectDiscovery } from '../workspace/projectDiscovery';
import { getPrimaryWorkspaceFolder } from '../workspace/workspaceRoots';
import * as analysisRunSession from './analysisRunSession';
import type { AnalysisRunCoordinator, AnalysisRunLease } from './analysisRunCoordinator';

interface RunResourceAnalysisArgs {
  config: Config;
  tree: SpotBugsTreeDataProvider;
  diagnostics: SpotBugsDiagnosticsManager;
  selection: AnalysisSelection;
  lease: AnalysisRunLease;
  notifier?: Notifier;
}

interface RunWorkspaceAnalysisArgs {
  config: Config;
  tree: SpotBugsTreeDataProvider;
  diagnostics: SpotBugsDiagnosticsManager;
  coordinator: AnalysisRunCoordinator;
  notifier?: Notifier;
}

export async function runResourceAnalysis(args: RunResourceAnalysisArgs): Promise<void> {
  const { selection, lease } = args;
  const notifier = args.notifier ?? defaultNotifier;
  const startedAtMs = Date.now();
  const command = {
    source: SpotBugsCommands.ANALYZE_SOURCE,
    artifact: SpotBugsCommands.ANALYZE_ARTIFACTS,
    project: SpotBugsCommands.ANALYZE_PROJECT,
  }[selection.kind];
  Logger.log(`Command ${command} triggered.`);

  if (!lease.isCurrent()) return;
  await focusSpotbugsTree();
  if (!lease.isCurrent()) return;

  await analysisRunSession.runFileAnalysisSession({
    config: args.config,
    tree: args.tree,
    diagnostics: args.diagnostics,
    notifier,
    uri: selection.resource,
    analysisKind: selection.kind,
    startedAtMs,
    lease,
    dependencies: createAnalysisSessionDependencies(),
  });
}

export async function runWorkspaceAnalysis(args: RunWorkspaceAnalysisArgs): Promise<void> {
  Logger.log(`Command ${SpotBugsCommands.ANALYZE_WORKSPACE} triggered.`);
  const lease = args.coordinator.begin();
  await focusSpotbugsTree();
  if (!lease.isCurrent()) {
    return;
  }
  const notifier = args.notifier ?? defaultNotifier;
  const dependencies = createAnalysisSessionDependencies();

  await analysisRunSession.runWorkspaceAnalysisSession({
    config: args.config,
    tree: args.tree,
    diagnostics: args.diagnostics,
    notifier,
    lease,
    runWithProgress: (task) =>
      Promise.resolve(
        window.withProgress(
          {
            location: ProgressLocation.Notification,
            title: l10n.t('SpotBugs: Analyzing workspace'),
            cancellable: true,
          },
          async (progress, token) => {
            const cancellationRegistration = token.onCancellationRequested(() => lease.cancel());
            try {
              if (token.isCancellationRequested) {
                lease.cancel();
              }
              await task(progress, lease.token ?? token);
            } finally {
              cancellationRegistration.dispose();
            }
          },
        ),
      ),
    dependencies,
  });
}

function createAnalysisSessionDependencies(): analysisRunSession.AnalysisSessionDependencies {
  return {
    analyzeFileDetailed,
    analyzeWorkspaceFromProjectsDetailed,
    buildWorkspaceAuto,
    getPrimaryWorkspaceFolder,
    getWorkspaceProjectDiscovery,
    logger: Logger,
    now: () => Date.now(),
  };
}

async function focusSpotbugsTree(): Promise<void> {
  await commands.executeCommand('spotbugs-view.focus');
}
