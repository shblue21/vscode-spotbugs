import {
  CancellationToken,
  CodeAction,
  CodeActionContext,
  CodeActionKind,
  CodeActionProvider,
  Range,
  TextDocument,
} from 'vscode';
import { SpotBugsCommands } from '../constants/commands';
import { SpotBugsDiagnosticsManager } from './diagnosticsManager';
import {
  getFindingDiagnosticCodeValue,
  getFindingRuleDocumentationUri,
  hasFindingLocalDescription,
  isSpotBugsDiagnostic,
} from './spotbugsDiagnosticSupport';

const SHOW_LOCAL_DETAILS_TITLE = 'Show SpotBugs details';
const OPEN_RULE_DOCS_TITLE = 'Open SpotBugs rule docs';

export class SpotBugsDiagnosticCodeActionProvider implements CodeActionProvider {
  static readonly providedCodeActionKinds = [CodeActionKind.QuickFix];

  constructor(private readonly diagnostics: SpotBugsDiagnosticsManager) {}

  provideCodeActions(
    document: TextDocument,
    _range: Range,
    context: CodeActionContext,
    _token: CancellationToken,
  ): CodeAction[] {
    if (context.only && !context.only.contains(CodeActionKind.QuickFix)) {
      return [];
    }

    const actions: CodeAction[] = [];
    const seenDetails = new Set<string>();
    const seenTargets = new Set<string>();

    for (const diagnostic of context.diagnostics) {
      if (!isSpotBugsDiagnostic(diagnostic)) {
        continue;
      }

      const finding = this.diagnostics.getFindingForDiagnostic(document.uri, diagnostic);
      if (!finding) {
        continue;
      }

      const detailKey = `${diagnostic.range.start.line}:${getFindingDiagnosticCodeValue(finding)}`;
      if (hasFindingLocalDescription(finding) && !seenDetails.has(detailKey)) {
        const detailAction = new CodeAction(SHOW_LOCAL_DETAILS_TITLE, CodeActionKind.QuickFix);
        detailAction.command = {
          command: SpotBugsCommands.OPEN_FINDING_DETAILS,
          title: SHOW_LOCAL_DETAILS_TITLE,
          arguments: [finding],
        };
        detailAction.diagnostics = [diagnostic];
        actions.push(detailAction);
        seenDetails.add(detailKey);
      }

      const target = getFindingRuleDocumentationUri(finding);
      if (!target) {
        continue;
      }

      const docsKey = `${detailKey}:${target.toString()}`;
      if (seenTargets.has(docsKey)) {
        continue;
      }

      const action = new CodeAction(OPEN_RULE_DOCS_TITLE, CodeActionKind.QuickFix);
      action.command = {
        command: 'vscode.open',
        title: OPEN_RULE_DOCS_TITLE,
        arguments: [target],
      };
      action.diagnostics = [diagnostic];
      actions.push(action);
      seenTargets.add(docsKey);
    }

    return actions;
  }
}
