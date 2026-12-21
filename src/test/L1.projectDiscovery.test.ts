import * as assert from 'assert';
import type { Uri } from 'vscode';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const folderPaths = ['/workspace', '/workspace/child', '/other'];
const projectRequest = ['java.execute.workspaceCommand', 'java.project.getAll'];

describe('projectDiscovery', () => {
  const vscode = installVscodeMock();
  const discovery =
    require('../workspace/projectDiscovery') as typeof import('../workspace/projectDiscovery');
  const workspaceFolders = folderPaths.map((name) => ({
    name,
    uri: vscode.Uri.file(name),
  }));
  const folderUris = workspaceFolders.map((folder) => folder.uri) as unknown as readonly Uri[];

  beforeEach(() => {
    resetVscodeMock();
  });

  it('returns resolved project discovery without fallback issues', async () => {
    const calls: unknown[][] = [];
    vscode.commands.executeCommand = async (...args: unknown[]) => {
      calls.push(args);
      return ['file:///workspace/project-a'];
    };

    const result = await discovery.getWorkspaceProjectDiscovery(folderUris);

    assert.deepStrictEqual(result, {
      projectUris: ['file:///workspace/project-a'],
      issues: [],
    });
    assert.deepStrictEqual(calls, [projectRequest]);

    vscode.workspace.workspaceFolders = workspaceFolders;
    assert.deepStrictEqual(await discovery.getProjectRootPaths(), ['/workspace/project-a']);
  });

  it('falls back to all workspace folders in order and retains the discovery failure', async () => {
    const calls: unknown[][] = [];
    vscode.commands.executeCommand = async (...args: unknown[]) => {
      calls.push(args);
      throw new Error('request failed');
    };

    const result = await discovery.getWorkspaceProjectDiscovery(folderUris);

    assert.deepStrictEqual(result, {
      projectUris: ['file:///workspace', 'file:///workspace/child', 'file:///other'],
      issues: [
        {
          code: 'JAVA_LS_REQUEST_FAILED',
          level: 'warn',
          source: 'java-ls',
          phase: 'get-all-projects',
          message: 'Java LS project discovery request failed.',
          cause: 'request failed',
        },
        {
          code: 'WORKSPACE_FALLBACK_USED',
          level: 'info',
          source: 'project-discovery',
          phase: 'workspace-fallback',
          message: 'Workspace-folder fallback was used for project discovery.',
        },
      ],
    });
    assert.deepStrictEqual(calls, [projectRequest]);
  });

  it('uses all folders for an empty Java project list only when fallback is enabled', async () => {
    vscode.workspace.workspaceFolders = workspaceFolders;
    let requests = 0;
    vscode.commands.executeCommand = async () => {
      requests++;
      return [];
    };

    const result = await discovery.getWorkspaceProjectDiscovery(folderUris);
    assert.strictEqual(requests, 1);
    assert.deepStrictEqual(
      result.projectUris,
      folderUris.map((uri) => uri.toString()),
    );
    assert.deepStrictEqual(
      result.issues.map((issue) => issue.code),
      ['JAVA_LS_EMPTY_PROJECT_LIST', 'WORKSPACE_FALLBACK_USED'],
    );
    assert.deepStrictEqual(await discovery.getProjectRootPaths(), folderPaths);
    assert.deepStrictEqual(
      await discovery.getProjectRootPaths({ includeWorkspaceFallback: false }),
      [],
    );
  });
});
