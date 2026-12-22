import { l10n, window, workspace, Uri } from 'vscode';
import { SpotBugsTreeDataProvider } from '../ui/spotbugsTreeDataProvider';
import { buildNativeSarifLog } from '../services/nativeSarifExporter';
import { Logger } from '../core/logger';
import * as path from 'path';
import type { AnalysisReportRun } from '../model/analysisReport';
import type { AnalysisResultScope } from '../model/analysisResultScope';
import { findContainingRoot, samePath } from '../workspace/pathIdentity';
import { resolveSpotBugsSelection } from '../ui/selection';
import { buildSpotBugsHtmlReport, scopeAnalysisReportRuns } from '../services/htmlExporter';

export async function exportSarifReport(
  provider: SpotBugsTreeDataProvider,
  element: unknown,
): Promise<void> {
  const scope = provider.getResultScope();
  if (scope?.kind === 'imported') {
    await window.showInformationMessage(
      l10n.t('SARIF export is unavailable for imported XML reports.'),
    );
    return;
  }
  const findings = resolveSpotBugsSelection(provider, element);
  const reportRuns = provider.getReportRuns();
  if (findings.length === 0) {
    if (
      element !== undefined ||
      provider.getCachedFindings().length > 0 ||
      !reportRuns.some((run) => !run.analysisStatus)
    ) {
      await window.showInformationMessage(l10n.t('No SpotBugs findings available to export.'));
      return;
    }
  }

  let sarifLog;
  try {
    sarifLog = buildNativeSarifLog(reportRuns, findings, element === undefined);
  } catch (error) {
    Logger.error('Native SpotBugs SARIF is unavailable', error);
    await window.showErrorMessage(
      l10n.t(
        'Native SpotBugs SARIF is unavailable. Reload the Java language server and run the analysis again.',
      ),
    );
    return;
  }

  // Scope the save location only. Native SARIF needs the original finding indices.
  const selectedRuns =
    scope?.kind === 'workspace'
      ? scopeAnalysisReportRuns(reportRuns, findings, element === undefined)
      : reportRuns;
  const saveUri = await window.showSaveDialog({
    defaultUri: createDefaultSaveUri('sarif', scope, selectedRuns),
    filters: { sarif: ['sarif', 'json'] },
    saveLabel: l10n.t('Export SARIF'),
  });
  if (!saveUri) {
    return;
  }

  try {
    const sarifJson = JSON.stringify(sarifLog, null, 2);
    await workspace.fs.writeFile(saveUri, Buffer.from(sarifJson, 'utf8'));
    Logger.log(
      `SpotBugs SARIF export completed (${findings.length} findings) -> ${saveUri.fsPath}`,
    );
    await window.showInformationMessage(
      findings.length === 1
        ? l10n.t('SpotBugs exported {0} finding to {1}', findings.length, saveUri.fsPath)
        : l10n.t('SpotBugs exported {0} findings to {1}', findings.length, saveUri.fsPath),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    Logger.error('Failed to export SARIF report', error);
    await window.showErrorMessage(l10n.t('Failed to export SpotBugs SARIF: {0}', message));
  }
}

export async function exportHtmlReport(
  provider: SpotBugsTreeDataProvider,
  element: unknown,
): Promise<void> {
  const findings = resolveSpotBugsSelection(provider, element);
  const reportRuns = provider.getReportRuns();
  const selectedRuns =
    findings.length === 0
      ? reportRuns
      : scopeAnalysisReportRuns(reportRuns, findings, element === undefined);

  if (findings.length === 0) {
    if (provider.getCachedFindings().length > 0 || !reportRuns.some((run) => !run.analysisStatus)) {
      await window.showInformationMessage(l10n.t('No SpotBugs findings available to export.'));
      return;
    }
  } else if (selectedRuns.length === 0) {
    await window.showInformationMessage(l10n.t('No SpotBugs findings available to export.'));
    return;
  }

  const saveUri = await window.showSaveDialog({
    defaultUri: createDefaultSaveUri('html', provider.getResultScope(), selectedRuns),
    filters: { html: ['html', 'htm'] },
    saveLabel: l10n.t('Export HTML'),
  });
  if (!saveUri) {
    return;
  }

  try {
    const html = buildSpotBugsHtmlReport(selectedRuns);
    await workspace.fs.writeFile(saveUri, Buffer.from(html, 'utf8'));
    Logger.log(`SpotBugs HTML export completed (${findings.length} findings) -> ${saveUri.fsPath}`);
    await window.showInformationMessage(
      findings.length === 1
        ? l10n.t('SpotBugs exported {0} finding to {1}', findings.length, saveUri.fsPath)
        : l10n.t('SpotBugs exported {0} findings to {1}', findings.length, saveUri.fsPath),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    Logger.error('Failed to export HTML report', error);
    await window.showErrorMessage(l10n.t('Failed to export SpotBugs HTML: {0}', message));
  }
}

function resolveReportFolder(
  scope: AnalysisResultScope | undefined,
  runs: readonly AnalysisReportRun[],
): Uri | undefined {
  if (!scope) return undefined;
  const folders = workspace.workspaceFolders;
  const directlyOpenedFolder =
    folders?.length === 1 && !workspace.workspaceFile ? folders[0].uri : undefined;
  if (scope.kind !== 'workspace') {
    const resource = scope.kind === 'resource' ? scope.resource : scope.reportUri;
    return workspace.getWorkspaceFolder(resource)?.uri ?? directlyOpenedFolder;
  }

  // JDT may resolve a symlink while VS Code retains the folder the user opened.
  if (
    directlyOpenedFolder &&
    scope.workspaceFolderUris.length === 1 &&
    scope.workspaceFolderUris[0].toString() === directlyOpenedFolder.toString()
  ) {
    return directlyOpenedFolder;
  }

  const originalRoots = scope.workspaceFolderUris
    .filter((uri) => uri.scheme === 'file')
    .map((uri) => uri.fsPath);
  let commonFolder: Uri | undefined;
  for (const run of runs) {
    const project = Uri.parse(run.projectUri);
    if (project.scheme !== 'file') return undefined;
    const currentFolder = workspace.getWorkspaceFolder(project)?.uri;
    if (!currentFolder) return undefined;

    // Adding or removing a nested folder can change which root owns this project.
    const originalRoot = findContainingRoot(project.fsPath, originalRoots);
    if (!originalRoot || !samePath(originalRoot, currentFolder.fsPath)) return undefined;
    if (commonFolder && !samePath(commonFolder.fsPath, currentFolder.fsPath)) return undefined;
    commonFolder = currentFolder;
  }
  return commonFolder;
}

function createDefaultSaveUri(
  extension: 'sarif' | 'html',
  scope: AnalysisResultScope | undefined,
  runs: readonly AnalysisReportRun[],
): Uri | undefined {
  const folder = resolveReportFolder(scope, runs);
  if (folder) {
    return Uri.joinPath(
      folder,
      buildDefaultReportFileName(path.basename(folder.fsPath), extension),
    );
  }

  const workspaceFile = workspace.workspaceFile;
  if (workspaceFile?.scheme !== 'file') return undefined;
  const name = path.parse(workspaceFile.fsPath).name;
  return Uri.joinPath(workspaceFile, '..', buildDefaultReportFileName(name, extension));
}

function buildDefaultReportFileName(name: string, extension: 'sarif' | 'html'): string {
  const timestamp = new Date().toISOString().replace(/[:]/g, '-').replace('T', '_').split('.')[0];
  return `spotbugs-report-${name || 'workspace'}-${timestamp}.${extension}`;
}
