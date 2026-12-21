import {
  CancellationToken,
  CodeAction,
  CodeActionContext,
  CodeActionKind,
  CodeActionProvider,
  type Diagnostic,
  l10n,
  Range,
  TextDocument,
} from 'vscode';
import { SpotBugsCommands } from '../constants/commands';
import { SpotBugsDiagnosticsManager } from './diagnosticsManager';
import {
  canSuppressWithAnnotation,
  type SuppressionTarget,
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
    const suppressionsByRule = new Map<string, Map<string, SuppressionTarget>>();

    for (const diagnostic of context.diagnostics) {
      if (!isSpotBugsDiagnostic(diagnostic)) {
        continue;
      }

      const editableFinding = this.diagnostics.getFindingForSourceEdit(document.uri, diagnostic);
      const finding =
        editableFinding ?? this.diagnostics.getFindingForDiagnostic(document.uri, diagnostic);
      if (!finding) {
        continue;
      }

      if (editableFinding && canSuppressWithAnnotation(document, editableFinding)) {
        // One annotation covers all occurrences of the same rule on this declaration.
        const { type, methodClassName, methodName, methodSignature } = editableFinding;
        const methods = suppressionsByRule.get(type) ?? new Map<string, SuppressionTarget>();
        const methodKey = `${methodClassName}#${methodName}${methodSignature}`;
        if (!methods.has(methodKey)) {
          methods.set(methodKey, { document, diagnostic, version: document.version });
          suppressionsByRule.set(type, methods);
        }
      }

      const detailKey = `${diagnostic.range.start.line}:${getFindingDiagnosticCodeValue(finding)}`;
      if (hasFindingLocalDescription(finding) && !seenDetails.has(detailKey)) {
        actions.push(
          createQuickFix(
            diagnostic,
            SHOW_LOCAL_DETAILS_TITLE,
            SpotBugsCommands.OPEN_FINDING_DETAILS,
            finding,
          ),
        );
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

      actions.push(createQuickFix(diagnostic, OPEN_RULE_DOCS_TITLE, 'vscode.open', target));
      seenTargets.add(docsKey);
    }

    for (const [type, methods] of suppressionsByRule) {
      for (const [methodKey, target] of methods) {
        const rule = methods.size === 1 ? type : `${type} (${methodKey})`;
        const title = l10n.t('Suppress {0} with @SuppressFBWarnings…', rule);
        actions.push(
          createQuickFix(
            target.diagnostic,
            title,
            SpotBugsCommands.SUPPRESS_WITH_ANNOTATION,
            target,
          ),
        );
      }
    }
    return actions;
  }
}

function createQuickFix(
  diagnostic: Diagnostic,
  title: string,
  command: string,
  argument: unknown,
): CodeAction {
  const action = new CodeAction(title, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  action.command = { command, title, arguments: [argument] };
  return action;
}
