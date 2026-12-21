import { FileType, Uri, window, workspace, l10n, type CancellationToken } from 'vscode';
import * as path from 'path';
import { getProjectRootPaths } from '../workspace/projectDiscovery';
import { isPathInsideOrEqual } from '../workspace/pathIdentity';
import type { Config } from '../core/config';
import type { SpotBugsDiagnosticsManager } from '../services/diagnosticsManager';
import type { SpotBugsTreeDataProvider } from '../ui/spotbugsTreeDataProvider';
import {
  runResourceAnalysis,
  runWorkspaceAnalysis as runWorkspaceAnalysisFlow,
} from '../orchestration/analysisRunner';
import type { AnalysisSelection } from '../model/analysisPlan';
import type { FindingInspectorState } from '../ui/findingInspectorState';
import { isBytecodeTarget } from '../workspace/outputResolver';
import type {
  AnalysisRunCoordinator,
  AnalysisRunLease,
} from '../orchestration/analysisRunCoordinator';

interface ResourceAnalysisCommand {
  config: Config;
  tree: SpotBugsTreeDataProvider;
  diagnostics: SpotBugsDiagnosticsManager;
  inspector: Pick<FindingInspectorState, 'clear'>;
  coordinator: AnalysisRunCoordinator;
  kind: AnalysisSelection['kind'];
  uri?: Uri;
}

async function supportsInput(kind: 'source' | 'artifact', resource: Uri): Promise<boolean> {
  if (resource.scheme !== 'file') return false;
  if (kind === 'source' && isBytecodeTarget(resource.fsPath)) return false;

  let type: FileType;
  try {
    type = (await workspace.fs.stat(resource)).type;
  } catch {
    return false;
  }
  if (type & FileType.Directory) return true;
  if (!(type & FileType.File)) return false;
  return kind === 'source'
    ? path.extname(resource.fsPath).toLowerCase() === '.java'
    : isBytecodeTarget(resource.fsPath);
}

export async function analyzeResource({
  config,
  tree,
  diagnostics,
  inspector,
  coordinator,
  kind,
  uri,
}: ResourceAnalysisCommand): Promise<void> {
  const resource = uri ?? window.activeTextEditor?.document.uri;
  let target: Uri;
  let lease: AnalysisRunLease;

  if (kind === 'project') {
    lease = coordinator.begin();
    if (!lease.isCurrent()) return;
    inspector.clear();
    const projects = await getProjectRootPaths({
      includeWorkspaceFallback: false,
      token: lease.token,
    });
    if (!lease.isCurrent()) return;
    const selected = await selectJavaProject(
      projects,
      resource,
      l10n.t('Select a Java project to analyze'),
    );
    if (!lease.isCurrent()) return;
    if (!selected) {
      tree.showAnalysisFailure(l10n.t('Analysis cancelled'), 'ANALYSIS_CANCELLED');
      return;
    }
    target = selected;
  } else {
    const pending = coordinator.prepare();
    if (!resource || !(await supportsInput(kind, resource))) {
      if (!pending.canStart()) return;
      if (!resource && kind === 'source') {
        void window.showErrorMessage(l10n.t('No Java file selected for SpotBugs analysis.'));
      } else {
        void window.showWarningMessage(
          kind === 'source'
            ? l10n.t('Select a Java source file or a folder.')
            : l10n.t('Select a class file, JAR, ZIP, or bytecode folder.'),
        );
      }
      return;
    }
    const accepted = pending.begin();
    if (!accepted?.isCurrent()) return;
    lease = accepted;
    target = resource;
    inspector.clear();
  }

  await runResourceAnalysis({
    config,
    tree,
    diagnostics,
    selection: { kind, resource: target },
    lease,
  });
}

export async function runWorkspaceAnalysis(
  config: Config,
  spotbugsTreeDataProvider: SpotBugsTreeDataProvider,
  diagnostics: SpotBugsDiagnosticsManager,
  coordinator: AnalysisRunCoordinator,
): Promise<void> {
  await runWorkspaceAnalysisFlow({
    config,
    tree: spotbugsTreeDataProvider,
    diagnostics,
    coordinator,
  });
}

export async function selectJavaProject(
  projects: readonly string[],
  resource: Uri | undefined,
  placeHolder: string,
  token?: CancellationToken,
): Promise<Uri | undefined> {
  const owner = resource
    ? projects
        .filter((root) => isPathInsideOrEqual(root, resource.fsPath))
        .sort((a, b) => b.length - a.length)[0]
    : undefined;
  if (owner) return Uri.file(owner);

  const selected = await window.showQuickPick(javaProjectItems(projects), { placeHolder }, token);
  return selected?.uri;
}

export function javaProjectItems(projects: readonly string[]) {
  return projects.map((root) => ({
    label: path.basename(root),
    description: root,
    uri: Uri.file(root),
  }));
}
