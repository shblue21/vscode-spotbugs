import { FileType, Uri, window, workspace, l10n, type CancellationToken } from 'vscode';
import * as path from 'path';
import { getJavaProjectRoots } from '../workspace/projectDiscovery';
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
  let lease: AnalysisRunLease | undefined;

  if (kind === 'project') {
    const pending = coordinator.prepareProjectSelection();
    try {
      if (!pending.canStart()) return;
      const projects = await getJavaProjectRoots(pending.token);
      if (!pending.canStart()) return;
      if (!projects?.length) {
        const message = projects
          ? l10n.t('No Java projects were found. Open a Java project and wait for it to load.')
          : l10n.t('Could not list Java projects. Check the Java language server and try again.');
        void window.showWarningMessage(message);
        return;
      }
      const selected = await selectJavaProject(
        projects,
        resource,
        l10n.t('Select a Java project to analyze'),
        pending.token,
      );
      if (!selected) return;
      target = selected;
      lease = pending.begin();
    } catch (error) {
      if (pending.token?.isCancellationRequested) return;
      throw error;
    } finally {
      pending.dispose();
    }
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
    target = resource;
    lease = pending.begin();
  }

  if (!lease?.isCurrent()) return;
  inspector.clear();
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
