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

function readyProvider(
  overrides: {
    scope?: AnalysisResultScope;
    findings?: AnalysisReportRun['findings'];
    runs?: AnalysisReportRun[];
  } = {},
): SpotBugsTreeDataProvider {
  const findings = overrides.findings ?? baseRun.findings;
  return {
    getResultScope: () =>
      overrides.scope ?? {
        kind: 'workspace',
        workspaceFolderUris: [vscode.Uri.file(workspaceRoot) as unknown as Uri],
      },
    getReportRuns: () => overrides.runs ?? [{ ...baseRun, findings }],
  } as SpotBugsTreeDataProvider;
}
