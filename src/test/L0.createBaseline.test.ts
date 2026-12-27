import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Uri } from 'vscode';
import type { AnalysisReportRun } from '../model/analysisReport';
import type { AnalysisResultScope } from '../model/analysisResultScope';
import type { SpotBugsTreeDataProvider } from '../ui/spotbugsTreeDataProvider';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const { createBaseline } =
  require('../commands/createBaseline') as typeof import('../commands/createBaseline');

const baselineXml = '<?xml version="1.0"?><BugCollection/>';
const baseRun: AnalysisReportRun = {
  projectUri: 'file:///workspace/project-a',
  findings: [{}] as never,
  baselineXml,
};
let workspaceRoot: string;

describe('create baseline command', () => {
  beforeEach(async () => {
    workspaceRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'spotbugs-create-baseline-'));
    resetVscodeMock({
      workspace: {
        workspaceFolders: [{ name: 'workspace', uri: vscode.Uri.file(workspaceRoot) }],
      },
    } as never);
    (vscode.workspace as unknown as { textDocuments: unknown[] }).textDocuments = [];
  });

  afterEach(async () => {
    await fs.promises.rm(workspaceRoot, { recursive: true, force: true });
  });

  it('previews, writes, configures, and optionally reruns workspace analysis', async () => {
    const existingPath = path.join(workspaceRoot, 'spotbugs-baseline.xml');
    const dirtyPath = path.join(workspaceRoot, 'spotbugs-baseline-2.xml');
    await fs.promises.writeFile(existingPath, 'existing');
    (vscode.workspace as unknown as { textDocuments: unknown[] }).textDocuments = [
      { isDirty: true, uri: vscode.Uri.file(dirtyPath) },
    ];
    let configured: unknown[] | undefined;
    let executed: unknown;
    vscode.workspace.getConfiguration = () =>
      ({
        get: () => ['filters/existing.xml'],
        update: async (...args: unknown[]) => {
          configured = args;
        },
      }) as never;
    vscode.window.showWarningMessage = async () => 'Create Baseline';
    vscode.window.showInformationMessage = async () => 'Run Analysis';
    vscode.commands.executeCommand = async (command: unknown) => {
      executed = command;
    };

    await createBaseline(readyProvider());

    const baselinePath = path.join(workspaceRoot, 'spotbugs-baseline-3.xml');
    assert.strictEqual(await fs.promises.readFile(baselinePath, 'utf8'), baselineXml);
    assert.strictEqual(await fs.promises.readFile(existingPath, 'utf8'), 'existing');
    assert.deepStrictEqual(configured, [
      'filters.excludeBaselineBugsPaths',
      ['filters/existing.xml', 'spotbugs-baseline-3.xml'],
      false,
    ]);
    assert.strictEqual(executed, 'spotbugs.analyzeWorkspace');
  });

  it('registers absolute paths per project in a reordered multi-root workspace', async () => {
    const { a, b, scope } = await multiRoot();
    const child = path.join(a, 'sub');
    await fs.promises.mkdir(child);
    const file = (root: string) => path.join(root, 'spotbugs-baseline.xml');
    const second = path.join(a, 'spotbugs-baseline-2.xml');
    const existing = path.join(b, 'existing.xml');
    const writes: unknown[] = [];
    vscode.workspace.getConfiguration = () =>
      ({
        inspect: () => ({ globalValue: [file(b)], workspaceValue: [existing] }),
        update: async (...args: unknown[]) => writes.push(args),
      }) as never;
    let preview = '';
    vscode.window.showWarningMessage = async (_, options?: { detail: string }) => {
      preview = options?.detail ?? '';
      return 'Create Baseline';
    };
    const runs = [a, child, b, a].map((root, index) => ({
      ...baseRun,
      projectUri: vscode.Uri.file(root).toString(),
      baselineXml: 'xml-' + index,
    }));
    await createBaseline(readyProvider({ scope, runs: [...runs, { ...runs[2], findings: [] }] }));
    const paths = [file(a), second, file(child), file(b)];
    assert.deepStrictEqual(writes, [['filters.projectBaselinePaths', [existing, ...paths], false]]);
    for (const filePath of paths) assert.ok(preview.includes(filePath));
    assert.deepStrictEqual(await Promise.all(paths.map((p) => fs.promises.readFile(p, 'utf8'))), [
      'xml-0',
      'xml-3',
      'xml-1',
      'xml-2',
    ]);
  });

  it('rejects out-of-workspace projects and stops if a folder is removed during confirmation', async () => {
    const { a, scope } = await multiRoot();
    const run = { ...baseRun, projectUri: vscode.Uri.file(a).toString() };
    let prompts = 0;
    vscode.window.showWarningMessage = async () => {
      prompts++;
      vscode.workspace.workspaceFolders.pop();
      return 'Create Baseline';
    };
    await createBaseline(
      readyProvider({
        scope,
        runs: [run, { ...run, projectUri: vscode.Uri.file(workspaceRoot).toString() }],
      }),
    );
    assert.strictEqual(prompts, 0);
    await createBaseline(readyProvider({ scope, runs: [run] }));
    assert.strictEqual(prompts, 1);
    assert.deepStrictEqual(await fs.promises.readdir(a), []);
  });

  for (const destination of ['inside', 'outside']) {
    it(`stops when a project link is redirected ${destination} its workspace folder during confirmation`, async () => {
      const { a, b, scope } = await multiRoot();
      const link = path.join(a, 'module');
      const original = path.join(a, 'original');
      const replacement = path.join(destination === 'inside' ? a : workspaceRoot, 'replacement');
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      await fs.promises.mkdir(original);
      await fs.promises.mkdir(replacement);
      await fs.promises.symlink(original, link, linkType);
      vscode.window.showWarningMessage = async () => {
        await fs.promises.unlink(link);
        await fs.promises.symlink(replacement, link, linkType);
        return 'Create Baseline';
      };
      const runs = [b, link].map((root) => ({
        ...baseRun,
        projectUri: vscode.Uri.file(root).toString(),
      }));
      await createBaseline(readyProvider({ scope, runs }));
      assert.strictEqual(await fs.promises.realpath(link), await fs.promises.realpath(replacement));
      for (const root of [replacement, original, b]) {
        assert.deepStrictEqual(await fs.promises.readdir(root), []);
      }
    });
  }

  it('rolls back earlier projects when a later project file appears during confirmation', async () => {
    const { a, b, scope } = await multiRoot();
    const conflict = path.join(b, 'spotbugs-baseline.xml');
    vscode.window.showWarningMessage = async () => {
      await fs.promises.writeFile(conflict, 'existing');
      return 'Create Baseline';
    };
    const runs = [a, b].map((root) => ({
      ...baseRun,
      projectUri: vscode.Uri.file(root).toString(),
    }));
    await createBaseline(readyProvider({ scope, runs }));
    assert.deepStrictEqual(await fs.promises.readdir(a), []);
    assert.strictEqual(await fs.promises.readFile(conflict, 'utf8'), 'existing');
  });

  it('discards the preview if new results replace it in the same workspace', async () => {
    const provider = readyProvider();
    const replacement = readyProvider();
    vscode.window.showWarningMessage = async () => {
      provider.getResultScope = replacement.getResultScope;
      return 'Create Baseline';
    };
    await createBaseline(provider);
    assert.deepStrictEqual(await fs.promises.readdir(workspaceRoot), []);
  });

  it('rolls back created files if another planned path appears before writing', async () => {
    const conflictingPath = path.join(workspaceRoot, 'spotbugs-baseline-2.xml');
    vscode.window.showWarningMessage = async () => {
      await fs.promises.writeFile(conflictingPath, 'user file');
      return 'Create Baseline';
    };

    const runs = [baseRun, { ...baseRun, projectUri: 'project-b' }];
    await createBaseline(readyProvider({ runs }));

    await assert.rejects(fs.promises.access(path.join(workspaceRoot, 'spotbugs-baseline.xml')));
    assert.strictEqual(await fs.promises.readFile(conflictingPath, 'utf8'), 'user file');
  });

  it('skips baseline creation on cancellation, incomplete results or workspace mismatch', async () => {
    let confirmationCount = 0;
    vscode.window.showWarningMessage = async () => {
      confirmationCount += 1;
      return undefined;
    };
    await createBaseline(readyProvider());
    assert.strictEqual(confirmationCount, 1);
    confirmationCount = 0;
    const currentUri = vscode.workspace.workspaceFolders[0].uri as unknown as Uri;
    const otherFolder = { name: 'other', uri: vscode.Uri.file('/other-workspace') };
    const otherUri = otherFolder.uri as unknown as Uri;
    for (const provider of [
      readyProvider({ scope: { kind: 'workspace', workspaceFolderUris: [currentUri, otherUri] } }),
      readyProvider({ scope: { kind: 'workspace', workspaceFolderUris: [otherUri] } }),
      readyProvider({ scope: { kind: 'resource', resource: currentUri } }),
      readyProvider({
        scope: { kind: 'imported', reportUri: vscode.Uri.file('/ci.xml') as unknown as Uri },
      }),
      readyProvider({ findings: [] }),
      readyProvider({ runs: [] }),
      readyProvider({ runs: [{ ...baseRun, analysisStatus: 'failed' }] }),
      readyProvider({ runs: [baseRun, { ...baseRun, analysisStatus: 'skipped' }] }),
      readyProvider({ runs: [baseRun, { ...baseRun, analysisIncomplete: true }] }),
      readyProvider({ runs: [{ ...baseRun, baselineXml: undefined }] }),
    ]) {
      await createBaseline(provider);
    }
    assert.strictEqual(confirmationCount, 0);

    vscode.workspace.workspaceFolders = [...vscode.workspace.workspaceFolders, otherFolder];
    await createBaseline(readyProvider());
    assert.strictEqual(confirmationCount, 0);
    await assert.rejects(fs.promises.access(path.join(workspaceRoot, 'spotbugs-baseline.xml')));
  });
});

async function multiRoot() {
  const a = path.join(workspaceRoot, 'a');
  const b = path.join(workspaceRoot, 'b');
  await Promise.all([a, b].map((root) => fs.promises.mkdir(root)));
  const folders = [b, a].map((root) => ({ name: path.basename(root), uri: vscode.Uri.file(root) }));
  resetVscodeMock({ workspace: { workspaceFolders: folders } } as never);
  const scope: AnalysisResultScope = {
    kind: 'workspace',
    workspaceFolderUris: folders.map((folder) => folder.uri as unknown as Uri).reverse(),
  };
  return { a, b, scope };
}

function readyProvider(
  overrides: {
    scope?: AnalysisResultScope;
    findings?: AnalysisReportRun['findings'];
    runs?: AnalysisReportRun[];
  } = {},
): SpotBugsTreeDataProvider {
  const findings = overrides.findings ?? baseRun.findings;
  const scope = overrides.scope ?? {
    kind: 'workspace',
    workspaceFolderUris: [vscode.Uri.file(workspaceRoot) as unknown as Uri],
  };
  return {
    getResultScope: () => scope,
    getReportRuns: () => overrides.runs ?? [{ ...baseRun, findings }],
  } as SpotBugsTreeDataProvider;
}
