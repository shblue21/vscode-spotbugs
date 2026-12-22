import * as assert from 'assert';
import * as path from 'path';
import type { Uri } from 'vscode';
import type { Finding } from '../model/finding';
import type { SpotBugsTreeDataProvider } from '../ui/spotbugsTreeDataProvider';
import { NO_CLASS_TARGETS_CODE } from '../workspace/analysisTargetCodes';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const { exportHtmlReport, exportSarifReport } =
  require('../commands/export') as typeof import('../commands/export');
const treeModule =
  require('../ui/spotbugsTreeDataProvider') as typeof import('../ui/spotbugsTreeDataProvider');

function file(value: string): Uri {
  return vscode.Uri.file(value) as unknown as Uri;
}

function run(resource: string, ...findings: Finding[]) {
  const results = findings.map((finding) => ({ ruleId: finding.type }));
  return {
    projectUri: file(resource).toString(),
    findings,
    nativeSarif: JSON.stringify({ version: '2.1.0', runs: [{ results }] }),
  };
}

describe('report export defaults', () => {
  const a = { name: 'Alpha', uri: vscode.Uri.file('/a') };
  const b = { name: 'Bravo', uri: vscode.Uri.file('/b') };
  const first: Finding = { patternId: 'X', type: 'X', message: 'first', location: {} };
  const second: Finding = { patternId: 'Y', type: 'Y', message: 'second', location: {} };
  const timestamp = /-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?=\.(?:html|sarif)$)/;
  const htmlPath = '/chosen/report.html';
  const sarifPath = '/chosen/report.sarif';
  const defaults: (string | undefined)[] = [];
  const saved = new Map<string, string>();
  let tree: SpotBugsTreeDataProvider;

  beforeEach(() => {
    resetVscodeMock();
    tree = new treeModule.SpotBugsTreeDataProvider();
    vscode.workspace.workspaceFile = vscode.Uri.file('/reports/shop.code-workspace');
    vscode.workspace.workspaceFolders = [a, b];
    vscode.workspace.getWorkspaceFolder = (uri) =>
      vscode.workspace.workspaceFolders
        .filter(
          ({ uri: root }) => uri.fsPath === root.fsPath || uri.fsPath.startsWith(root.fsPath + '/'),
        )
        .sort((left, right) => right.uri.fsPath.length - left.uri.fsPath.length)[0];
    vscode.workspace.fs.writeFile = async (uri, content) => {
      saved.set(uri.fsPath, Buffer.from(content).toString('utf8'));
    };
  });

  async function exportBoth(element?: unknown, cancel = false) {
    defaults.length = 0;
    saved.clear();
    let destination = htmlPath;
    vscode.window.showSaveDialog = async ({ defaultUri }) => {
      defaults.push(defaultUri && path.posix.normalize(defaultUri.fsPath).replace(timestamp, ''));
      return cancel ? undefined : vscode.Uri.file(destination);
    };
    await exportHtmlReport(tree, element);
    destination = sarifPath;
    await exportSarifReport(tree, element);
  }

  async function checkBoth(base: string | undefined, element?: unknown) {
    await exportBoth(element);
    assert.deepStrictEqual(defaults, [base && base + '.html', base && base + '.sarif']);
    assert.deepStrictEqual([...saved.keys()], [htmlPath, sarifPath]);
  }

  it('uses the resource owner or a directly opened folder', async () => {
    tree.showResults([first], file('/b/app.jar'), [run('/b/app.jar', first)]);
    await checkBoth('/b/spotbugs-report-b');
    vscode.workspace.workspaceFolders = [a];
    await checkBoth('/reports/spotbugs-report-shop');
    vscode.workspace.workspaceFile = vscode.Uri.parse('untitled:123');
    await checkBoth(undefined);
    vscode.workspace.workspaceFile = undefined;
    await checkBoth('/a/spotbugs-report-a');

    await exportBoth(undefined, true);
    assert.strictEqual(defaults.length, 2);
    assert.strictEqual(saved.size, 0);
  });

  it('preserves the opened folder name for linked projects', async () => {
    vscode.workspace.workspaceFile = undefined;
    vscode.workspace.workspaceFolders = [b];
    tree.showWorkspaceResults([run('/physical-project', first)], [file('/b')]);
    await checkBoth('/b/spotbugs-report-b');

    vscode.workspace.workspaceFolders = [a];
    await checkBoth(undefined);
  });

  it('exports a successful project without findings in both formats', async () => {
    tree.showWorkspaceResults([run('/b')], [file('/a'), file('/b')]);
    await checkBoth('/b/spotbugs-report-b');

    const html = saved.get(htmlPath);
    assert.ok(html);
    assert.ok(html.includes('Project: b'));
    assert.match(html.replace(/<[^>]+>/g, ' '), /Total\s+0\b/);
    const sarif = saved.get(sarifPath);
    assert.ok(sarif);
    assert.deepStrictEqual(JSON.parse(sarif).runs, [{ results: [] }]);
  });

  it('uses selected runs for both formats without changing native SARIF indices', async () => {
    tree.showWorkspaceResults(
      [run('/a', { ...first }), run('/b', first, second)],
      [file('/a'), file('/b')],
    );
    await checkBoth('/reports/spotbugs-report-shop');
    tree.setSearchQuery('second');
    await checkBoth('/b/spotbugs-report-b');
    const html = saved.get(htmlPath);
    assert.ok(html);
    assert.ok(html.includes('Project: b') && !html.includes('Project: a'));
    assert.ok(html.includes('second') && !html.includes('first'));
    const sarif = saved.get(sarifPath);
    assert.ok(sarif);
    assert.deepStrictEqual(JSON.parse(sarif).runs, [{ results: [{ ruleId: 'Y' }] }]);

    tree.setSearchQuery('absent');
    await exportBoth();
    assert.deepStrictEqual(defaults, []);
  });

  it('includes skipped runs only in whole-report defaults', async () => {
    tree.showWorkspaceResults(
      [
        {
          projectUri: file('/a').toString(),
          findings: [],
          errorCode: NO_CLASS_TARGETS_CODE,
        },
        run('/b', second),
      ],
      [file('/a'), file('/b')],
    );
    await checkBoth('/reports/spotbugs-report-shop');
    await checkBoth('/b/spotbugs-report-b', second);
    vscode.workspace.workspaceFolders = [a];
    await checkBoth('/reports/spotbugs-report-shop', second);
    await checkBoth('/reports/spotbugs-report-shop');
  });

  it('keeps modules in the same root unless their nearest owner changes', async () => {
    const sub = { name: 'Nested', uri: vscode.Uri.file('/a/sub') };
    const modules = [run('/a/sub/api', first), run('/a/sub/lib', second)];
    tree.showWorkspaceResults(modules, [file('/a'), file('/b')]);
    vscode.workspace.workspaceFolders = [a];
    await checkBoth('/a/spotbugs-report-a');
    vscode.workspace.workspaceFolders = [a, sub];
    await checkBoth('/reports/spotbugs-report-shop');
    tree.showWorkspaceResults(modules, [file('/a'), file('/a/sub')]);
    await checkBoth('/a/sub/spotbugs-report-sub');
    vscode.workspace.workspaceFolders = [a];
    await checkBoth('/reports/spotbugs-report-shop');
  });

  it('uses the imported XML location and refuses stale HTML selections', async () => {
    tree.showImportedReport(file('/b/report.xml'), run('/b/report.xml', second));
    await exportBoth(first);
    assert.deepStrictEqual(defaults, []);
    await exportBoth();
    assert.deepStrictEqual(defaults, ['/b/spotbugs-report-b.html']);
  });
});
