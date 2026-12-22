import * as assert from 'assert';
import type { CancellationToken, Uri } from 'vscode';
import type { Finding } from '../model/finding';
import type { PathResolverDeps } from '../workspace/pathResolver';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

installVscodeMock();

describe('pathResolver', () => {
  beforeEach(() => {
    resetVscodeMock();
  });

  it('uses the provided sourcepath snapshot in order without another classpath lookup', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const sourcepaths = ['/workspace/source-a', '/workspace/source-b'];
    const statCalls: string[] = [];
    let classpathCalls = 0;
    const resolver = createPathResolver(
      makeDeps({
        getClasspaths: async () => {
          classpathCalls += 1;
          return classpathResult(['/unexpected']);
        },
        statPath: async (candidatePath) => {
          statCalls.push(candidatePath);
          if (candidatePath === '/workspace/source-b/com/acme/Foo.java') {
            return {};
          }
          throw new Error('not found');
        },
      }),
    );

    const resolution = resolver.addFullPaths([makeFinding('com/acme/Foo.java')], {
      roots: sourcepaths,
    });
    sourcepaths[0] = '/workspace/mutated';
    const [result] = await resolution;

    assert.strictEqual(result.location.fullPath, '/workspace/source-b/com/acme/Foo.java');
    assert.deepStrictEqual(statCalls, [
      '/workspace/source-a/com/acme/Foo.java',
      '/workspace/source-b/com/acme/Foo.java',
    ]);
    assert.strictEqual(classpathCalls, 0);
  });

  it('treats an empty sourcepath snapshot as authoritative', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const statCalls: string[] = [];
    let classpathCalls = 0;
    const resolver = createPathResolver(
      makeDeps({
        getClasspaths: async () => {
          classpathCalls += 1;
          return classpathResult(['/unexpected']);
        },
        getProjectRootPaths: async () => ['/workspace/project'],
        statPath: async (candidatePath) => {
          statCalls.push(candidatePath);
          if (candidatePath === '/workspace/project/src/test/java/com/acme/Foo.java') {
            return {};
          }
          throw new Error('not found');
        },
      }),
    );

    const [result] = await resolver.addFullPaths([makeFinding('com/acme/Foo.java')], { roots: [] });

    assert.strictEqual(
      result.location.fullPath,
      '/workspace/project/src/test/java/com/acme/Foo.java',
    );
    assert.deepStrictEqual(statCalls, [
      '/workspace/project/src/main/java/com/acme/Foo.java',
      '/workspace/project/src/test/java/com/acme/Foo.java',
    ]);
    assert.strictEqual(classpathCalls, 0);
  });

  it('rechecks project output paths once with JDT, including paths already filled by the runner', async () => {
    const vscode = installVscodeMock();
    const { createPathResolver } = await import('../workspace/pathResolver');
    const { getBestEffortFileUri, resolveFindingFilePath } = await import(
      '../workspace/findingLocator'
    );
    const projectUri = vscode.Uri.file('/b') as unknown as Uri;
    const token = { isCancellationRequested: false } as CancellationToken;
    const calls: unknown[][] = [];
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths: async (...args) => {
          calls.push(args);
          return new Map([['demo/Broken.java', '/b/src/demo/Broken.java']]);
        },
      }),
    );
    const broken = makeFinding('demo/Broken.java');
    broken.location.fullPath = '/a/src/demo/Broken.java';
    const excluded = makeFinding('demo/Example.java');
    excluded.location.fullPath = '/b/resources/demo/Example.java';
    const results = await resolver.addFullPaths(
      [broken, excluded, broken],
      { project: { uri: projectUri, scope: 'runtime' } },
      token,
    );

    assert.deepStrictEqual(calls, [
      [projectUri.toString(), ['demo/Broken.java', 'demo/Example.java'], 'runtime', token],
    ]);
    assert.deepStrictEqual(
      results.map((f) => f.location.fullPath),
      ['/b/src/demo/Broken.java', undefined, '/b/src/demo/Broken.java'],
    );
    assert.strictEqual(results[1].location.realSourcePath, 'demo/Example.java');
    assert.strictEqual(results[1].location.sourceResolution, 'unresolved');
    vscode.workspace.workspaceFolders = [{ name: 'a', uri: vscode.Uri.file('/a') }];
    assert.strictEqual(getBestEffortFileUri(results[1]), undefined);
    assert.strictEqual(await resolveFindingFilePath(results[1]), undefined);
  });

  it('keeps absolute paths and batches only missing project locations without a global retry', async () => {
    const vscode = installVscodeMock();
    const { createPathResolver } = await import('../workspace/pathResolver');
    const uri = vscode.Uri.file('/b') as unknown as Uri;
    const calls: unknown[][] = [];
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths: async (...args) => {
          calls.push(args);
          return new Map([['demo/Broken.java', '/b/src/demo/Broken.java']]);
        },
        getProjectRootPaths: async () => {
          calls.push(['global']);
          return ['/a'];
        },
      }),
    );
    const known = makeFinding('demo/Shared.java');
    known.location.fullPath = '/shared/src/demo/Shared.java';
    const missing = makeFinding('demo/Broken.java');
    const ambiguous = makeFinding('demo/Duplicate.java');
    ambiguous.location.fullPath = 'demo/Duplicate.java';
    const lookup = { project: { fallback: { uri, scope: 'all' as const } } };
    const results = await resolver.addFullPaths([known, missing, ambiguous, missing], lookup);
    assert.strictEqual(results[0], known);
    assert.deepStrictEqual(
      results.map((finding) => finding.location.fullPath),
      [
        '/shared/src/demo/Shared.java',
        '/b/src/demo/Broken.java',
        undefined,
        '/b/src/demo/Broken.java',
      ],
    );
    assert.strictEqual(results[2].location.sourceResolution, 'unresolved');
    await resolver.addFullPaths([known], lookup);
    const unavailable = await resolver.addFullPaths([known, missing], {
      project: { fallback: 'unavailable' },
    });
    assert.strictEqual(unavailable[0], known);
    assert.strictEqual(unavailable[1].location.sourceResolution, 'unresolved');
    assert.deepStrictEqual(calls, [
      [uri.toString(), ['demo/Broken.java', 'demo/Duplicate.java'], 'all', undefined],
    ]);
  });

  it('preserves findings without retrying globally when project lookup fails or is cancelled', async () => {
    const vscode = installVscodeMock();
    const { createPathResolver } = await import('../workspace/pathResolver');
    const projectUri = vscode.Uri.file('/b') as unknown as Uri;
    const calls: string[] = [];
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths: async () => {
          calls.push('project');
          throw new Error('Unknown command');
        },
        getProjectRootPaths: async () => {
          calls.push('global');
          return ['/a'];
        },
      }),
    );
    const finding = makeFinding('demo/Broken.java');
    finding.location.fullPath = '/a/demo/Broken.java';
    for (const isCancellationRequested of [true, false]) {
      const [result] = await resolver.addFullPaths(
        [finding],
        { project: { uri: projectUri, scope: 'all' } },
        { isCancellationRequested } as CancellationToken,
      );
      assert.strictEqual(result.type, finding.type);
      assert.strictEqual(result.location.fullPath, undefined);
      assert.strictEqual(result.location.sourceResolution, 'unresolved');
    }
    assert.deepStrictEqual(calls, ['project']);
  });

  it('looks up unavailable sourcepaths once per finding batch', async () => {
    const vscode = installVscodeMock();
    const { createPathResolver } = await import('../workspace/pathResolver');
    const preferredProject = vscode.Uri.file('/workspace/project-a') as unknown as Uri;
    const requestedProjects: Array<Uri | string | undefined> = [];
    const resolver = createPathResolver(
      makeDeps({
        getClasspaths: async (project) => {
          requestedProjects.push(project);
          return classpathResult(['/workspace/project-a/source']);
        },
        statPath: async (candidatePath) => {
          if (candidatePath.startsWith('/workspace/project-a/source/')) {
            return {};
          }
          throw new Error('not found');
        },
      }),
    );

    const results = await resolver.addFullPaths(
      [makeFinding('com/acme/Foo.java'), makeFinding('com/acme/Bar.java')],
      { preferredResource: preferredProject },
    );

    assert.deepStrictEqual(
      results.map((finding) => finding.location.fullPath),
      [
        '/workspace/project-a/source/com/acme/Foo.java',
        '/workspace/project-a/source/com/acme/Bar.java',
      ],
    );
    assert.deepStrictEqual(requestedProjects, [preferredProject]);
  });

  it('keeps sequential project batches isolated', async () => {
    const vscode = installVscodeMock();
    const { createPathResolver } = await import('../workspace/pathResolver');
    const projectA = vscode.Uri.file('/workspace/project-a') as unknown as Uri;
    const projectB = vscode.Uri.file('/workspace/project-b') as unknown as Uri;
    const requestedProjects: string[] = [];
    const resolver = createPathResolver(
      makeDeps({
        getClasspaths: async (project) => {
          const projectPath = typeof project === 'string' ? project : (project?.fsPath ?? '');
          requestedProjects.push(projectPath);
          return classpathResult([`${projectPath}/source`]);
        },
        statPath: async () => ({}),
      }),
    );

    const [findingA] = await resolver.addFullPaths([makeFinding('com/acme/Foo.java')], {
      preferredResource: projectA,
    });
    const [findingB] = await resolver.addFullPaths([makeFinding('com/acme/Foo.java')], {
      preferredResource: projectB,
    });

    assert.strictEqual(findingA.location.fullPath, '/workspace/project-a/source/com/acme/Foo.java');
    assert.strictEqual(findingB.location.fullPath, '/workspace/project-b/source/com/acme/Foo.java');
    assert.deepStrictEqual(requestedProjects, ['/workspace/project-a', '/workspace/project-b']);
  });
});

function makeDeps(overrides: Partial<PathResolverDeps> = {}): PathResolverDeps {
  return {
    requestProjectSourcePaths: async () => new Map(),
    getClasspaths: async () => undefined,
    getProjectRootPaths: async () => [],
    getPrimaryWorkspaceFolder: () => undefined,
    statPath: async () => {
      throw new Error('not found');
    },
    logger: { log: () => undefined },
    ...overrides,
  };
}

function classpathResult(sourcepaths: string[]) {
  return {
    projectRoot: 'file:///workspace/project-a',
    sourceSelection: 'selected' as const,
    runtimeClasspaths: [],
    targetResolutionRoots: [],
    sourcepaths,
  };
}

function makeFinding(realSourcePath: string): Finding {
  return {
    patternId: 'NP',
    type: 'NP_ALWAYS_NULL',
    message: 'Null pointer',
    location: { realSourcePath },
  };
}
