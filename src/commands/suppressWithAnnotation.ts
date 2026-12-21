import { l10n, ProgressLocation, window, workspace } from 'vscode';
import { prepareSuppression, type AnnotationSuppressionPlan } from '../lsp/spotbugsClient';
import type { SpotBugsDiagnosticsManager } from '../services/diagnosticsManager';
import {
  canSuppressWithAnnotation,
  type SuppressionTarget,
} from '../services/spotbugsDiagnosticSupport';

export async function suppressWithAnnotation(
  diagnostics: Pick<SpotBugsDiagnosticsManager, 'getFindingForSourceEdit'>,
  target: SuppressionTarget,
): Promise<AnnotationSuppressionPlan | undefined> {
  if (!target || !workspace.textDocuments.includes(target.document)) return;
  const { document, diagnostic, version } = target;
  const currentFinding = () => {
    if (document.isClosed || document.version !== version) return;
    return diagnostics.getFindingForSourceEdit(document.uri, diagnostic);
  };
  const finding = currentFinding();
  if (!finding || !canSuppressWithAnnotation(document, finding)) return;

  return window.withProgress(
    {
      location: ProgressLocation.Notification,
      title: l10n.t('Preparing SpotBugs suppression…'),
      cancellable: true,
    },
    async (_, token) => {
      const isCurrent = () => !token.isCancellationRequested && currentFinding() === finding;
      if (!isCurrent()) return;
      try {
        const plan = await prepareSuppression(
          document.uri.fsPath,
          document.getText(),
          finding,
          undefined,
          token,
        );
        if (!isCurrent()) return;
        if (plan === null) {
          void window.showInformationMessage(
            l10n.t(
              'SpotBugs could not prepare @SuppressFBWarnings for this method. Check the project dependencies and Java errors.',
            ),
          );
          return;
        }
        return plan;
      } catch (error) {
        if (isCurrent()) {
          void window.showErrorMessage(
            l10n.t(
              'Could not prepare a SpotBugs suppression. {0}',
              error instanceof Error ? error.message : String(error),
            ),
          );
        }
      }
    },
  );
}
