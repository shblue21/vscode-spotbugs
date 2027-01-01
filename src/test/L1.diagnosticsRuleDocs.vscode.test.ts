import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { suppressWithAnnotation } from '../commands/suppressWithAnnotation';
import {
  JavaLanguageServerCommands,
  SpotBugsCommands,
  SpotBugsLSCommands,
} from '../constants/commands';
import type { FolderDiagnosticScope } from '../model/diagnosticScope';
import { Finding } from '../model/finding';
import { pathComparisonKey } from '../workspace/pathIdentity';
import { SpotBugsDiagnosticsManager } from '../services/diagnosticsManager';
import { SpotBugsDiagnosticCodeActionProvider } from '../services/spotbugsDiagnosticCodeActionProvider';
import {
  isSpotBugsDiagnostic,
  type SuppressionTarget,
} from '../services/spotbugsDiagnosticSupport';

const cleanupPaths = new Set<string>();
const helpUri = 'https://spotbugs.readthedocs.io/en/latest/bugDescriptions.html#NP_ALWAYS_NULL';
const rewrittenHelpUri =
  'https://spotbugs.readthedocs.io/en/latest/bugDescriptions.html#np-always-null';
const detailHtml = '<p>Local SpotBugs detail.</p>';

describe('SpotBugs diagnostic severities', () => {
  const severityKeys = ['scariest', 'scary', 'troubling', 'ofConcern'].map(
    (band) => `diagnostics.severity.${band}`,
  );
  let config: vscode.WorkspaceConfiguration;
  let previousValues: unknown[];
  let document: vscode.TextDocument;
  let restoring = false;

  before(async () => {
    config = vscode.workspace.getConfiguration('spotbugs');
    previousValues = severityKeys.map((key) => config.inspect(key)?.globalValue);
    document = await openTempJavaDocument();
  });

  after(async () => {
    restoring = true;
    try {
      await removeTempFiles();
    } finally {
      for (const [index, key] of severityKeys.entries()) {
        await config.update(key, previousValues[index], vscode.ConfigurationTarget.Global);
      }
    }
  });

  it('applies rank defaults and refreshes configured severities without losing scope ownership', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const findings = [1, 4, 5, 9, 10, 14, 15, 20].map((rank) =>
        createFinding(document.uri, { rank }),
      );
      const scope = { kind: 'returned-files' as const, uri: vscode.Uri.file('/analysis-target') };
      manager.replaceForScope(scope, findings);
      assert.deepStrictEqual(
        spotbugsDiagnostics(document.uri).map((d) => d.severity),
        [
          vscode.DiagnosticSeverity.Error,
          vscode.DiagnosticSeverity.Warning,
          vscode.DiagnosticSeverity.Information,
          vscode.DiagnosticSeverity.Information,
        ].flatMap((severity) => [severity, severity]),
      );
      const overrides = ['warning', 'information', 'error', 'warning'];
      const [original] = spotbugsDiagnostics(document.uri);
      assert.strictEqual(manager.getFindingForSourceEdit(document.uri, original), findings[0]);
      await editDocument(document);
      await document.save();
      for (const [index, key] of severityKeys.entries()) {
        // Mocha can start teardown while a timed-out test is still running.
        if (restoring) return;
        await config.update(key, overrides[index], vscode.ConfigurationTarget.Global);
      }
      const [republished] = spotbugsDiagnostics(document.uri);
      assert.notStrictEqual(republished, original);
      assert.strictEqual(manager.getFindingForDiagnostic(document.uri, republished), findings[0]);
      assert.strictEqual(manager.getFindingForSourceEdit(document.uri, republished), undefined);
      assert.deepStrictEqual(
        spotbugsDiagnostics(document.uri).map((d) => d.severity),
        [
          vscode.DiagnosticSeverity.Warning,
          vscode.DiagnosticSeverity.Information,
          vscode.DiagnosticSeverity.Error,
          vscode.DiagnosticSeverity.Warning,
        ].flatMap((severity) => [severity, severity]),
      );
      manager.replaceForScope(scope, []);
      assert.deepStrictEqual(spotbugsDiagnostics(document.uri), []);
    } finally {
      manager.dispose();
    }
  });
});

describe('SpotBugs diagnostic explanations', () => {
  afterEach(removeTempFiles);

  it('uses a plain diagnostic code when local HTML detail is available', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const document = await openTempJavaDocument('    class Example {}\n');
      const finding = createFinding(document.uri, { detailHtml, helpUri });
      finding.location.endLine = 3;
      finding.location.locationOrigin = 'primaryClass';
      manager.updateForFile(document.uri, [finding]);

      const diagnostics = spotbugsDiagnostics(document.uri);
      assert.strictEqual(diagnostics.length, 1);
      assert.strictEqual(diagnostics[0].code, 'NP_ALWAYS_NULL');
      assert.strictEqual(diagnostics[0].range.start.character, 4);
      assert.strictEqual(diagnostics[0].range.end.line, 0);
    } finally {
      manager.dispose();
    }
  });

  it('offers local details first and rule docs second when local HTML is available', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const document = await openTempJavaDocument();
      const finding = createFinding(document.uri, { detailHtml, helpUri });
      manager.updateForFile(document.uri, [finding]);
      const [diagnostic] = spotbugsDiagnostics(document.uri);
      assert.ok(diagnostic);

      const provider = new SpotBugsDiagnosticCodeActionProvider(manager);
      const actions = quickFixes(provider, document, [diagnostic]);

      assert.strictEqual(actions.length, 2);
      assert.strictEqual(actions[0].title, 'Show SpotBugs details');
      assert.strictEqual(actions[0].command?.command, SpotBugsCommands.OPEN_FINDING_DETAILS);
      assert.strictEqual(actions[0].command?.arguments?.length, 1);
      assert.strictEqual(actions[0].command?.arguments?.[0], finding);
      assert.deepStrictEqual(actions[0].diagnostics, [diagnostic]);
      assert.strictEqual(actions[1].title, 'Open SpotBugs rule docs');
      assert.strictEqual(actions[1].command?.command, 'vscode.open');
      assert.strictEqual(actions[1].command?.arguments?.[0].toString(), rewrittenHelpUri);
      assert.deepStrictEqual(actions[1].diagnostics, [diagnostic]);

      // Exercise the diagnostic objects VS Code actually passes to a registered provider.
      const registration = vscode.languages.registerCodeActionsProvider(
        { language: 'java' },
        provider,
        { providedCodeActionKinds: SpotBugsDiagnosticCodeActionProvider.providedCodeActionKinds },
      );
      try {
        const offered = await vscode.commands.executeCommand<vscode.CodeAction[]>(
          'vscode.executeCodeActionProvider',
          document.uri,
          document.lineAt(0).range,
          vscode.CodeActionKind.QuickFix.value,
        );
        for (const action of actions) {
          assert.ok(
            offered.some((item) => item.title === action.title),
            action.title,
          );
        }
      } finally {
        registration.dispose();
      }
    } finally {
      manager.dispose();
    }
  });

  it('links rule docs and local details to their own diagnostics at the same location', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const document = await openTempJavaDocument();
      const withDocs = createFinding(document.uri, { helpUri, methodSignature: '(I)I' });
      const withDetails = createFinding(document.uri, {
        detailHtml,
        methodSignature: '(Ljava/lang/String;)I',
      });
      manager.updateForFile(document.uri, [withDocs, withDetails]);
      const diagnostics = spotbugsDiagnostics(document.uri);
      const [docsDiagnostic, detailsDiagnostic] = diagnostics;
      assert.ok(docsDiagnostic.range.isEqual(detailsDiagnostic.range));
      assert.strictEqual(
        diagnosticCodeValue(docsDiagnostic),
        diagnosticCodeValue(detailsDiagnostic),
      );
      assert.strictEqual(docsDiagnostic.message, detailsDiagnostic.message);

      const provider = new SpotBugsDiagnosticCodeActionProvider(manager);
      const actions = quickFixes(provider, document, diagnostics);
      assert.strictEqual(actions.length, 2);
      const docs = actions.find((action) => action.command?.command === 'vscode.open');
      const details = actions.find(
        (action) => action.command?.command === SpotBugsCommands.OPEN_FINDING_DETAILS,
      );
      assert.strictEqual(docs?.diagnostics?.[0], docsDiagnostic);
      assert.strictEqual(docs?.command?.arguments?.[0].toString(), rewrittenHelpUri);
      assert.strictEqual(details?.diagnostics?.[0], detailsDiagnostic);
      assert.strictEqual(details?.command?.arguments?.[0], withDetails);
    } finally {
      manager.dispose();
    }
  });

  describe('annotation quick fixes', () => {
    const scopeMessage = vscode.l10n.t(
      'Suppression applies to matching warnings throughout this method, including in its lambdas.',
    );
    const method = { className: 'Example', methodClassName: 'Example', methodName: 'fail' };
    const isSuppression = (action: vscode.CodeAction) =>
      action.command?.command === SpotBugsCommands.SUPPRESS_WITH_ANNOTATION;
    let manager: SpotBugsDiagnosticsManager;
    let document: vscode.TextDocument;
    let stub: vscode.Disposable;
    let calls: unknown[][];
    const needsJustification = { requiresJustification: true, edits: [] };
    let responseFor: (justification?: string) => object;
    const unexpectedPrompts = {
      askJustification: async () => assert.fail('Unexpected justification prompt'),
      confirm: async () => assert.fail('Unexpected preview'),
    };
    let onRequest: (() => Promise<void>) | undefined;

    beforeEach(async () => {
      document = await openTempJavaDocument();
      manager = new SpotBugsDiagnosticsManager();
      calls = [];
      responseFor = () => needsJustification;
      onRequest = undefined;
      stub = vscode.commands.registerCommand(
        JavaLanguageServerCommands.EXECUTE_WORKSPACE_COMMAND,
        async (...args) => {
          calls.push(args);
          await onRequest?.();
          const justification = typeof args[4] === 'string' ? args[4] : undefined;
          return JSON.stringify({ results: [responseFor(justification)] });
        },
      );
    });

    afterEach(() => {
      stub.dispose();
      manager.dispose();
    });

    function suppressionTarget(action: vscode.CodeAction | undefined): SuppressionTarget {
      const target = action?.command?.arguments?.[0];
      assert.ok(target);
      return target;
    }

    function fixes() {
      const provider = new SpotBugsDiagnosticCodeActionProvider(manager);
      return quickFixes(provider, document, spotbugsDiagnostics(document.uri));
    }

    it('offers one action per rule and declaration and prepares only the selected overload', async () => {
      const { uri } = document;
      const first = createFinding(uri, { ...method, methodSignature: '(I)I' });
      const second = createFinding(uri, {
        ...method,
        methodSignature: '(J)I',
        detailHtml,
        helpUri,
      });
      manager.updateForFile(uri, [
        first,
        { ...first },
        second,
        { ...first, methodClassName: 'Other' },
        { ...first, methodName: '<init>' },
        { ...first, type: 'US_USELESS_SUPPRESSION_ON_METHOD', abbrev: 'US' },
      ]);
      const offered = fixes().filter(isSuppression);
      assert.strictEqual(offered.length, 2);
      assert.notStrictEqual(offered[0].title, offered[1].title);
      assert.strictEqual(calls.length, 0);
      const target = suppressionTarget(offered[1]);
      let requestedRule: string | undefined;
      await suppressWithAnnotation(manager, target, {
        ...unexpectedPrompts,
        askJustification: async (rule) => {
          requestedRule = rule;
          return undefined;
        },
      });
      assert.strictEqual(requestedRule, second.type);
      assert.ok(!document.isDirty);
      assert.strictEqual(calls.length, 1);
      assert.deepStrictEqual(calls[0].slice(0, 3), [
        SpotBugsLSCommands.PREPARE_SUPPRESSION,
        uri.fsPath,
        document.getText(),
      ]);
      assert.deepStrictEqual(JSON.parse(String(calls[0][3])), {
        ...method,
        type: second.type,
        methodSignature: second.methodSignature,
      });
    });

    it('previews the full edit and applies it only after approval without saving', async () => {
      const { uri } = document;
      const source = document.getText();
      const justification = 'Reviewed by the team after checking all callers';
      const annotation = `@SuppressFBWarnings(\n  value = "NP_ALWAYS_NULL",\n  justification = "${justification}")\n`;
      responseFor = (entered) =>
        entered
          ? {
              requiresJustification: false,
              edits: [{ offset: 0, length: 0, newText: annotation }],
              matchType: 'EXACT',
              additionalPatternTypes: [],
            }
          : needsJustification;
      manager.updateForFile(uri, [createFinding(uri, { ...method, methodSignature: '()I' })]);
      const target = suppressionTarget(fixes().find(isSuppression));
      let approved = false;
      let previews = 0;
      const askJustification = async () => `  ${justification}  `;
      const confirm = async (_message: string, detail: string) => {
        previews++;
        assert.ok(detail.includes(annotation + source.trimEnd()));
        assert.ok(detail.includes(scopeMessage));
        assert.ok(!detail.includes('DEFAULT'));
        assert.strictEqual(document.getText(), source);
        return approved;
      };
      await suppressWithAnnotation(manager, target, { askJustification, confirm });
      assert.strictEqual(previews, 1);
      assert.strictEqual(calls[1][4], justification);
      assert.strictEqual(document.getText(), source);

      approved = true;
      await suppressWithAnnotation(manager, target, { askJustification, confirm });
      assert.strictEqual(previews, 2);
      assert.strictEqual(document.getText(), annotation + source);
      assert.strictEqual(await fs.readFile(uri.fsPath, 'utf8'), source);
      await document.save();
    });

    it('shows the reused reason and DEFAULT matches but ignores approval after reposting', async () => {
      const { uri } = document;
      const finding = createFinding(uri, { ...method, methodSignature: '()I' });
      manager.updateForFile(uri, [finding]);
      const target = suppressionTarget(fixes().find(isSuppression));
      responseFor = () => ({
        requiresJustification: false,
        existingJustification: 'Reviewed by team',
        edits: [{ offset: 6, length: 7, newText: 'Changed' }],
        matchType: 'DEFAULT',
        additionalPatternTypes: ['NP_ALWAYS_NULL_OTHER'],
      });
      let preview = '';
      await suppressWithAnnotation(manager, target, {
        ...unexpectedPrompts,
        confirm: async (_message, detail, applyLabel) => {
          assert.strictEqual(applyLabel, vscode.l10n.t('Apply and Reuse Justification'));
          preview = detail;
          manager.updateForFile(uri, [finding]);
          return true;
        },
      });
      assert.strictEqual(calls.length, 1);
      for (const text of [
        'Reviewed by team',
        scopeMessage,
        'DEFAULT',
        'NP_ALWAYS_NULL_OTHER',
        'class Example {}',
        'class Changed {}',
      ]) {
        assert.ok(preview.includes(text), text);
      }
      assert.ok(!document.isDirty);

      const current = suppressionTarget(fixes().find(isSuppression));
      await suppressWithAnnotation(manager, current, {
        ...unexpectedPrompts,
        confirm: async () => true,
      });
      assert.strictEqual(document.getText(), 'class Changed {}\n');
      await document.save();
    });

    it('drops stale requests and responses while keeping details and rule docs', async () => {
      const { uri } = document;
      const finding = createFinding(uri, {
        ...method,
        methodSignature: '(J)I',
        detailHtml,
        helpUri,
      });
      const currentTarget = () => suppressionTarget(fixes().find(isSuppression));
      manager.updateForFile(uri, [finding]);
      const target = currentTarget();
      manager.updateForFile(uri, [finding]);
      await suppressWithAnnotation(manager, target, unexpectedPrompts);
      assert.strictEqual(calls.length, 0);

      const current = currentTarget();
      const oldVersion = { ...current, version: document.version - 1 };
      await suppressWithAnnotation(manager, oldVersion, unexpectedPrompts);
      assert.strictEqual(calls.length, 0);

      // Reposting the same finding replaces its diagnostic without changing the document.
      onRequest = async () => manager.updateForFile(uri, [finding]);
      await suppressWithAnnotation(manager, current, unexpectedPrompts);
      assert.strictEqual(calls.length, 1);

      const active = currentTarget();
      onRequest = () => editDocument(document);
      await suppressWithAnnotation(manager, active, unexpectedPrompts);
      assert.strictEqual(calls.length, 2);
      await document.save();
      assert.deepStrictEqual(
        fixes().map((action) => action.command?.command),
        [SpotBugsCommands.OPEN_FINDING_DETAILS, 'vscode.open'],
      );
      const stale = { ...active, version: document.version };
      await suppressWithAnnotation(manager, stale, unexpectedPrompts);
      assert.strictEqual(calls.length, 2);
    });
  });

  it('uses finding-specific helpUri for diagnostic links when local HTML is missing', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const document = await openTempJavaDocument();
      manager.updateForFile(document.uri, [createFinding(document.uri, { helpUri })]);
      const diagnostics = spotbugsDiagnostics(document.uri);
      assert.strictEqual(diagnostics.length, 1);

      const code = diagnostics[0].code;
      assert.ok(code && typeof code === 'object' && 'target' in code);
      if (code && typeof code === 'object' && 'target' in code) {
        assert.strictEqual(code.value, 'NP_ALWAYS_NULL');
        assert.strictEqual(code.target.toString(), rewrittenHelpUri);
      }
    } finally {
      manager.dispose();
    }
  });

  it('keeps the raw finding helpUri unchanged after rewriting UI docs targets', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const document = await openTempJavaDocument();
      manager.updateForFile(document.uri, [createFinding(document.uri, { helpUri })]);

      const [diagnostic] = spotbugsDiagnostics(document.uri);
      const finding = manager.getFindingForDiagnostic(document.uri, diagnostic);
      assert.ok(finding);
      assert.strictEqual(finding.helpUri, helpUri);
    } finally {
      manager.dispose();
    }
  });

  it('does not offer the quick fix when neither local HTML nor rule docs exist', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const document = await openTempJavaDocument();
      manager.updateForFile(document.uri, [createFinding(document.uri)]);
      const [diagnostic] = spotbugsDiagnostics(document.uri);
      assert.ok(diagnostic);

      const provider = new SpotBugsDiagnosticCodeActionProvider(manager);
      const actions = quickFixes(provider, document, [diagnostic]);

      assert.strictEqual(actions.length, 0);
    } finally {
      manager.dispose();
    }
  });
});

describe('SpotBugs scoped diagnostics', () => {
  afterEach(removeTempFiles);

  it('project source-root replacement preserves diagnostics of nested projects', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri: parent } = await createTempJavaFile('src/Parent.java');
      const { fileUri: child } = await createTempJavaFile('src/child/Child.java', rootUri.fsPath);
      manager.replaceAll([
        { projectUri: rootUri.toString(), findings: [createFinding(parent), createFinding(child)] },
      ]);
      manager.replaceForScope(
        {
          kind: 'source-roots',
          projectUri: rootUri,
          externalRoots: [],
          uris: [vscode.Uri.joinPath(rootUri, 'src')],
          excludedUris: [vscode.Uri.joinPath(rootUri, 'src/child')],
        },
        [],
      );
      assert.strictEqual(spotbugsDiagnostics(parent).length, 0);
      assertPublishedFinding(manager, child, 'NP_ALWAYS_NULL');
    } finally {
      manager.dispose();
    }
  });

  it('refreshes only the selected project on shared files after opening the document', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri } = await createTempJavaFile('shared/Broken.java');
      const projectUri = vscode.Uri.joinPath(rootUri, 'app');
      const shared = vscode.Uri.joinPath(rootUri, 'shared');
      const nested = vscode.Uri.joinPath(shared, 'tests');
      const scope = {
        kind: 'source-roots' as const,
        projectUri,
        uris: [],
        externalRoots: [{ path: shared.fsPath, nestedSourceRoots: [nested.fsPath] }],
      };
      const other = createFinding(fileUri, { type: 'OTHER', patternId: 'OTHER' });
      const current = createFinding(fileUri);
      const ignored = vscode.Uri.joinPath(nested, 'Check.java');
      await fs.writeFile(fileUri.fsPath, '    class Broken {}\n');
      manager.replaceAll([
        { projectUri: projectUri.toString() + '/', findings: [current] },
        { projectUri: vscode.Uri.joinPath(rootUri, 'other').toString(), findings: [other] },
      ]);
      await vscode.workspace.openTextDocument(fileUri);
      const position = new vscode.Position(0, 4);
      assert.strictEqual(spotbugsDiagnostics(fileUri)[0].range.start.character, 4);
      assert.deepStrictEqual(publishedFindingsAt(manager, fileUri, position), [current, other]);
      manager.replaceForScope(scope, []);
      assert.deepStrictEqual(publishedFindingsAt(manager, fileUri, position), [other]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri).map(diagnosticCodeValue), ['OTHER']);

      manager.replaceForScope(scope, [current, createFinding(ignored)]);
      assert.deepStrictEqual(spotbugsDiagnostics(ignored), []);
      manager.replaceForScope(scope, [current]);
      assert.deepStrictEqual(publishedFindingsAt(manager, fileUri, position), [current, other]);
      assert.strictEqual(spotbugsDiagnostics(fileUri).length, 2);

      const replacement = vscode.Uri.joinPath(rootUri, 'replacement');
      const moved = vscode.Uri.joinPath(replacement, 'Broken.java');
      manager.replaceForScope({ ...scope, externalRoots: undefined }, []);
      assert.deepStrictEqual(publishedFindingsAt(manager, fileUri, position), [current, other]);
      manager.replaceForScope({ ...scope, externalRoots: [{ path: replacement.fsPath }] }, [
        current,
        createFinding(moved),
      ]);
      assert.deepStrictEqual(publishedFindingsAt(manager, fileUri, position), [other]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri).map(diagnosticCodeValue), ['OTHER']);
      assertPublishedFinding(manager, moved, 'NP_ALWAYS_NULL');
    } finally {
      manager.dispose();
    }
  });

  it('refreshes only the mapped output while preserving other owners and unresolved files', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri } = await createTempJavaFile('shared/Shared.java');
      const { fileUri: next } = await createTempJavaFile('shared/Next.java', rootUri.fsPath);
      const { fileUri: child } = await createTempJavaFile(
        'shared/other/Child.java',
        rootUri.fsPath,
      );
      const { fileUri: internal } = await createTempJavaFile('app/src/Main.java', rootUri.fsPath);
      const projectUri = vscode.Uri.joinPath(rootUri, 'app');
      const scope = {
        kind: 'project-output' as const,
        projectUri,
        externalRoots: [
          {
            path: vscode.Uri.joinPath(rootUri, 'shared').fsPath,
            nestedSourceRoots: [vscode.Uri.joinPath(rootUri, 'shared/other').fsPath],
          },
        ],
      };
      const other = createFinding(fileUri, { type: 'OTHER', patternId: 'OTHER' });
      manager.replaceAll([
        {
          projectUri: projectUri.toString(),
          findings: [fileUri, child, internal].map((uri) => createFinding(uri)),
        },
        { projectUri: vscode.Uri.joinPath(rootUri, 'other').toString(), findings: [other] },
      ]);

      const unresolved = createFinding(fileUri, { location: { sourceResolution: 'unresolved' } });
      manager.replaceForScope(scope, [unresolved, createFinding(next)]);
      assert.strictEqual(spotbugsDiagnostics(fileUri).length, 2);
      assertPublishedFinding(manager, next, 'NP_ALWAYS_NULL');

      manager.replaceForScope(scope, [
        createFinding(fileUri, { location: { fullPath: fileUri.fsPath } }),
      ]);
      assert.strictEqual(spotbugsDiagnostics(fileUri).length, 2);
      assert.deepStrictEqual(spotbugsDiagnostics(next), []);

      manager.replaceForScope(scope, []);
      assertPublishedFinding(manager, fileUri, 'OTHER');
      assertPublishedFinding(manager, child, 'NP_ALWAYS_NULL');
      assertPublishedFinding(manager, internal, 'NP_ALWAYS_NULL');

      manager.replaceForScope(scope, [createFinding(fileUri)]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri).map(diagnosticCodeValue), [
        'NP_ALWAYS_NULL',
        'OTHER',
      ]);
    } finally {
      manager.dispose();
    }
  });

  it('keeps diagnostics and documentation but blocks suppression after external writes', async () => {
    const watcher = createSourceWatcher();
    const manager = new SpotBugsDiagnosticsManager(watcher);
    try {
      const { fileUri } = await createTempJavaFile('Example.java');
      const finding = createFinding(fileUri, {
        className: 'Example',
        methodClassName: 'Example',
        methodName: 'test',
        methodSignature: '()I',
        detailHtml,
        helpUri,
      });
      manager.updateForFile(fileUri, [finding]);
      const [original] = spotbugsDiagnostics(fileUri);
      watcher.changed.fire(fileUri);
      assert.strictEqual(spotbugsDiagnostics(fileUri)[0], original);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, original), finding);
      assert.strictEqual(manager.getFindingForSourceEdit(fileUri, original), undefined);

      const document = await vscode.workspace.openTextDocument(fileUri);
      const provider = new SpotBugsDiagnosticCodeActionProvider(manager);
      const commandIds = () =>
        quickFixes(provider, document, spotbugsDiagnostics(fileUri)).map(
          (action) => action.command?.command,
        );
      const readOnlyCommands = [SpotBugsCommands.OPEN_FINDING_DETAILS, 'vscode.open'];
      assert.deepStrictEqual(commandIds(), readOnlyCommands);

      // A write or replacement can be reported after the document opens.
      for (const event of [watcher.changed, watcher.created]) {
        manager.updateForFile(fileUri, [finding]);
        assert.ok(commandIds().includes(SpotBugsCommands.SUPPRESS_WITH_ANNOTATION));
        event.fire(fileUri);
        assert.deepStrictEqual(commandIds(), readOnlyCommands);
      }
    } finally {
      manager.dispose();
    }
    assert.strictEqual(watcher.disposeCalls, 1);
  });

  it('distinguishes delayed save events from external changes during analysis', async () => {
    const document = await openTempJavaDocument();
    // The document may already be dirty when the extension activates.
    await editDocument(document);
    const watcher = createSourceWatcher();
    const manager = new SpotBugsDiagnosticsManager(watcher);
    try {
      const { uri } = document;
      const { fileUri: other } = await createTempJavaFile('Other.java');
      const finding = createFinding(uri);
      const editable = (file: vscode.Uri) =>
        manager.getFindingForSourceEdit(file, spotbugsDiagnostics(file)[0]);

      assert.ok(await document.save());
      for (const event of [watcher.changed, watcher.created]) {
        manager.clearAll();
        const checkRun = () => {
          const tracking = manager.trackSourceChanges();
          event.fire(uri);
          event.fire(other);
          manager.updateForFile(uri, [finding]);
          manager.updateForFile(other, [createFinding(other)]);
          tracking.dispose();

          assert.strictEqual(editable(uri), finding);
          assertPublishedFinding(manager, other, 'NP_ALWAYS_NULL');
          assert.strictEqual(editable(other), undefined);
        };

        checkRun(); // Initial analysis
        checkRun(); // Reanalysis with existing diagnostics

        // A watcher event from the save can arrive after results are published.
        event.fire(uri);
        assert.strictEqual(editable(uri), finding);
      }

      watcher.deleted.fire(uri);
      assert.strictEqual(editable(uri), undefined);
      assertPublishedFinding(manager, uri, finding.patternId);
    } finally {
      manager.dispose();
    }
  });

  it('protects edits made during analysis even if a superseded run finishes first', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const document = await openTempJavaDocument();
      const { uri } = document;
      const finding = createFinding(uri);
      const editableFinding = () =>
        manager.getFindingForSourceEdit(uri, spotbugsDiagnostics(uri)[0]);
      const previous = manager.trackSourceChanges();
      const current = manager.trackSourceChanges();
      previous.dispose();
      await editDocument(document);
      await document.save();
      manager.updateForFile(uri, [finding]);
      current.dispose();
      assertPublishedFinding(manager, uri, finding.patternId);
      assert.strictEqual(editableFinding(), undefined);

      manager.updateForFile(uri, [finding]);
      assert.strictEqual(editableFinding(), finding);
      await editDocument(document);
      manager.updateForFile(uri, [finding]);
      assertPublishedFinding(manager, uri, finding.patternId);
      assert.strictEqual(editableFinding(), undefined);

      const dirtyStart = manager.trackSourceChanges();
      await document.save();
      manager.replaceAll([{ projectUri: uri.toString(), findings: [finding] }]);
      dirtyStart.dispose();
      assertPublishedFinding(manager, uri, finding.patternId);
      assert.strictEqual(editableFinding(), undefined);
    } finally {
      manager.dispose();
    }
  });

  it('refreshes successful workspace projects together on a file shared with a failed project', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri } = await createTempJavaFile('a/src/Common.java');
      const a = vscode.Uri.joinPath(rootUri, 'a').toString();
      const b = vscode.Uri.joinPath(rootUri, 'b').toString();
      const c = vscode.Uri.joinPath(rootUri, 'c').toString();
      const retained = createFinding(fileUri, { type: 'C', patternId: 'C' });
      const moved = createFinding(fileUri, {
        location: { fullPath: fileUri.fsPath, startLine: 2 },
      });
      manager.replaceAll([
        { projectUri: a + '/', findings: [createFinding(fileUri)] },
        { projectUri: b, findings: [createFinding(fileUri, { type: 'B', patternId: 'B' })] },
        { projectUri: c, findings: [retained] },
      ]);

      const document = await vscode.workspace.openTextDocument(fileUri);
      await editDocument(document);
      await document.save();
      manager.replaceProjects([
        { projectUri: a, findings: [moved] },
        { projectUri: b, findings: [] },
      ]);

      assert.strictEqual(manager.hasStandaloneDiagnosticsForEditedFiles(), false);
      const [updated, previous] = spotbugsDiagnostics(fileUri);
      assert.strictEqual(manager.getFindingForSourceEdit(fileUri, updated), moved);
      assert.strictEqual(manager.getFindingForSourceEdit(fileUri, previous), undefined);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri).map(diagnosticCodeValue), [
        'NP_ALWAYS_NULL',
        'C',
      ]);
      assert.deepStrictEqual(publishedFindingsAt(manager, fileUri, new vscode.Position(0, 0)), [
        retained,
      ]);
      assert.deepStrictEqual(publishedFindingsAt(manager, fileUri, new vscode.Position(1, 0)), [
        moved,
      ]);

      // Switching languages triggers close/open without waiting for VS Code to unload the file.
      const plain = await vscode.languages.setTextDocumentLanguage(document, 'plaintext');
      await vscode.languages.setTextDocumentLanguage(plain, 'java');
      const [fresh, stale] = spotbugsDiagnostics(fileUri);
      assert.notStrictEqual(stale, previous);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, stale), retained);
      assert.strictEqual(manager.getFindingForSourceEdit(fileUri, fresh), moved);
      assert.strictEqual(manager.getFindingForSourceEdit(fileUri, stale), undefined);

      manager.replaceProjects([{ projectUri: a, findings: [] }]);
      assertPublishedFinding(manager, fileUri, 'C');
      manager.replaceProjects([{ projectUri: c, findings: [] }]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
    } finally {
      manager.dispose();
    }
  });

  it('retains only omitted workspace owners across full refreshes, including on shared files', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri: shared } = await createTempJavaFile('shared/Common.java');
      const { fileUri: local } = await createTempJavaFile('workspace/b/B.java', rootUri.fsPath);
      const { fileUri: standalone } = await createTempJavaFile(
        'workspace/a/Single.java',
        rootUri.fsPath,
      );
      const folder = vscode.Uri.joinPath(rootUri, 'workspace');
      const a = vscode.Uri.joinPath(folder, 'a').toString();
      const b = vscode.Uri.joinPath(folder, 'b').toString();
      const removed = vscode.Uri.joinPath(rootUri, 'workspace-old').toString();
      const previous = createFinding(shared, { patternId: 'B', type: 'B' });
      manager.replaceAll([
        { projectUri: a, findings: [createFinding(shared)] },
        { projectUri: b + '/', findings: [previous, createFinding(local)] },
        { projectUri: removed, findings: [createFinding(shared)] },
      ]);
      manager.replaceForScope({ kind: 'file', uri: standalone }, [createFinding(standalone)]);
      const document = await vscode.workspace.openTextDocument(shared);
      await editDocument(document);
      await document.save();

      const fresh = createFinding(shared, { patternId: 'A', type: 'A' });
      assert.strictEqual(
        manager.replaceAll([{ projectUri: a, findings: [fresh] }], [folder]),
        true,
      );
      const [updated, retained] = spotbugsDiagnostics(shared);
      assert.deepStrictEqual(spotbugsDiagnostics(shared).map(diagnosticCodeValue), ['A', 'B']);
      assert.strictEqual(manager.getFindingForSourceEdit(shared, updated), fresh);
      assert.strictEqual(manager.getFindingForDiagnostic(shared, retained), previous);
      assert.strictEqual(manager.getFindingForSourceEdit(shared, retained), undefined);
      assertPublishedFinding(manager, local, 'NP_ALWAYS_NULL');
      assert.deepStrictEqual(spotbugsDiagnostics(standalone), []);

      const clean = { projectUri: a, findings: [] };
      assert.strictEqual(manager.replaceAll([clean], [folder]), true);
      assertPublishedFinding(manager, shared, 'B');
      assertPublishedFinding(manager, local, 'NP_ALWAYS_NULL');
      assert.strictEqual(
        manager.replaceAll([clean, { projectUri: b, findings: [] }], [folder]),
        false,
      );
      assert.deepStrictEqual(spotbugsDiagnostics(shared), []);
      assert.deepStrictEqual(spotbugsDiagnostics(local), []);
    } finally {
      manager.dispose();
    }
  });

  it('uses the same diagnostic owner for linked fallback and physical Java projects', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri } = await createTempJavaFile('real/module/Broken.java');
      const real = vscode.Uri.joinPath(rootUri, 'real');
      const link = vscode.Uri.joinPath(rootUri, 'link');
      const linkedRoots = new Map([[pathComparisonKey(link.fsPath), real.fsPath]]);
      const fallback = {
        projectUri: vscode.Uri.joinPath(link, 'module').toString(),
        findings: [createFinding(fileUri)],
      };
      const registered = {
        ...fallback,
        projectUri: vscode.Uri.joinPath(real, 'module').toString(),
      };
      const parent = { projectUri: real.toString(), findings: [] };

      // Switching from fallback discovery to JDT must replace the same owner.
      manager.replaceAll([fallback], [link], linkedRoots);
      assert.strictEqual(manager.replaceAll([registered], [link], linkedRoots), false);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');

      manager.replaceProjects([fallback], linkedRoots);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      // Analyzing the parent does not refresh the omitted child project.
      assert.strictEqual(manager.replaceAll([parent], [link], linkedRoots), true);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');

      const clean = { ...registered, findings: [] };
      assert.strictEqual(manager.replaceAll([clean], [link], linkedRoots), false);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
      manager.replaceProjects([registered], linkedRoots);
      manager.replaceProjects([{ ...fallback, findings: [] }], linkedRoots);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);

      manager.replaceAll([fallback], [link], linkedRoots);
      // A removed workspace folder no longer protects earlier diagnostics.
      assert.strictEqual(manager.replaceAll([parent], [], linkedRoots), false);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
    } finally {
      manager.dispose();
    }
  });

  it('keeps newer standalone results and releases older artifact ownership on project publication', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri } = await createTempJavaFile('shared/Broken.java');
      const folder = vscode.Uri.joinPath(rootUri, 'shared');
      const project = {
        kind: 'source-roots' as const,
        projectUri: vscode.Uri.joinPath(rootUri, 'app'),
        uris: [],
        externalRoots: [{ path: folder.fsPath }],
      };
      const artifact = {
        kind: 'returned-files' as const,
        uri: vscode.Uri.joinPath(rootUri, 'a.jar'),
      };
      const output = {
        kind: 'project-output' as const,
        projectUri: project.projectUri,
        externalRoots: project.externalRoots,
      };
      const standalone = createFinding(fileUri, { patternId: 'NEW', type: 'NEW' });
      const projectUri = project.projectUri.toString();
      const document = await vscode.workspace.openTextDocument(fileUri);
      // The edited file is not the first file with diagnostics.
      const other = vscode.Uri.joinPath(rootUri, 'Other.java');
      manager.updateForFile(other, [createFinding(other)]);
      for (const scope of [
        { kind: 'file', uri: fileUri },
        { kind: 'folder', uri: folder },
        artifact,
      ] as const) {
        manager.replaceForScope(project, [createFinding(fileUri)]);
        assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
        manager.replaceForScope(scope, [standalone]);
        assert.strictEqual(manager.hasStandaloneDiagnosticsForEditedFiles(), false);
        await editDocument(document);
        await document.save();
        manager.replaceForScope(output, []);
        assertPublishedFinding(manager, fileUri, 'NEW');
        manager.replaceForScope(project, []);
        assertPublishedFinding(manager, fileUri, 'NEW');
        manager.replaceForScope({ ...project, externalRoots: [] }, []);
        assertPublishedFinding(manager, fileUri, 'NEW');
        manager.replaceProjects([{ projectUri, findings: [] }]);
        assert.strictEqual(manager.hasStandaloneDiagnosticsForEditedFiles(), true);
        assertPublishedFinding(manager, fileUri, 'NEW');
      }

      manager.replaceForScope(artifact, [standalone]);
      const withoutLine = createFinding(fileUri, { location: { fullPath: fileUri.fsPath } });
      manager.replaceForScope(project, [withoutLine]);
      manager.replaceProjects([{ projectUri, findings: [withoutLine] }]);
      assertPublishedFinding(manager, fileUri, 'NEW');
      manager.replaceForScope(artifact, []);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);

      manager.replaceForScope(artifact, [standalone]);
      manager.replaceForScope(output, [createFinding(fileUri)]);
      manager.replaceForScope(artifact, []);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');

      manager.replaceForScope(artifact, [standalone]);
      await editDocument(document);
      manager.replaceProjects([{ projectUri, findings: [createFinding(fileUri)] }]);
      assert.strictEqual(manager.hasStandaloneDiagnosticsForEditedFiles(), false);
      await document.save();
      manager.replaceForScope(artifact, []);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');

      manager.replaceForScope(artifact, [standalone]);
      manager.replaceForScope(project, [createFinding(fileUri)]);
      manager.replaceForScope(artifact, []);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      manager.replaceForScope({ ...project, externalRoots: [] }, []);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);

      manager.replaceForScope({ kind: 'file', uri: fileUri }, [standalone]);
      manager.replaceForScope(artifact, [withoutLine]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
    } finally {
      manager.dispose();
    }
  });

  it('publishes folder analysis diagnostics on child source files', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri } = await createTempJavaFile('src/main/java/demo/Repro.java');
      await fs.writeFile(fileUri.fsPath, '    class Example {}\n', 'utf8');

      manager.replaceForScope({ kind: 'folder', uri: rootUri }, [createFinding(fileUri)]);

      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      await vscode.workspace.openTextDocument(fileUri);
      assert.strictEqual(spotbugsDiagnostics(fileUri)[0].range.start.character, 4);
      assert.strictEqual(spotbugsDiagnostics(rootUri).length, 0);
    } finally {
      manager.dispose();
    }
  });

  describe('folder aliases', () => {
    let manager: SpotBugsDiagnosticsManager;
    let fixture: Awaited<ReturnType<typeof createAliasFixture>>;

    beforeEach(async () => {
      manager = new SpotBugsDiagnosticsManager();
      fixture = await createAliasFixture();
    });

    afterEach(() => manager.dispose());

    async function createAliasFixture() {
      const { rootUri, fileUri } = await createTempJavaFile('src/main/java/demo/Broken.java');
      const src = vscode.Uri.joinPath(rootUri, 'src');
      const main = vscode.Uri.joinPath(src, 'main/java');
      const alias = vscode.Uri.joinPath(src, 'test/java');
      const linked = vscode.Uri.joinPath(alias, 'demo/Broken.java');
      const bin = path.join(rootUri.fsPath, 'bin');
      await fs.mkdir(path.dirname(alias.fsPath), { recursive: true });
      await fs.symlink(main.fsPath, alias.fsPath, 'junction');
      const scope = async (uri: vscode.Uri, root = uri, outputRoot = bin) => ({
        kind: 'folder' as const,
        uri,
        analyzedClassNames: new Set(['demo.Broken']),
        folderOwner: {
          folder: uri,
          realFolder: await fs.realpath(uri.fsPath),
          outputRoot,
          roots: [{ root: root.fsPath, canLink: true }],
        },
      });
      return {
        rootUri,
        fileUri,
        alias,
        linked,
        scope,
        parent: await scope(src, main),
        child: await scope(alias),
        original: await scope(main),
      };
    }

    function finding(uri: vscode.Uri, className = 'demo.Broken', startLine = 1) {
      return createFinding(uri, {
        className,
        location: { fullPath: uri.fsPath, realSourcePath: 'demo/Broken.java', startLine },
      });
    }

    function movedFinding(folder: vscode.Uri, realSourcePath: string, startLine = 1) {
      const uri = vscode.Uri.joinPath(folder, realSourcePath);
      return createFinding(uri, {
        className: 'demo.Different',
        location: { fullPath: uri.fsPath, realSourcePath, startLine },
      });
    }

    async function refresh(scope: FolderDiagnosticScope, findings: Finding[] = []) {
      const prepared = await manager.prepareFolderScope(scope, findings);
      manager.replaceForScope(prepared, findings);
    }

    it('clears unreported aliases only for matching outputs', async () => {
      const { rootUri, fileUri, linked, parent, child, original, scope } = fixture;
      manager.replaceForScope(parent, [finding(fileUri)]);
      await vscode.workspace.openTextDocument(fileUri);
      const [old] = spotbugsDiagnostics(fileUri);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');

      await refresh({ ...child, analyzedClassNames: new Set() });
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      await refresh({ ...child, analyzedClassNames: undefined }, [finding(linked)]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, old), undefined);
      assertPublishedFinding(manager, linked, 'NP_ALWAYS_NULL');

      await refresh({ ...original, analyzedClassNames: undefined });
      const otherBin = path.join(rootUri.fsPath, 'test-bin');
      await refresh(await scope(original.uri, original.uri, otherBin));
      assertPublishedFinding(manager, linked, 'NP_ALWAYS_NULL');
      await refresh(original);
      assert.deepStrictEqual(spotbugsDiagnostics(linked), []);
    });

    it('clears a secondary class only when the runner analyzed it', async () => {
      const { fileUri, parent, child } = fixture;
      const secondary = finding(fileUri, 'demo.Different');
      manager.replaceForScope(parent, [secondary]);

      await refresh(child);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      await refresh({ ...child, analyzedClassNames: new Set(['demo.Different']) });
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
    });

    it('replaces a moved class only once its new file has publishable diagnostics', async () => {
      const { fileUri, parent, original, child } = fixture;
      const className = 'demo.Different';
      const realSourcePath = 'demo/Different.java';
      const analyzedClassNames = new Set([className]);
      for (const scope of [original, child]) {
        manager.clearAll();
        manager.replaceForScope(parent, [finding(fileUri, className)]);
        const moved = vscode.Uri.joinPath(scope.uri, realSourcePath);
        const atLine = (line: number) => movedFinding(scope.uri, realSourcePath, line);

        await refresh({ ...scope, analyzedClassNames }, [atLine(0)]);
        assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
        assert.deepStrictEqual(spotbugsDiagnostics(moved), []);

        await refresh({ ...scope, analyzedClassNames }, [atLine(1), atLine(2)]);
        assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
        assert.strictEqual(spotbugsDiagnostics(moved).length, 2);
      }
    });

    it('preserves diagnostics for uncertain or cross-package moves', async () => {
      const { fileUri, parent, child, alias } = fixture;
      const className = 'demo.Different';
      const next = movedFinding(alias, 'demo/Different.java');
      const other = movedFinding(alias, 'demo/Other.java');
      const unresolved = createFinding(fileUri, {
        className,
        location: { sourceResolution: 'unresolved' },
      });
      const checked = { ...child, analyzedClassNames: new Set([className]) };
      manager.replaceForScope(parent, [finding(fileUri, className)]);
      for (const findings of [
        [next, other, next],
        [unresolved, next],
        [next, unresolved],
        [movedFinding(alias, 'other/Different.java')],
      ]) {
        await refresh(checked, findings);
        assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      }
      await refresh(child, [next]);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      await refresh({ ...child, preserveUnreported: true, analyzedClassNames: undefined }, [next]);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      await refresh(checked, [next]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
    });

    it('keeps unreported aliases without blocking confirmed moves', async () => {
      const { fileUri, parent, child, alias } = fixture;
      const stable = finding(fileUri, 'demo.Stable');
      const unreported = finding(fileUri, 'demo.Unreported');
      const moved = movedFinding(alias, 'demo/Different.java');
      const movedUri = vscode.Uri.joinPath(alias, 'demo/Different.java');
      const checked = {
        ...child,
        analyzedClassNames: new Set(['demo.Different', 'demo.Stable', 'demo.Unreported']),
      };
      // An unresolved finding may have no class name to index.
      for (const className of ['demo.Stable', undefined]) {
        manager.clearAll();
        manager.replaceForScope(parent, [finding(fileUri, 'demo.Different'), stable, unreported]);
        const unresolved = createFinding(fileUri, {
          className,
          location: { sourceResolution: 'unresolved' },
        });
        await refresh(checked, [moved, unresolved]);
        const retained = spotbugsDiagnostics(fileUri).map((d) =>
          manager.getFindingForDiagnostic(fileUri, d),
        );
        assert.strictEqual(retained.length, 2);
        assert.ok(retained.includes(stable));
        assert.ok(retained.includes(unreported));
        assertPublishedFinding(manager, movedUri, 'NP_ALWAYS_NULL');
      }

      await refresh(checked, [moved]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
      assertPublishedFinding(manager, movedUri, 'NP_ALWAYS_NULL');
    });

    it('preserves the original diagnostic if the selected link changes targets', async () => {
      const { rootUri, fileUri, alias, parent, child } = fixture;
      manager.replaceForScope(parent, [finding(fileUri)]);
      const other = path.join(rootUri.fsPath, 'other');
      await fs.mkdir(other);
      await fs.unlink(alias.fsPath);
      await fs.symlink(other, alias.fsPath, 'junction');

      await refresh(child);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
    });

    it('preserves missing inner classes and their edit state', async () => {
      const { fileUri, linked, parent, child } = fixture;
      const document = await vscode.workspace.openTextDocument(fileUri);
      const outer = finding(fileUri);
      const helper = finding(fileUri, 'demo.Broken$Helper');
      manager.replaceForScope(parent, [outer, helper]);
      await editDocument(document);
      await document.save();
      const previous = spotbugsDiagnostics(fileUri);
      await refresh(child, [finding(linked)]);
      const retained = spotbugsDiagnostics(fileUri);
      assert.strictEqual(retained.length, 1);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, retained[0]), helper);
      assert.strictEqual(manager.getFindingForSourceEdit(fileUri, retained[0]), undefined);
      assert.ok(
        previous.every((diagnostic) => !manager.getFindingForDiagnostic(fileUri, diagnostic)),
      );
      assertPublishedFinding(manager, linked, 'NP_ALWAYS_NULL');
    });

    it('keeps only the reported class when its finding has no line', async () => {
      const { fileUri, linked, parent, child } = fixture;
      const analyzedClassNames = new Set(['demo.Broken', 'demo.Broken$Helper']);
      const outer = finding(fileUri);
      const helper = finding(fileUri, 'demo.Broken$Helper');
      for (const remaining of [outer, helper]) {
        manager.replaceForScope(parent, [outer, helper]);
        await refresh({ ...child, analyzedClassNames }, [finding(linked, remaining.className, 0)]);
        const retained = spotbugsDiagnostics(fileUri);
        assert.strictEqual(retained.length, 1);
        assert.strictEqual(manager.getFindingForDiagnostic(fileUri, retained[0]), remaining);
        assert.deepStrictEqual(spotbugsDiagnostics(linked), []);
      }
    });

    it('requires a publishable replacement for the same class', async () => {
      const { fileUri, linked, parent, child } = fixture;
      const outer = finding(fileUri);
      const helper = finding(fileUri, 'demo.Broken$Helper');
      manager.replaceForScope(parent, [outer, helper]);
      await refresh(child, [
        finding(linked, 'demo.Broken', 0),
        finding(linked, 'demo.Broken$Helper'),
      ]);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      const [diagnostic] = spotbugsDiagnostics(fileUri);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, diagnostic), outer);
      assertPublishedFinding(manager, linked, 'NP_ALWAYS_NULL');
    });

    it('keeps a line-less warning on the same URI until a complete rerun clears it', async () => {
      const { fileUri, linked, parent, child } = fixture;
      manager.replaceForScope(parent, [finding(fileUri)]);
      const previous = finding(linked);
      await refresh(child, [previous]);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);

      await refresh(child, [finding(linked, 'demo.Broken', 0)]);
      assertPublishedFinding(manager, linked, 'NP_ALWAYS_NULL');
      const [diagnostic] = spotbugsDiagnostics(linked);
      assert.strictEqual(manager.getFindingForDiagnostic(linked, diagnostic), previous);
      await refresh(child);
      assert.deepStrictEqual(spotbugsDiagnostics(linked), []);
    });

    it('uses only fresh diagnostics to replace alias warnings', async () => {
      const { alias, child, original, fileUri } = fixture;
      const className = 'demo.Different';
      const source = 'demo/Different.java';
      const checked = { ...child, analyzedClassNames: new Set([className]) };
      const partial = { ...original, preserveUnreported: true, analyzedClassNames: undefined };

      await refresh(checked, [movedFinding(alias, source)]);
      await refresh(partial, [finding(fileUri, className)]);
      // Retaining the first warning must leave the second one intact.
      await refresh(checked, [movedFinding(alias, source, 0)]);
      assertPublishedFinding(manager, vscode.Uri.joinPath(alias, source), 'NP_ALWAYS_NULL');
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
    });

    it('merges partial results and clears deleted classes on success', async () => {
      const { linked, child } = fixture;
      const helper = finding(linked, 'demo.Broken$Helper');
      const document = await vscode.workspace.openTextDocument(linked);
      manager.replaceForScope(child, [finding(linked), helper]);
      await editDocument(document);
      await document.save();
      const partial = { ...child, analyzedClassNames: undefined, preserveUnreported: true };
      const current = finding(linked);
      await refresh(partial, [current]);
      const entries = spotbugsDiagnostics(linked);
      assert.strictEqual(entries.length, 2);
      const retained = entries.find((d) => manager.getFindingForDiagnostic(linked, d) === helper);
      assert.ok(retained);
      assert.strictEqual(manager.getFindingForSourceEdit(linked, retained), undefined);
      assert.ok(entries.some((d) => manager.getFindingForDiagnostic(linked, d) === current));

      await refresh(child, [current, finding(linked, 'demo.Broken$Helper', 0)]);
      assert.strictEqual(spotbugsDiagnostics(linked).length, 2);
      await refresh(child, [current]);
      assertPublishedFinding(manager, linked, 'NP_ALWAYS_NULL');
      const [diagnostic] = spotbugsDiagnostics(linked);
      assert.strictEqual(manager.getFindingForDiagnostic(linked, diagnostic), current);
    });

    it('preserves diagnostics when a package is selected as a different source root', async () => {
      const { fileUri, alias, scope, parent } = fixture;
      const pkg = vscode.Uri.joinPath(alias, 'demo');
      manager.replaceForScope(parent, [finding(fileUri)]);
      await refresh(await scope(pkg));
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
    });

    it('preserves diagnostics claimed by a newer publisher', async () => {
      const { rootUri, fileUri, parent, child } = fixture;
      const outer = finding(fileUri);
      manager.replaceForScope(parent, [outer]);
      const pending = await manager.prepareFolderScope(child, []);
      // Even the same finding and owner get a new entry when published again.
      manager.replaceForScope(parent, [outer]);
      manager.replaceForScope(pending, []);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');

      const artifact = {
        kind: 'returned-files' as const,
        uri: vscode.Uri.joinPath(rootUri, 'a.jar'),
      };
      for (const newer of [{ kind: 'file' as const, uri: fileUri }, artifact]) {
        manager.replaceForScope(parent, [finding(fileUri)]);
        manager.replaceForScope(newer, [finding(fileUri)]);
        await refresh(child);
        assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
      }
      manager.replaceForScope(artifact, []);
      assert.deepStrictEqual(spotbugsDiagnostics(fileUri), []);
      manager.replaceAll([{ projectUri: rootUri.toString(), findings: [finding(fileUri)] }]);
      await refresh(child);
      assertPublishedFinding(manager, fileUri, 'NP_ALWAYS_NULL');
    });
  });

  it('replaces in-folder diagnostics while preserving prefix-siblings and ignoring out-of-scope findings', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { rootUri, fileUri: staleUri } = await createTempJavaFile(
        'src/main/java/demo/InScope.java',
      );
      const { fileUri: currentUri } = await createTempJavaFile(
        'src/main/java/demo/Current.java',
        rootUri.fsPath,
      );
      const siblingRoot = `${rootUri.fsPath}-sibling`;
      const { fileUri: siblingUri } = await createTempJavaFile(
        'src/main/java/demo/Outside.java',
        siblingRoot,
      );
      const currentFinding = createFinding(currentUri, {
        patternId: 'CURRENT_FOLDER_SCOPE',
        type: 'CURRENT_FOLDER_SCOPE',
      });

      manager.replaceAll([
        {
          projectUri: rootUri.toString(),
          findings: [createFinding(staleUri), createFinding(siblingUri)],
        },
      ]);
      const stale = spotbugsDiagnostics(staleUri);
      assert.strictEqual(stale.length, 1);
      assert.strictEqual(spotbugsDiagnostics(siblingUri).length, 1);

      manager.replaceForScope({ kind: 'folder', uri: rootUri }, [
        currentFinding,
        createFinding(siblingUri, {
          patternId: 'OUT_OF_SCOPE_FOLDER_SCOPE',
          type: 'OUT_OF_SCOPE_FOLDER_SCOPE',
        }),
      ]);

      assert.strictEqual(spotbugsDiagnostics(staleUri).length, 0);
      assert.strictEqual(manager.getFindingForDiagnostic(staleUri, stale[0]), undefined);
      await vscode.workspace.openTextDocument(staleUri);
      assert.deepStrictEqual(spotbugsDiagnostics(staleUri), []);
      assertPublishedFinding(manager, currentUri, 'CURRENT_FOLDER_SCOPE');
      assertPublishedFinding(manager, siblingUri, 'NP_ALWAYS_NULL');
    } finally {
      manager.dispose();
    }
  });

  it('clears stale returned-files diagnostics on same and parent bytecode reruns', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const parentTargetUri = vscode.Uri.file(path.join(os.tmpdir(), 'spotbugs-target', 'classes'));
      const childTargetUri = vscode.Uri.file(path.join(parentTargetUri.fsPath, 'demo'));
      const { rootUri, fileUri: firstUri } = await createTempJavaFile(
        'src/main/java/demo/First.java',
      );
      const { fileUri: secondUri } = await createTempJavaFile(
        'src/main/java/demo/Second.java',
        rootUri.fsPath,
      );
      const { fileUri: childOwnedUri } = await createTempJavaFile(
        'src/main/java/demo/ChildOwned.java',
        rootUri.fsPath,
      );
      const oldFirstFinding = createFinding(firstUri, {
        patternId: 'OLD_RETURNED_FILES',
        type: 'OLD_RETURNED_FILES',
      });
      const newFirstFinding = createFinding(firstUri, {
        patternId: 'NEW_RETURNED_FILES',
        type: 'NEW_RETURNED_FILES',
      });

      manager.replaceForScope({ kind: 'returned-files', uri: parentTargetUri }, [
        oldFirstFinding,
        createFinding(secondUri),
      ]);
      manager.replaceForScope({ kind: 'returned-files', uri: childTargetUri }, [
        createFinding(childOwnedUri),
      ]);
      const [second] = spotbugsDiagnostics(secondUri);
      const [child] = spotbugsDiagnostics(childOwnedUri);
      assert.ok(second && child);
      manager.replaceForScope({ kind: 'returned-files', uri: parentTargetUri }, [newFirstFinding]);

      assertPublishedFinding(manager, firstUri, 'NEW_RETURNED_FILES');
      assert.strictEqual(spotbugsDiagnostics(secondUri).length, 0);
      assert.strictEqual(manager.getFindingForDiagnostic(secondUri, second), undefined);
      assert.strictEqual(spotbugsDiagnostics(childOwnedUri).length, 0);
      assert.strictEqual(manager.getFindingForDiagnostic(childOwnedUri, child), undefined);
    } finally {
      manager.dispose();
    }
  });

  it('resolves only current diagnostics even with identical code, range and summary', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const { fileUri } = await createTempJavaFile('src/Overloads.java');
      const intOverload = createFinding(fileUri, { methodName: 'fail', methodSignature: '(I)I' });
      const stringOverload = createFinding(fileUri, {
        methodName: 'fail',
        methodSignature: '(Ljava/lang/String;)I',
      });
      manager.updateForFile(fileUri, [intOverload, stringOverload]);

      const [first, second] = spotbugsDiagnostics(fileUri);
      assert.notStrictEqual(first, second);
      assert.deepStrictEqual(first, second);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, first), intOverload);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, second), stringOverload);

      manager.updateForFile(fileUri, [stringOverload]);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, first), undefined);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, second), undefined);
      const [current] = spotbugsDiagnostics(fileUri);
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, current), stringOverload);

      manager.clearAll();
      assert.strictEqual(manager.getFindingForDiagnostic(fileUri, current), undefined);
    } finally {
      manager.dispose();
    }
  });

  it('does not let older returned-files clearing remove newer file-scope diagnostics', async () => {
    const manager = new SpotBugsDiagnosticsManager();
    try {
      const olderTargetUri = vscode.Uri.file(
        path.join(os.tmpdir(), 'spotbugs-target', 'classes-a'),
      );
      const { fileUri } = await createTempJavaFile('src/main/java/demo/Repro.java');
      const newerFinding = createFinding(fileUri, {
        patternId: 'NEW_FILE_SCOPE',
        type: 'NEW_FILE_SCOPE',
      });

      manager.replaceForScope({ kind: 'returned-files', uri: olderTargetUri }, [
        createFinding(fileUri, {
          patternId: 'OLD_RETURNED_FILES',
          type: 'OLD_RETURNED_FILES',
        }),
      ]);
      manager.replaceForScope({ kind: 'file', uri: fileUri }, [newerFinding]);
      manager.replaceForScope({ kind: 'returned-files', uri: olderTargetUri }, []);

      assertPublishedFinding(manager, fileUri, 'NEW_FILE_SCOPE');
    } finally {
      manager.dispose();
    }
  });
});

function createSourceWatcher() {
  const changed = new vscode.EventEmitter<vscode.Uri>();
  const created = new vscode.EventEmitter<vscode.Uri>();
  const deleted = new vscode.EventEmitter<vscode.Uri>();
  return {
    changed,
    created,
    deleted,
    ignoreChangeEvents: false,
    ignoreCreateEvents: false,
    ignoreDeleteEvents: false,
    onDidChange: changed.event,
    onDidCreate: created.event,
    onDidDelete: deleted.event,
    disposeCalls: 0,
    dispose() {
      this.disposeCalls += 1;
      changed.dispose();
      created.dispose();
      deleted.dispose();
    },
  };
}

async function editDocument(document: vscode.TextDocument): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.insert(document.uri, document.lineAt(0).range.end, ' // changed');
  assert.ok(await vscode.workspace.applyEdit(edit));
}

async function openTempJavaDocument(contents = 'class Example {}\n'): Promise<vscode.TextDocument> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spotbugs-diagnostic-docs-'));
  cleanupPath(tempDir);

  const targetFile = path.join(tempDir, 'Example.java');
  await fs.writeFile(targetFile, contents, 'utf8');
  return vscode.workspace.openTextDocument(vscode.Uri.file(targetFile));
}

async function createTempJavaFile(
  relativePath: string,
  existingRoot?: string,
): Promise<{ rootUri: vscode.Uri; fileUri: vscode.Uri }> {
  const tempDir =
    existingRoot ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'spotbugs-scoped-diags-')));
  cleanupPath(tempDir);

  const targetFile = path.join(tempDir, relativePath);
  await fs.mkdir(path.dirname(targetFile), { recursive: true });
  await fs.writeFile(targetFile, 'class Example {}\n', 'utf8');
  const fileUri = vscode.Uri.file(targetFile);
  return {
    rootUri: vscode.Uri.file(tempDir),
    fileUri,
  };
}

function quickFixes(
  provider: SpotBugsDiagnosticCodeActionProvider,
  document: vscode.TextDocument,
  diagnostics: vscode.Diagnostic[],
) {
  const source = new vscode.CancellationTokenSource();
  try {
    return provider.provideCodeActions(
      document,
      diagnostics[0].range,
      {
        diagnostics,
        only: vscode.CodeActionKind.QuickFix,
        triggerKind: vscode.CodeActionTriggerKind.Invoke,
      },
      source.token,
    );
  } finally {
    source.dispose();
  }
}

function publishedFindingsAt(
  manager: SpotBugsDiagnosticsManager,
  uri: vscode.Uri,
  position: vscode.Position,
) {
  return spotbugsDiagnostics(uri)
    .filter((diagnostic) => diagnostic.range.contains(position))
    .map((diagnostic) => manager.getFindingForDiagnostic(uri, diagnostic));
}

function assertPublishedFinding(
  manager: SpotBugsDiagnosticsManager,
  uri: vscode.Uri,
  patternId: string,
): void {
  const diagnostics = spotbugsDiagnostics(uri);
  assert.strictEqual(diagnostics.length, 1);
  assert.strictEqual(diagnosticCodeValue(diagnostics[0]), patternId);

  assert.ok(diagnostics[0].range.contains(new vscode.Position(0, 0)));
  assert.strictEqual(manager.getFindingForDiagnostic(uri, diagnostics[0])?.patternId, patternId);
}

function diagnosticCodeValue(diagnostic: vscode.Diagnostic): unknown {
  const code = diagnostic.code;
  return code && typeof code === 'object' && 'value' in code ? code.value : code;
}

function spotbugsDiagnostics(uri: vscode.Uri): vscode.Diagnostic[] {
  return vscode.languages.getDiagnostics(uri).filter(isSpotBugsDiagnostic);
}

function cleanupPath(targetPath: string): void {
  cleanupPaths.add(targetPath);
}

async function removeTempFiles(): Promise<void> {
  for (const targetPath of [...cleanupPaths]) {
    await fs.rm(targetPath, { recursive: true, force: true });
    cleanupPaths.delete(targetPath);
  }
}

function createFinding(uri: vscode.Uri, overrides: Partial<Finding> = {}): Finding {
  return {
    patternId: 'NP_ALWAYS_NULL',
    type: 'NP_ALWAYS_NULL',
    abbrev: 'NP',
    message: 'NP: Value is always null in Example.test()',
    helpUri: overrides.helpUri,
    location: {
      fullPath: uri.fsPath,
      startLine: 1,
      endLine: 1,
    },
    ...overrides,
  };
}
