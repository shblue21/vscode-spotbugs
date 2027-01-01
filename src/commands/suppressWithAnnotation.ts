import {
  l10n,
  ProgressLocation,
  Range,
  type TextDocument,
  window,
  workspace,
  WorkspaceEdit,
} from 'vscode';
import { prepareSuppression, type AnnotationSuppressionPlan } from '../lsp/spotbugsClient';
import type { SpotBugsDiagnosticsManager } from '../services/diagnosticsManager';
import {
  canSuppressWithAnnotation,
  type SuppressionTarget,
} from '../services/spotbugsDiagnosticSupport';

interface SuppressionPrompts {
  askJustification(rule: string): Thenable<string | undefined>;
  confirm(message: string, detail: string, applyLabel: string): Thenable<boolean>;
}

const prompts: SuppressionPrompts = {
  askJustification: (rule) =>
    window.showInputBox({
      prompt: l10n.t('Why should SpotBugs suppress {0} on this method?', rule),
      validateInput: (value) => (value.trim() ? undefined : l10n.t('Enter a justification.')),
    }),
  async confirm(message, detail, applyLabel) {
    const choice = await window.showWarningMessage(message, { modal: true, detail }, applyLabel);
    return choice === applyLabel;
  },
};

export async function suppressWithAnnotation(
  diagnostics: Pick<SpotBugsDiagnosticsManager, 'getFindingForSourceEdit'>,
  target: SuppressionTarget,
  ui: SuppressionPrompts = prompts,
): Promise<void> {
  if (!target || !workspace.textDocuments.includes(target.document)) return;
  const { document, diagnostic, version } = target;
  const currentFinding = () => {
    if (document.isClosed || document.version !== version) return;
    return diagnostics.getFindingForSourceEdit(document.uri, diagnostic);
  };
  const finding = currentFinding();
  if (!finding || !canSuppressWithAnnotation(document, finding)) return;

  const source = document.getText();
  const requestPlan = (justification?: string) =>
    window.withProgress(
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
            source,
            finding,
            justification,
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
          if (!isCurrent()) return;
          void window.showErrorMessage(
            l10n.t(
              'Could not prepare a SpotBugs suppression. {0}',
              error instanceof Error ? error.message : String(error),
            ),
          );
        }
      },
    );

  let plan = await requestPlan();
  if (!plan || currentFinding() !== finding) return;
  let enteredJustification: string | undefined;
  if (plan.requiresJustification) {
    enteredJustification = (await ui.askJustification(finding.type))?.trim();
    if (!enteredJustification || currentFinding() !== finding) return;
    plan = await requestPlan(enteredJustification);
    if (!plan || plan.requiresJustification || currentFinding() !== finding) return;
  }

  const justification = plan.existingJustification ?? enteredJustification;
  if (!justification) return;
  const { offset, length, newText } = plan.edit;
  const range = new Range(document.positionAt(offset), document.positionAt(offset + length));
  if (
    document.offsetAt(range.start) !== offset ||
    document.offsetAt(range.end) !== offset + length
  ) {
    void window.showErrorMessage(l10n.t('Could not apply the SpotBugs suppression.'));
    return;
  }
  const approved = await ui.confirm(
    l10n.t('Suppress {0} on {1}?', finding.type, finding.methodName),
    formatSuppressionPreview(document, range, plan, justification),
    plan.existingJustification ? l10n.t('Apply and Reuse Justification') : l10n.t('Apply'),
  );
  if (!approved || currentFinding() !== finding) return;

  const edit = new WorkspaceEdit();
  edit.replace(document.uri, range, newText);
  try {
    if (await workspace.applyEdit(edit)) return;
  } catch {
    // A rejected edit and a false result both leave the suppression unapplied.
  }
  void window.showErrorMessage(l10n.t('Could not apply the SpotBugs suppression.'));
}

function formatSuppressionPreview(
  document: TextDocument,
  range: Range,
  plan: Extract<AnnotationSuppressionPlan, { requiresJustification: false }>,
  justification: string,
): string {
  const { start, end } = range;
  // Limit only unchanged context. Keep the full replacement and the text it replaces.
  const contextLimit = 80;
  const left = Array.from(document.lineAt(start.line).text.slice(0, start.character));
  const right = Array.from(document.lineAt(end.line).text.slice(end.character));
  const prefix = (left.length > contextLimit ? '…' : '') + left.slice(-contextLimit).join('');
  const suffix = right.slice(0, contextLimit).join('') + (right.length > contextLimit ? '…' : '');
  const lines = [
    workspace.asRelativePath(document.uri, true) + ':' + (start.line + 1),
    plan.existingJustification
      ? l10n.t('Reuse existing justification: {0}', plan.existingJustification)
      : l10n.t('Justification: {0}', justification),
    l10n.t(
      'Suppression applies to matching warnings throughout this method, including in its lambdas.',
    ),
  ];
  if (plan.matchType === 'DEFAULT') {
    lines.push(l10n.t('DEFAULT matches rule prefixes. Other warnings may also be suppressed.'));
    if (plan.additionalPatternTypes.length) {
      lines.push(
        l10n.t('Other matching built-in rules: {0}', plan.additionalPatternTypes.join(', ')),
      );
    }
  }
  lines.push(
    '',
    l10n.t('Before'),
    prefix + document.getText(range) + suffix,
    '',
    l10n.t('After'),
    prefix + plan.edit.newText + suffix,
  );
  return lines.join('\n');
}
