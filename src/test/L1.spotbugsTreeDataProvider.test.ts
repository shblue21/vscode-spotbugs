import * as assert from 'assert';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';
import type { Finding } from '../model/finding';
import type { Uri } from 'vscode';

const vscode = installVscodeMock();
const resultResource = vscode.Uri.file('/workspace/src/Foo.java') as unknown as Uri;
const workspaceFolder = vscode.Uri.file('/workspace') as unknown as Uri;

describe('spotbugsTreeDataProvider', () => {
  beforeEach(() => {
    resetVscodeMock();
  });

  it('preserves independent native runs for a resource with multiple analysis units', async () => {
    const provider = await createProvider();
    const runs = [
      { projectUri: resultResource.toString(), findings: [] as Finding[], nativeSarif: 'first' },
      { projectUri: resultResource.toString(), findings: [] as Finding[], nativeSarif: 'second' },
    ];
    provider.showResults([], resultResource, runs);
    runs.pop();
    assert.deepStrictEqual(
      provider.getReportRuns().map((run) => run.nativeSarif),
      ['first', 'second'],
    );
    assert.strictEqual(provider.getResultScope()?.kind, 'resource');
  });

  it('renders analysis failure as a distinct tree state', async () => {
    const provider = await createProvider();

    provider.showAnalysisFailure(
      'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
      'ANALYSIS_FAILED',
    );

    const children = await provider.getChildren();

    assert.strictEqual(children.length, 1);
    assert.strictEqual(children[0].label, 'SpotBugs analysis failed: [ANALYSIS_FAILED] boom');
    assert.strictEqual(children[0].description, 'ANALYSIS_FAILED');
    assert.strictEqual(children[0].contextValue, 'spotbugs.message.error');
    assert.deepStrictEqual(provider.getCachedFindings(), []);
    assert.deepStrictEqual(provider.getAllFindings(), []);
  });

  it('keeps workspace project failures visible when all projects fail', async () => {
    const provider = await createProvider();

    provider.showWorkspaceResults(
      [
        {
          projectUri: 'file:///workspace/project-a',
          findings: [],
          error: 'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
          errorCode: 'ANALYSIS_FAILED',
        },
        {
          projectUri: 'file:///workspace/project-b',
          findings: [],
          error: 'SpotBugs could not find compiled classes to analyze.',
          errorCode: 'no-class-targets',
        },
      ],
      [workspaceFolder],
    );

    const children = await provider.getChildren();

    assert.strictEqual(children.length, 2);
    assert.strictEqual(children[0].label, 'project-a');
    assert.strictEqual(
      children[0].description,
      'Failed: SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
    );
    assert.strictEqual(children[1].label, 'project-b');
    assert.strictEqual(
      children[1].description,
      'Skipped: SpotBugs could not find compiled classes to analyze.',
    );
    assert.ok(!children.some((item) => item.label === 'No issues found.'));
    assert.deepStrictEqual(provider.getCachedFindings(), []);
    assert.deepStrictEqual(provider.getAllFindings(), []);
  });

  it('shows incomplete projects alongside failures and skips without claiming a clean result', async () => {
    const provider = await createProvider();
    const partial = {
      projectUri: 'file:///workspace/partial',
      findings: [],
      analysisIncomplete: true,
    };
    provider.showWorkspaceResults(
      [
        { ...partial, projectUri: 'file:///workspace/broken', error: 'Build failed' },
        {
          ...partial,
          projectUri: 'file:///workspace/skipped',
          errorCode: 'no-class-targets',
        },
        partial,
        { projectUri: 'file:///workspace/clean', findings: [] },
      ],
      [workspaceFolder],
    );

    const rows = await provider.getChildren();
    assert.deepStrictEqual(
      rows.map(({ label, description }) => [label, description]),
      [
        ['broken', 'Failed: Build failed'],
        ['skipped', 'Skipped'],
        ['partial', 'Analysis may be incomplete.'],
      ],
    );
    assert.deepStrictEqual(provider.getFindingsForNode(rows[2]), []);
    assert.deepStrictEqual(provider.getAllFindings(), []);
    const [, skipped, incomplete] = provider.getReportRuns();
    assert.strictEqual(skipped.analysisStatus, 'skipped');
    assert.strictEqual(skipped.analysisIncomplete, undefined);
    assert.strictEqual(incomplete.analysisIncomplete, true);
  });

  it('renders workspace project failures before successful finding groups', async () => {
    const provider = await createProvider();

    provider.showWorkspaceResults(
      [
        {
          projectUri: 'file:///workspace/project-a',
          findings: [],
          error: 'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
          errorCode: 'ANALYSIS_FAILED',
        },
        {
          projectUri: 'file:///workspace/project-b',
          findings: [makeFinding()],
        },
      ],
      [workspaceFolder],
    );

    const children = await provider.getChildren();

    assert.strictEqual(children.length, 2);
    assert.strictEqual(children[0].label, 'project-a');
    assert.strictEqual(
      children[0].description,
      'Failed: SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
    );
    assert.strictEqual(children[1].label, 'Correctness (1)');
    assert.deepStrictEqual(provider.getCachedFindings(), [makeFinding()]);
    assert.deepStrictEqual(provider.getAllFindings(), [makeFinding()]);
    const reportRuns = provider.getReportRuns();
    assert.strictEqual(reportRuns.length, 2);
    assert.strictEqual(reportRuns[0].analysisStatus, 'failed');
    assert.strictEqual(reportRuns[1].analysisStatus, undefined);

    provider.setFilter('category', 'Correctness');
    const filteredChildren = await provider.getChildren();

    assert.strictEqual(filteredChildren.length, 2);
    assert.strictEqual(filteredChildren[0].label, 'project-a');
    assert.strictEqual(
      filteredChildren[0].description,
      'Failed: SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
    );
    assert.strictEqual(filteredChildren[1].label, 'Correctness (1)');

    provider.clearFilters();
    const clearedChildren = await provider.getChildren();

    assert.strictEqual(clearedChildren.length, 2);
    assert.strictEqual(clearedChildren[0].label, 'project-a');
    assert.strictEqual(
      clearedChildren[0].description,
      'Failed: SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
    );
    assert.strictEqual(clearedChildren[1].label, 'Correctness (1)');
  });

  it('preserves imported report scope, finding identity and warnings across view changes', async () => {
    const findingInspectorState = await import('../ui/findingInspectorState');
    const { scopeAnalysisReportRuns } = await import('../services/htmlExporter');
    const inspector = new findingInspectorState.FindingInspectorState();
    const provider = await createProvider(() => inspector.clear());
    const reportUri = vscode.Uri.file('/reports/ci.xml') as unknown as Uri;
    const finding = makeFinding();
    const other = makeFinding({ category: 'Performance', message: 'Other finding' });
    provider.showResults([other], resultResource, []);
    inspector.select(other);
    provider.showImportedReport(reportUri, {
      projectUri: reportUri.toString(),
      findings: [finding, other],
      analysisIncomplete: true,
    });
    assert.deepStrictEqual(inspector.current, { status: 'empty' });
    inspector.select(finding);
    provider.setSearchQuery('Null pointer');
    assert.deepStrictEqual(provider.getAllFindings(), [finding]);
    provider.clearSearchQuery();
    provider.setFilter('category', 'Correctness');
    assert.deepStrictEqual(provider.getResultScope(), { kind: 'imported', reportUri });
    assert.strictEqual(provider.getCachedFindings().length, 2);
    assert.strictEqual(inspector.current.finding, finding);
    const runs = scopeAnalysisReportRuns(provider.getReportRuns(), provider.getAllFindings());
    assert.strictEqual(runs[0].findings.length, 1);
    assert.strictEqual(runs[0].findings[0], finding);
    assert.strictEqual(runs[0].analysisIncomplete, true);
    assert.strictEqual((await provider.getChildren())[0].label, 'Analysis may be incomplete.');

    provider.showResults([other], resultResource, []);
    assert.strictEqual(provider.getResultScope()?.kind, 'resource');
    assert.deepStrictEqual(inspector.current, { status: 'empty' });
    assert.deepStrictEqual(provider.getAllFindings(), [other]);
    inspector.dispose();
  });

  it('blocks SARIF for empty and populated imports and releases the scope on reset', async () => {
    const { exportSarifReport } = await import('../commands/export');
    const provider = await createProvider();
    const reportUri = vscode.Uri.file('/reports/empty.xml') as unknown as Uri;
    provider.showImportedReport(reportUri, { projectUri: reportUri.toString(), findings: [] });
    assert.strictEqual((await provider.getChildren())[0].label, 'No issues found.');
    const messages: string[] = [];
    vscode.window.showInformationMessage = async (message) => {
      messages.push(message);
      return undefined;
    };
    await exportSarifReport(provider, undefined);
    provider.showImportedReport(reportUri, {
      projectUri: reportUri.toString(),
      findings: [makeFinding()],
    });
    await exportSarifReport(provider, undefined);
    const unavailable = 'SARIF export is unavailable for imported XML reports.';
    assert.deepStrictEqual(messages, [unavailable, unavailable]);
    provider.showInitialMessage();
    assert.strictEqual(provider.getResultScope(), undefined);
  });

  it('records resource and workspace result scopes explicitly', async () => {
    const provider = await createProvider();

    provider.showResults([], resultResource, []);
    assert.deepStrictEqual(provider.getResultScope(), {
      kind: 'resource',
      resource: resultResource,
    });

    const workspaceFolderUris = [workspaceFolder, vscode.Uri.file('/other') as unknown as Uri];
    provider.showWorkspaceResults([], workspaceFolderUris);
    assert.deepStrictEqual(provider.getResultScope(), {
      kind: 'workspace',
      workspaceFolderUris,
    });
  });

  it('applies search before grouping and exposes visible findings', async () => {
    const provider = await createProvider();
    const visible = makeFinding({
      patternId: 'SQL_INJECTION',
      message: 'SQL: CWE-89 risk',
      cweId: 89,
    });
    const hidden = makeFinding({
      patternId: 'NP_ALWAYS_NULL',
      message: 'NP: Null pointer',
    });

    provider.showResults([hidden, visible], resultResource, []);
    provider.setSearchQuery('CWE-89');

    const children = await provider.getChildren();

    assert.deepStrictEqual(provider.getAllFindings(), [visible]);
    assert.strictEqual(children.length, 1);
    assert.strictEqual(children[0].label, 'Correctness (1)');
  });

  it('applies filters before search and exposes the same visible set to export selection', async () => {
    const selection = await import('../ui/selection');
    const provider = await createProvider();
    const filterOnly = makeFinding({
      patternId: 'NP_ALWAYS_NULL',
      type: 'NP_ALWAYS_NULL',
      category: 'Correctness',
      message: 'NP: Null pointer',
    });
    const searchOnly = makeFinding({
      patternId: 'SQL_INJECTION',
      type: 'SQL_INJECTION',
      category: 'Security',
      message: 'SQL: CWE-89 risk',
      cweId: 89,
    });

    provider.showResults([filterOnly, searchOnly], resultResource, []);
    provider.setFilter('category', 'Correctness');
    provider.setSearchQuery('CWE-89');

    const children = await provider.getChildren();

    assert.strictEqual(children.length, 1);
    assert.strictEqual(children[0].label, 'No cached findings match the current view.');
    assert.strictEqual(children[0].description, 'Category: Correctness | Search: "CWE-89"');
    assert.deepStrictEqual(provider.getAllFindings(), []);
    assert.deepStrictEqual(selection.resolveSpotBugsSelection(provider, undefined), []);
  });

  it('preserves the default category pattern tree and scoped findings', async () => {
    const provider = await createProvider();
    const first = makeFinding({
      patternId: 'NP',
      type: 'NP_NULL_ON_SOME_PATH',
      abbrev: 'NP',
      category: 'Correctness',
      message: 'NP: Null pointer in Foo',
    });
    const second = makeFinding({
      patternId: 'SQL',
      type: 'SQL_INJECTION',
      abbrev: 'SQL',
      category: 'Security',
      message: 'SQL: Injection risk',
    });

    provider.showResults([first, second], resultResource, []);

    const categories = await provider.getChildren();
    assert.strictEqual(categories.length, 2);
    assert.strictEqual(categories[0].label, 'Correctness (1)');
    assert.strictEqual(categories[0].contextValue, 'spotbugs.category');
    assert.deepStrictEqual(provider.getFindingsForNode(categories[0]), [first]);

    const patterns = await provider.getChildren(categories[0]);
    assert.strictEqual(patterns.length, 1);
    assert.strictEqual(patterns[0].contextValue, 'spotbugs.pattern');
    assert.deepStrictEqual(provider.getFindingsForNode(patterns[0]), [first]);

    const leaves = await provider.getChildren(patterns[0]);
    assert.strictEqual(leaves.length, 1);
    assert.strictEqual(leaves[0].contextValue, 'spotbugs.bug');
    assert.deepStrictEqual(provider.getFindingsForNode(leaves[0]), [first]);
  });

  it('renders generic package groups and preserves scoped findings', async () => {
    const findingTreeItem = await import('../ui/findingTreeItem');
    const provider = await createProvider();
    const first = makeFinding({ className: 'com.acme.First' });
    const second = makeFinding({ className: undefined, location: {} });

    provider.showResults([first, second], resultResource, []);
    provider.setGroupBy('package');

    const children = await provider.getChildren();
    assert.strictEqual(children.length, 2);
    assert.ok(children[0] instanceof findingTreeItem.GenericGroupItem);
    assert.strictEqual(children[0].contextValue, 'spotbugs.group');
    assert.deepStrictEqual(provider.getFindingsForNode(children[0]), [first]);
    assert.strictEqual(children[1].label, 'Unknown package (1)');
    assert.deepStrictEqual(provider.getFindingsForNode(children[1]), [second]);
  });

  it('resolves generic group findings for scoped export', async () => {
    const selection = await import('../ui/selection');
    const provider = await createProvider();
    const selected = makeFinding({ className: 'com.acme.Example' });
    const other = makeFinding({ className: 'org.example.Other' });

    provider.showResults([selected, other], resultResource, []);
    provider.setGroupBy('package');

    const children = await provider.getChildren();
    const selectedGroup = children.find((child) => child.label === 'com.acme (1)');

    assert.ok(selectedGroup, 'Expected com.acme package group');
    assert.deepStrictEqual(selection.resolveSpotBugsSelection(provider, selectedGroup), [selected]);
  });

  it('preserves group and sort on new results and resets them on reset', async () => {
    let discardCount = 0;
    const provider = await createProvider(() => discardCount++);

    provider.showResults([makeFinding()], resultResource, []);
    provider.setGroupBy('path');
    provider.setSortBy('rule');
    provider.setSearchQuery('NP');
    provider.setFilter('category', 'Correctness');
    assert.strictEqual(discardCount, 0);
    provider.showResults([makeFinding({ patternId: 'SQL' })], resultResource, []);

    assert.strictEqual(discardCount, 1);
    assert.strictEqual(provider.getGroupBy(), 'path');
    assert.strictEqual(provider.getSortBy(), 'rule');
    assert.strictEqual(provider.getSearchQuery(), '');
    assert.deepStrictEqual(provider.getActiveFilters(), {});

    provider.showInitialMessage();

    assert.strictEqual(provider.getGroupBy(), 'category');
    assert.strictEqual(provider.getSortBy(), 'severityRank');
    assert.strictEqual(provider.getSearchQuery(), '');
  });

  it('preserves group and sort on new workspace results while clearing transient state', async () => {
    const provider = await createProvider();

    provider.showWorkspaceResults(
      [{ projectUri: 'file:///workspace/project-a', findings: [makeFinding()] }],
      [workspaceFolder],
    );
    provider.setGroupBy('path');
    provider.setSortBy('rule');
    provider.setSearchQuery('NP');
    provider.setFilter('category', 'Correctness');

    const nextFinding = makeFinding({ patternId: 'SQL' });
    provider.showWorkspaceResults(
      [
        {
          projectUri: 'file:///workspace/project-a',
          findings: [nextFinding],
          spotbugsVersion: '4.9.8',
          reportSummary: { analyzedClassCount: 1 },
          nativeSarif: '{"version":"2.1.0","runs":[]}',
          baselineXml: '<BugCollection/>',
        },
      ],
      [workspaceFolder],
    );

    assert.strictEqual(provider.getGroupBy(), 'path');
    assert.strictEqual(provider.getSortBy(), 'rule');
    assert.strictEqual(provider.getSearchQuery(), '');
    assert.deepStrictEqual(provider.getActiveFilters(), {});
    assert.strictEqual(provider.getCachedFindings().length, 1);
    const runs = provider.getReportRuns();
    assert.strictEqual(runs[0].findings[0], nextFinding);
    assert.strictEqual(runs[0].spotbugsVersion, '4.9.8');
    assert.deepStrictEqual(runs[0].summary, { analyzedClassCount: 1 });
    assert.strictEqual(runs[0].nativeSarif, '{"version":"2.1.0","runs":[]}');
    assert.strictEqual(runs[0].baselineXml, '<BugCollection/>');
  });

  it('clears transient search and filters during loading, failure, and workspace progress without resetting group or sort', async () => {
    const provider = await createProvider();

    for (const transition of [
      () => provider.showLoading(),
      () => provider.showAnalysisFailure('SpotBugs analysis failed: boom', 'ANALYSIS_FAILED'),
      () => provider.showWorkspaceProgress(['file:///workspace/project-a']),
    ]) {
      provider.showResults([makeFinding()], resultResource, []);
      provider.setGroupBy('path');
      provider.setSortBy('rule');
      provider.setSearchQuery('NP');
      provider.setFilter('category', 'Correctness');

      transition();

      assert.strictEqual(provider.getGroupBy(), 'path');
      assert.strictEqual(provider.getSortBy(), 'rule');
      assert.strictEqual(provider.getSearchQuery(), '');
      assert.deepStrictEqual(provider.getActiveFilters(), {});
      assert.deepStrictEqual(provider.getCachedFindings(), []);
      assert.deepStrictEqual(provider.getAllFindings(), []);
    }
  });

  it('updates progress by selection for duplicate URIs and ignores late results', async () => {
    const provider = await createProvider();
    const projectUri = 'file:///workspace/project-a';

    provider.showWorkspaceProgress([projectUri, projectUri]);
    const progressItems = await provider.getChildren();
    const changedItems: unknown[] = [];
    const disposable = provider.onDidChangeTreeData((item) => changedItems.push(item));

    try {
      provider.markProjectRunning(0);

      const updatedItems = await provider.getChildren();
      assert.strictEqual(updatedItems[0], progressItems[0]);
      assert.strictEqual(updatedItems[0].description, 'Analyzing…');
      assert.deepStrictEqual(changedItems, [progressItems[0]]);

      changedItems.length = 0;
      const skipped = { projectUri, findings: [], errorCode: 'no-class-targets' };
      const incomplete = { projectUri, findings: [makeFinding()], analysisIncomplete: true };
      provider.updateProjectResult(0, skipped);
      provider.updateProjectResult(1, incomplete);
      assert.strictEqual(progressItems[0].description, 'Skipped');
      assert.strictEqual(progressItems[1].description, 'Analysis may be incomplete.');
      assert.deepStrictEqual(changedItems, progressItems);

      changedItems.length = 0;
      provider.updateProjectResult(0, { projectUri, findings: [makeFinding()] });
      provider.updateProjectResult(1, { projectUri, findings: [], error: 'Build failed' });
      assert.strictEqual(progressItems[0].description, 'Done (1)');
      assert.strictEqual(progressItems[1].description, 'Failed: Build failed');
      assert.deepStrictEqual(changedItems, progressItems);

      provider.showWorkspaceCancelled();
      changedItems.length = 0;
      provider.updateProjectResult(0, skipped);

      assert.deepStrictEqual(changedItems, []);
      const cancelledItems = await provider.getChildren();
      assert.strictEqual(cancelledItems[0].label, 'SpotBugs workspace analysis cancelled.');
    } finally {
      disposable.dispose();
    }
  });

  it('clears result data in every non-result content state', async () => {
    let discardCount = 0;
    const provider = await createProvider(() => discardCount++);
    const finding = makeFinding();
    const transitions = [
      () => provider.showInitialMessage(),
      () => provider.showLoading(),
      () => provider.showAnalysisFailure('SpotBugs analysis failed: boom', 'ANALYSIS_FAILED'),
      () => provider.showWorkspaceProgress(['file:///workspace/project-a']),
      () => provider.showWorkspaceCancelled(),
    ];

    for (const transition of transitions) {
      discardCount = 0;
      provider.showResults([finding], resultResource, [
        {
          projectUri: 'file:///workspace/project-a',
          findings: [finding],
        },
      ]);
      assert.strictEqual(discardCount, 0);
      transition();

      assert.strictEqual(discardCount, 1);
      assert.deepStrictEqual(provider.getCachedFindings(), []);
      assert.deepStrictEqual(provider.getAllFindings(), []);
      assert.deepStrictEqual(provider.getReportRuns(), []);
    }
  });

  it('keeps result arrays isolated from caller and getter mutations', async () => {
    const provider = await createProvider();
    const first = makeFinding();
    const second = makeFinding({ patternId: 'SQL_INJECTION' });
    const input = [first];

    const runs = [{ projectUri: 'file:///workspace/project-a', findings: [first] }];
    provider.showResults(input, resultResource, runs);
    runs[0].findings.push(second);
    runs.push({ projectUri: 'file:///workspace/project-b', findings: [second] });
    input.push(second);

    const cached = provider.getCachedFindings();
    const visible = provider.getAllFindings();
    const reportRuns = provider.getReportRuns();
    cached.push(second);
    visible.length = 0;
    reportRuns[0].findings.push(second);

    assert.deepStrictEqual(provider.getCachedFindings(), [first]);
    assert.deepStrictEqual(provider.getAllFindings(), [first]);
    assert.strictEqual(provider.getReportRuns().length, 1);
    assert.deepStrictEqual(provider.getReportRuns()[0].findings, [first]);
  });

  it('keeps no cached results distinct from search and filter empty states', async () => {
    const provider = await createProvider();

    provider.showResults([], resultResource, []);
    provider.setSearchQuery('NP');
    provider.setFilter('category', 'Correctness');

    const children = await provider.getChildren();

    assert.strictEqual(children.length, 1);
    assert.strictEqual(children[0].label, 'No issues found.');
    assert.strictEqual(children[0].description, undefined);
    assert.deepStrictEqual(provider.getCachedFindings(), []);
    assert.deepStrictEqual(provider.getAllFindings(), []);
  });

  it('shows one resource warning and keeps incomplete findings available after filtering', async () => {
    const provider = await createProvider();
    const complete = { projectUri: resultResource.toString(), findings: [] };
    const partial = { ...complete, analysisIncomplete: true };
    provider.showResults([], resultResource, [complete, partial, partial]);
    const rows = await provider.getChildren();
    assert.deepStrictEqual(
      rows.map((row) => row.label),
      ['Analysis may be incomplete.'],
    );
    assert.strictEqual(rows[0].contextValue, 'spotbugs.message');

    const finding = makeFinding();
    provider.showResults([finding], resultResource, [{ ...partial, findings: [finding] }]);
    provider.setFilter('category', 'Performance');
    assert.deepStrictEqual(
      (await provider.getChildren()).map((row) => row.label),
      ['Analysis may be incomplete.', 'No cached findings match the current view.'],
    );
    assert.deepStrictEqual(provider.getAllFindings(), []);
    provider.clearFilters();
    assert.strictEqual(provider.getAllFindings()[0], finding);
    assert.strictEqual(provider.getReportRuns()[0].findings[0], finding);
    assert.strictEqual((await provider.getChildren())[1].label, 'Correctness (1)');
  });

  it('keeps workspace status items visible when search hides all findings', async () => {
    const provider = await createProvider();

    provider.showWorkspaceResults(
      [
        {
          projectUri: 'file:///workspace/project-a',
          findings: [],
          error: 'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
          errorCode: 'ANALYSIS_FAILED',
        },
        {
          projectUri: 'file:///workspace/project-b',
          analysisIncomplete: true,
          findings: [makeFinding({ patternId: 'NP_ALWAYS_NULL', message: 'NP: Null pointer' })],
        },
      ],
      [workspaceFolder],
    );
    provider.setSearchQuery('CWE-89');

    const children = await provider.getChildren();

    assert.strictEqual(children.length, 3);
    assert.strictEqual(children[0].label, 'project-a');
    assert.strictEqual(
      children[0].description,
      'Failed: SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
    );
    assert.strictEqual(children[1].label, 'project-b');
    assert.strictEqual(children[1].description, 'Analysis may be incomplete.');
    assert.strictEqual(children[2].label, 'No cached findings match the current view.');
    assert.strictEqual(children[2].description, 'Search: "CWE-89"');
    assert.deepStrictEqual(provider.getAllFindings(), []);
  });

  it('renders workspace cancellation without clearing group and sort', async () => {
    const provider = await createProvider();

    provider.showResults([makeFinding()], resultResource, []);
    provider.setGroupBy('package');
    provider.setSortBy('rule');
    provider.showWorkspaceProgress(['file:///workspace/project-a']);
    provider.setSearchQuery('NP');
    provider.setFilter('category', 'Correctness');
    provider.showWorkspaceCancelled();

    const children = await provider.getChildren();
    assert.strictEqual(children.length, 1);
    assert.strictEqual(children[0].label, 'SpotBugs workspace analysis cancelled.');
    assert.strictEqual(children[0].contextValue, 'spotbugs.message');
    assert.deepStrictEqual(provider.getCachedFindings(), []);
    assert.deepStrictEqual(provider.getAllFindings(), []);
    assert.strictEqual(provider.getGroupBy(), 'package');
    assert.strictEqual(provider.getSortBy(), 'rule');
    assert.strictEqual(provider.getSearchQuery(), '');
    assert.deepStrictEqual(provider.getActiveFilters(), {});
  });
});

async function createProvider(onResultsDiscarded?: () => void) {
  const treeProviderModule = await import('../ui/spotbugsTreeDataProvider');
  return new treeProviderModule.SpotBugsTreeDataProvider(onResultsDiscarded);
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    patternId: 'NP_ALWAYS_NULL',
    type: 'NP_ALWAYS_NULL',
    abbrev: 'NP',
    category: 'Correctness',
    message: 'NP: Null pointer in Foo',
    location: {
      fullPath: '/workspace/project-b/src/Foo.java',
      startLine: 10,
    },
    ...overrides,
  };
}
