import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CancellationToken, Uri } from 'vscode';
import { pathComparisonKey } from '../workspace/pathIdentity';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const folderPaths = ['/workspace', '/workspace/child', '/other'];
const projectRequest = ['java.execute.workspaceCommand', 'java.project.getAll'];

function assertSearchPattern(pattern: string, entries: string[], suffix = ''): void {
  const prefix = '**/{';
  const ending = '}' + suffix;
  assert.ok(pattern.startsWith(prefix) && pattern.endsWith(ending), pattern);
  const alternatives = pattern.slice(prefix.length, -ending.length).split(',');
  assert.deepStrictEqual(new Set(alternatives), new Set(entries));
}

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
      linkedRoots: new Map(),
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
      linkedRoots: new Map(),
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

  it('adds only nested modules with matching main classes after explicitly registered folders', async () => {
    const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'spotbugs-discovery-'));
    try {
      const root = path.join(temp, 'root');
      const rootUri = (name: string) => vscode.Uri.file(path.join(root, name));
      const markers = [
        'services/api/pom.xml',
        'app/build.gradle.kts',
        'app/build.gradle',
        'tests/pom.xml',
        'archives/build.gradle',
        'mismatchedOutput/pom.xml',
        'registered/pom.xml',
        'linkedOutput/build.gradle',
        'conflictingClasses/pom.xml',
        'mavenJar/pom.xml',
        'kotlinJar/build.gradle.kts',
      ];
      for (const name of [
        ...markers,
        'services/api/target/classes/demo/Api.class',
        'services/api/build/classes/java/main/readme.txt',
        'app/build/classes/kotlin/main/App.class',
        'app/build/classes/java/main/readme.txt',
        'registered/target/classes/R.class',
        'tests/target/test-classes/Test.class',
        'archives/build/classes/java/main/App.jar',
        'mismatchedOutput/build/classes/java/main/Wrong.class',
        'linkedOutput/build/classes/kotlin/main/K.class',
        // These modules have valid main classes, but an earlier output would win.
        'conflictingClasses/target/classes/Api.class',
        'conflictingClasses/build/classes/java/main/Old.class',
        'mavenJar/target/classes/Core.class',
        'mavenJar/build/classes/java/main/old.jar',
        'kotlinJar/build/classes/kotlin/main/App.class',
        'kotlinJar/build/classes/java/main/old.jar',
      ]) {
        const file = path.join(root, name);
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, '');
      }
      const link = process.platform === 'win32' ? 'junction' : 'dir';
      await fs.promises.symlink(root, path.join(temp, 'linked'), link);
      await fs.promises.symlink(rootUri('services').fsPath, rootUri('alias').fsPath, link);
      await fs.promises.symlink(
        rootUri('mismatchedOutput/build/classes/java').fsPath,
        rootUri('linkedOutput/build/classes/java').fsPath,
        link,
      );
      const linkedUri = (name: string) => vscode.Uri.file(path.join(temp, 'linked', name));
      const roots = [linkedUri(''), rootUri('registered')] as unknown as Uri[];
      const searches: { basePath: string; include: string; exclude?: string }[] = [];
      vscode.workspace.findFiles = async ({ baseUri, pattern }, exclude) => {
        searches.push({ basePath: baseUri.fsPath, include: pattern, exclude });
        if (baseUri.fsPath !== roots[0].fsPath) return [];
        return [...markers, 'alias/api/pom.xml'].map(linkedUri);
      };
      vscode.commands.executeCommand = async () => [rootUri('registered').toString()];
      const registered = await discovery.getWorkspaceProjectDiscovery(roots);
      assert.deepStrictEqual(registered.projectUris, [rootUri('registered').toString()]);
      const alias = pathComparisonKey(roots[0].fsPath);
      const realRoot = await fs.promises.realpath(root);
      assert.strictEqual(registered.linkedRoots.get(alias), realRoot);
      assert.strictEqual(searches.length, 0);

      vscode.commands.executeCommand = async () => [];
      const result = await discovery.getWorkspaceProjectDiscovery(roots);
      assert.strictEqual(result.linkedRoots.get(alias), realRoot);
      assert.deepStrictEqual(
        searches.map((search) => search.basePath),
        roots.map((root) => root.fsPath),
      );
      for (const { include, exclude } of searches) {
        assertSearchPattern(include, ['pom.xml', 'build.gradle', 'build.gradle.kts']);
        assertSearchPattern(
          exclude ?? '',
          ['.git', '.gradle', 'node_modules', 'build', 'target', 'buildSrc'],
          '/**',
        );
      }
      assert.deepStrictEqual(
        result.projectUris,
        [...roots, linkedUri('app'), linkedUri('services/api')].map((u) => u.toString()),
      );
    } finally {
      await fs.promises.rm(temp, { recursive: true, force: true });
    }
  });

  it('stops fallback discovery when the search is cancelled', async () => {
    const token = { isCancellationRequested: false };
    vscode.commands.executeCommand = async () => [];
    let calls = 0;
    vscode.workspace.findFiles = async (_include, _exclude, _limit, received) => {
      calls++;
      assert.strictEqual(received, token);
      token.isCancellationRequested = true;
      return [];
    };
    const roots = [os.tmpdir(), process.cwd()].map((p) => vscode.Uri.file(p)) as unknown as Uri[];
    await assert.rejects(
      discovery.getWorkspaceProjectDiscovery(roots, token as CancellationToken),
      /cancelled/,
    );
    assert.strictEqual(calls, 1);
  });
});
