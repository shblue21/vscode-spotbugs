import { type CancellationToken, l10n, ProgressLocation, window } from 'vscode';
import { parseAnalysisResponse } from '../lsp/spotbugsParser';
import { mapBugsToFindings } from '../lsp/spotbugsMapper';
import { readSpotBugsXmlReport } from '../lsp/spotbugsClient';
import { formatAnalysisErrors } from '../model/analysisErrors';
import type { AnalysisReportRun } from '../model/analysisReport';
import type { Finding } from '../model/finding';
import type { ProjectSourceLookup } from '../model/analysisExecutionUnit';
import type { AnalysisRunCoordinator } from '../orchestration/analysisRunCoordinator';
import { focusSpotbugsTree } from '../orchestration/analysisRunner';
import { resourceReportRun } from '../services/projectResult';
import type { SpotBugsTreeDataProvider } from '../ui/spotbugsTreeDataProvider';
import { uniquePaths } from '../workspace/pathIdentity';
import { addFullPaths } from '../workspace/pathResolver';
import { getJavaProjectRoots } from '../workspace/projectDiscovery';
import { javaProjectItems } from './analysis';

export async function importXmlReport(
  tree: SpotBugsTreeDataProvider,
  coordinator: AnalysisRunCoordinator,
): Promise<void> {
  const pending = coordinator.prepareReportImport();
  const [reportUri] =
    (await window.showOpenDialog({
      title: l10n.t('Open SpotBugs XML Report'),
      filters: { [l10n.t('XML files')]: ['xml'] },
      canSelectMany: false,
    })) ?? [];
  if (!reportUri || !pending.canStart()) return;

  await window.withProgress(
    {
      location: ProgressLocation.Notification,
      title: l10n.t('Reading SpotBugs XML report…'),
      cancellable: true,
    },
    async (_, token) => {
      const isCurrent = () => pending.canStart() && !token.isCancellationRequested;
      let report: AnalysisReportRun;
      try {
        const raw = await readSpotBugsXmlReport(reportUri.fsPath, token);
        if (!isCurrent()) return;
        if (!raw) throw new Error(l10n.t('No response from SpotBugs backend.'));
        const parsed = parseAnalysisResponse(raw);
        if (!parsed.ok) throw new Error(parsed.error.message);
        const { bugs, errors, warnings, reportSummary } = parsed.value;
        if (errors?.length) throw new Error(formatAnalysisErrors(errors));

        const mapped = mapBugsToFindings(bugs);
        const project = await selectReportProject(mapped, token, isCurrent);
        if (!project || !isCurrent()) return;
        const { findings } = await addFullPaths(mapped, { project }, token);
        if (!isCurrent()) return;
        report = resourceReportRun(reportUri.toString(), { findings, warnings, reportSummary });
      } catch (error) {
        if (isCurrent()) {
          void window.showErrorMessage(
            l10n.t(
              'Could not open SpotBugs XML report. {0}',
              error instanceof Error ? error.message : String(error),
            ),
          );
        }
        return;
      }
      // Only a ready report may supersede an analysis or discard its results.
      if (!pending.begin()?.isCurrent()) return;
      tree.showImportedReport(reportUri, report);
      await focusSpotbugsTree();
    },
  );
}

// 'unavailable' disables workspace-wide source guesses. Undefined means the user cancelled.
async function selectReportProject(
  findings: readonly Finding[],
  token: CancellationToken,
  isCurrent: () => boolean,
): Promise<ProjectSourceLookup | undefined> {
  if (!findings.some((finding) => finding.location.realSourcePath)) return 'unavailable';

  const roots = uniquePaths((await getJavaProjectRoots(token)) ?? []);
  if (!isCurrent()) return undefined;
  if (roots.length === 0) return 'unavailable';

  const selected = await window.showQuickPick(
    [{ label: l10n.t('Open without linking sources'), uri: undefined }, ...javaProjectItems(roots)],
    { placeHolder: l10n.t('Select a Java project for source navigation') },
    token,
  );
  if (!selected) return undefined;
  return selected.uri ? { uri: selected.uri, scope: 'all' } : 'unavailable';
}
