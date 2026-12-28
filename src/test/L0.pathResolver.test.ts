import * as assert from 'assert';
import * as path from 'path';
import type { CancellationToken, Uri } from 'vscode';
import type { SourceLookupContext } from '../model/analysisExecutionUnit';
import type { Finding } from '../model/finding';
import type { PathResolverDeps } from '../workspace/pathResolver';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscodeMock = installVscodeMock();
const { FileType } = vscodeMock;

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
          if (candidatePath === '/workspace/source-a/com/acme/Foo.java') {
            return { type: FileType.Directory };
          }
          if (candidatePath === '/workspace/source-b/com/acme/Foo.java') {
            return { type: FileType.File | FileType.SymbolicLink };
          }
          throw new Error('not found');
        },
      }),
    );

    const resolution = resolver.addFullPaths([makeFinding('com/acme/Foo.java')], {
      roots: sourcepaths,
    });
    sourcepaths[0] = '/workspace/mutated';
    const {
      findings: [result],
    } = await resolution;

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
          if (candidatePath === '/workspace/project/src/main/java/com/acme/Foo.java') {
            return { type: FileType.Directory | FileType.SymbolicLink };
          }
          if (candidatePath === '/workspace/project/src/test/java/com/acme/Foo.java') {
            return { type: FileType.File };
          }
          throw new Error('not found');
        },
      }),
    );

    const {
      findings: [result],
    } = await resolver.addFullPaths([makeFinding('com/acme/Foo.java')], { roots: [] });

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

  it('checks a direct path in the primary folder only after project sources miss', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const { getBestEffortFileUri } = await import('../workspace/findingLocator');
    vscodeMock.workspace.workspaceFolders = [
      { name: 'a', uri: vscodeMock.Uri.file('/a') },
      { name: 'b', uri: vscodeMock.Uri.file('/b') },
      { name: 'c', uri: vscodeMock.Uri.file('/c') },
    ];
    const files = new Set([
      '/b/src/main/java/demo/Found.java',
      '/a/demo/Found.java',
      '/c/demo/Missing.java',
    ]);
    const resolver = createPathResolver({
      getClasspaths: async () => undefined,
      getProjectRootPaths: async () => ['/b'],
      statPath: async (candidate) => {
        if (files.has(candidate)) return { type: FileType.File };
        if (candidate === '/a/demo/Folder.java') return { type: FileType.Directory };
        if (candidate === '/a/demo/Linked.java') {
          return { type: FileType.File | FileType.SymbolicLink };
        }
        throw new Error('not found');
      },
    });
    const missing = makeFinding('demo/Missing.java');
    const {
      findings: [found, absent, directory, linked],
    } = await resolver.addFullPaths(
      [
        makeFinding('demo/Found.java'),
        missing,
        makeFinding('demo/Folder.java'),
        makeFinding('demo/Linked.java'),
      ],
      { roots: [] },
    );
    assert.strictEqual(found.location.fullPath, '/b/src/main/java/demo/Found.java');
    assert.strictEqual(getBestEffortFileUri(absent), undefined);
    assert.strictEqual(getBestEffortFileUri(directory), undefined);
    assert.strictEqual(getBestEffortFileUri(linked)?.fsPath, '/a/demo/Linked.java');

    files.add('/a/demo/Missing.java');
    assert.strictEqual(
      await resolver.resolveSourceFullPath('demo/Missing.java'),
      '/a/demo/Missing.java',
    );
    const {
      findings: [recovered],
    } = await resolver.addFullPaths([missing], { roots: [] });
    assert.strictEqual(getBestEffortFileUri(recovered)?.fsPath, '/a/demo/Missing.java');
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
    const { findings: results } = await resolver.addFullPaths(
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

  it('resolves standalone artifacts once across projects without retrying ambiguous paths', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const { resolveFindingFilePath } = await import('../workspace/findingLocator');
    const calls: unknown[][] = [];
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths: async (...args) => {
          calls.push(args);
          return new Map([['demo/Extra.java', '/c/demo/Extra.java']]);
        },
      }),
    );
    const ambiguous = makeFinding('demo/Both.java');
    ambiguous.location.fullPath = '/a/src/demo/Both.java';
    const token = { isCancellationRequested: false } as CancellationToken;
    const project = { projectRoots: ['/a', '/b'], workspaceFolders: ['/a', '/c', '/b', '/d'] };
    const {
      findings: [both, extra],
    } = await resolver.addFullPaths(
      [ambiguous, makeFinding('demo/Extra.java'), ambiguous],
      { project },
      token,
    );
    const uris = (roots: string[]) => roots.map((root) => vscodeMock.Uri.file(root).toString());
    assert.deepStrictEqual(calls, [
      [
        { projectUris: uris(['/a', '/b']), fallbackRootUris: uris(['/c', '/d']) },
        ['demo/Both.java', 'demo/Extra.java'],
        'all',
        token,
      ],
    ]);
    assert.strictEqual(extra.location.fullPath, '/c/demo/Extra.java');
    assert.strictEqual(both.location.fullPath, undefined);
    assert.strictEqual(both.location.sourceResolution, 'unresolved');
    assert.strictEqual(await resolveFindingFilePath(both), undefined);

    await resolver.addFullPaths([ambiguous], {
      project: { projectRoots: [], workspaceFolders: ['/c'] },
    });
    assert.deepStrictEqual(calls[1], [
      {
        projectUris: [],
        fallbackRootUris: uris(['/c/src/main/java', '/c/src/test/java', '/c/src', '/c']),
      },
      ['demo/Both.java'],
      'all',
      undefined,
    ]);
  });

  it('uses a newly registered module and its most specific output once per batch', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const lookup = bytecodeLookup('module/dist/classes/demo');
    const token = { isCancellationRequested: false } as CancellationToken;
    const calls: unknown[] = [];
    const mappings = Object.fromEntries([
      ['/b/module/generated', '/b/module/dist/classes'],
      ['/b/module/tests', '/b/module/dist/classes-test'],
      ['/b/module/other', '/b/module/dist'],
      ['/b/outer', '/b/module/dist/classes'],
    ]);
    const resolver = createPathResolver(
      makeDeps({
        getProjectRootPaths: async (options) => {
          calls.push(options);
          return ['/a', '/b', '/b/module'];
        },
        getClasspathsOutcome: async (uri, options) => {
          calls.push([uri?.toString(), options?.expectedProjectRoot?.toString(), options?.token]);
          return {
            status: 'resolved',
            classpath: {
              ...classpathResult(Object.keys(mappings)),
              projectRoot: 'file:///b/module',
              sourceOutputs: mappings,
            },
            issues: [],
          };
        },
        requestProjectSourcePaths: async (target, paths, scope, receivedToken) => {
          calls.push([target, paths, scope, receivedToken]);
          return new Map([['demo/Broken.java', '/b/module/generated/demo/Broken.java']]);
        },
      }),
    );
    const known = makeFinding('demo/Known.java');
    known.location.fullPath = '/b/module/src/demo/Known.java';
    await resolver.addFullPaths([], lookup);
    await resolver.addFullPaths([known], lookup);
    assert.deepStrictEqual(calls, []);

    const {
      findings: [preserved, found, missing],
    } = await resolver.addFullPaths(
      [known, makeFinding('demo/Broken.java'), makeFinding('demo/Missing.java')],
      lookup,
      token,
    );
    assert.deepStrictEqual(calls, [
      { includeWorkspaceFallback: false, token },
      ['file:///b/module', 'file:///b/module', token],
      ['file:///b/module', ['demo/Broken.java', 'demo/Missing.java'], 'all', token],
    ]);
    assert.strictEqual(preserved, known);
    assert.strictEqual(found.location.fullPath, '/b/module/generated/demo/Broken.java');
    assert.strictEqual(missing.location.sourceResolution, 'unresolved');
  });

  it('requires both JDT approval and the physical output mapping for a linked selection', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const mappings = Object.fromEntries([
      ['/a/main', '/a/bin'],
      ['/a/tests', '/a/test-bin'],
    ]);
    const requests: unknown[] = [];
    const resolver = createPathResolver(
      makeDeps({
        getProjectRootPaths: async () => ['/a'],
        realpath: async (file) => file.replace(/^\/b\//, '/a/'),
        getClasspathsOutcome: async (project, options) => {
          assert.strictEqual(project?.toString(), 'file:///a');
          assert.strictEqual(options?.expectedProjectRoot, project);
          return {
            status: 'resolved',
            classpath: {
              ...classpathResult(Object.keys(mappings)),
              projectRoot: 'file:///a',
              sourceOutputs: mappings,
            },
            issues: [],
          };
        },
        requestProjectSourcePaths: async (project, paths, scope) => {
          requests.push([project, paths, scope]);
          return new Map([
            ['demo/Good.java', '/a/main/demo/Good.java'],
            ['demo/Deleted.java', '/a/tests/demo/Deleted.java'],
          ]);
        },
      }),
    );
    const paths = ['demo/Good.java', 'demo/Deleted.java', 'demo/Excluded.java'];
    const resolve = (selection: string, outputDepth?: number) =>
      resolver.addFullPaths(paths.map(makeFinding), {
        ...bytecodeLookup(selection),
        analyzedSources: { paths: new Set(paths), unknownPackages: new Set(), outputDepth },
      });
    const {
      findings: [good, deleted, excluded],
    } = await resolve('bin/demo', 1);
    assert.strictEqual(good.location.fullPath, '/a/main/demo/Good.java');
    assert.strictEqual(deleted.location.sourceResolution, 'unresolved');
    assert.strictEqual(excluded.location.sourceResolution, 'unresolved');
    for (const { findings: result } of [
      await resolve('loose'),
      await resolve('bin/stage/demo', 1),
    ]) {
      assert.ok(result.every((finding) => finding.location.sourceResolution === 'unresolved'));
    }
    assert.deepStrictEqual(requests, [['file:///a', paths, 'all']]);
  });

  it('checks linked output candidates in the same request without granting them source links', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const requests: string[][] = [];
    const token = { isCancellationRequested: false };
    let output = '/b/cache/bin';
    const checked: string[] = [];
    const resolver = createPathResolver(
      makeDeps({
        getClasspathsOutcome: async () => ({ status: 'unavailable', issues: [] }),
        realpath: async (file) => {
          if (file === '/b/bin') return output;
          if (file === '/missing') throw new Error('Workspace folder unavailable');
          if (file === '/alias') {
            checked.push(file);
            return '/build';
          }
          if (file === '/cancel') token.isCancellationRequested = true;
          return file;
        },
        requestProjectSourcePaths: async (target) => {
          if (typeof target !== 'string') requests.push([...target.fallbackRootUris]);
          return new Map([
            ['Good.java', '/b/src/Good.java'],
            ['Physical.java', '/b/cache/src/Physical.java'],
          ]);
        },
      }),
    );
    const resolve = (outputDepth?: number) =>
      resolver.addFullPaths(
        ['Good.java', 'Physical.java', 'Ambiguous.java'].map(makeFinding),
        {
          ...bytecodeLookup('bin'),
          analyzedSources:
            outputDepth === undefined
              ? undefined
              : { paths: new Set(['Good.java']), unknownPackages: new Set(), outputDepth },
        },
        token as CancellationToken,
      );
    const {
      findings: [good, physical, ambiguous],
    } = await resolve();
    assert.strictEqual(good.location.fullPath, '/b/src/Good.java');
    assert.strictEqual(physical.location.sourceResolution, 'unresolved');
    assert.strictEqual(ambiguous.location.sourceResolution, 'unresolved');
    assert.ok(requests[0].includes('file:///b/cache/src'));

    output = '/build/project/bin';
    await resolve(0);
    assert.ok(!requests[1].includes('file:///build/project/src'));
    output = '/build/project/target/classes';
    await resolve();
    assert.ok(!requests[2].includes('file:///build/project/src'));
    output = '/build/project/bin';
    vscodeMock.workspace.workspaceFolders = [
      { name: 'missing', uri: vscodeMock.Uri.file('/missing') },
      { name: 'build', uri: vscodeMock.Uri.file('/alias') },
    ];
    await resolve();
    assert.ok(requests[3].includes('file:///build/project/src'));

    output = '/b/bin';
    await resolve();
    assert.deepStrictEqual(checked, ['/alias']);
    output = '/build/project/bin';
    vscodeMock.workspace.workspaceFolders.unshift({
      name: 'cancel',
      uri: vscodeMock.Uri.file('/cancel'),
    });
    await resolve();
    assert.deepStrictEqual(checked, ['/alias']);
    assert.strictEqual(requests.length, 5);
  });

  it('extends only linked external JAR requests and keeps the existing source map response', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const { requestProjectSourcePaths } = await import('../lsp/javaLsGateway');
    const relative = 'q/Broken.java';
    const other = 'q/Other.java';
    const checks = [
      { method: 'bugHere', line: 5 },
      { method: 'second', line: 9 },
    ];
    const single = [{ method: 'keep', line: 11 }];
    const plain = 'q/Plain.java';
    const paths = [relative, other, plain];
    const methodChecks = new Map([
      [relative, checks],
      [other, single],
    ]);
    const folders = ['/top', '/b'];
    vscodeMock.workspace.workspaceFolders = folders.map((name) => ({
      name,
      uri: vscodeMock.Uri.file(name),
    }));
    const calls: unknown[][] = [];
    vscodeMock.commands.executeCommand = async (...args) => {
      calls.push(JSON.parse(args[3] as string));
      return JSON.stringify({ results: [{ [other]: '/b/' + other }] });
    };
    const token = { isCancellationRequested: false };
    let realRoot = '/b';
    let output = '/outside/classes';
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths,
        getClasspathsOutcome: async () => ({ status: 'unavailable', issues: [] }),
        realpath: async (file) => {
          if (file === '/b') return realRoot;
          if (file !== '/b/bin') return file;
          if (output === 'missing') throw new Error('unavailable');
          if (output === 'cancel') token.isCancellationRequested = true;
          return output;
        },
      }),
    );
    const resolve = async (name: string) => {
      const lookup = {
        preferredResource: vscodeMock.Uri.file('/b/bin/' + name) as unknown as Uri,
        project: { projectRoots: ['/top'], workspaceFolders: folders },
        methodChecks,
      };
      return resolver.addFullPaths(paths.map(makeFinding), lookup, token as CancellationToken);
    };
    const { findings } = await resolve('lib.jar');
    assert.strictEqual(findings[0].location.sourceResolution, 'unresolved');
    assert.strictEqual(findings[1].location.fullPath, '/b/' + other);
    await resolver.addFullPaths(paths.map(makeFinding), {
      ...bytecodeLookup('bin'),
      methodChecks,
    });
    const checked = [{ path: relative, checks }, { path: other, checks: single }, plain];
    assert.deepStrictEqual(calls, [checked, checked]);

    for (const [name, jar, root, directory] of [
      ['ZIP archive', 'lib.zip', '/b', '/outside/classes'],
      ['local output', 'lib.jar', '/b', '/b/bin'],
      ['linked workspace root', 'lib.jar', '/physical', '/physical/bin'],
      ['another workspace folder', 'lib.jar', '/physical', '/top/classes'],
      ['unavailable output', 'lib.jar', '/physical', 'missing'],
    ]) {
      calls.length = 0;
      realRoot = root;
      output = directory;
      await resolve(jar);
      assert.deepStrictEqual(calls, [paths], name);
    }

    calls.length = 0;
    output = 'cancel';
    await resolve('lib.jar');
    assert.deepStrictEqual(calls, []);
  });

  it('checks mixed external outputs once per path and discards partial lookup results', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const loose = 'demo/Loose.java';
    const shared = 'demo/Shared.java';
    const archived = 'demo/Archived.java';
    const missing = 'demo/Missing.java';
    const paths = [archived, shared, loose, shared];
    const lookup = {
      ...bytecodeLookup('bin/demo'),
      methodChecks: new Map([[archived, [{ method: 'run', line: 5 }]]]),
      analyzedSources: {
        paths: new Set([...paths, missing]),
        unknownPackages: new Set<string>(),
        mixedOutput: { depth: 1, looseSourcePaths: new Set([loose, shared]) },
      },
    };
    const calls: [boolean, readonly string[]][] = [];
    const token = { isCancellationRequested: false };
    let interruption: { at: number; kind: 'fail' | 'cancel' } | undefined;
    const resolver = createPathResolver(
      makeDeps({
        getClasspathsOutcome: async () => ({ status: 'unavailable', issues: [] }),
        realpath: async (file) => (file === '/b/bin/demo' ? '/producer/target/classes/demo' : file),
        requestProjectSourcePaths: async (target, requested) => {
          assert.ok(typeof target !== 'string');
          const checksPeers = target.fallbackRootUris.includes('file:///producer/src');
          calls.push([checksPeers, requested]);
          assert.deepStrictEqual(
            target.methodChecks,
            checksPeers ? undefined : lookup.methodChecks,
          );
          if (interruption?.at === calls.length) {
            if (interruption.kind === 'fail') throw new Error('Source lookup unavailable');
            token.isCancellationRequested = true;
          }
          return new Map(
            requested.filter((p) => p !== shared && p !== missing).map((p) => [p, '/b/src/' + p]),
          );
        },
      }),
    );
    const resolve = (selected = paths) => {
      calls.length = 0;
      return resolver.addFullPaths(selected.map(makeFinding), lookup, token as CancellationToken);
    };
    const result = await resolve();
    assert.deepStrictEqual(calls, [
      [true, [shared, loose]],
      [false, [archived]],
    ]);
    assert.deepStrictEqual(
      result.findings.map((f) => f.location.fullPath),
      ['/b/src/' + archived, undefined, '/b/src/' + loose, undefined],
    );
    assert.strictEqual(result.folderSourceLookupFailed, undefined);

    const conflict = await resolve([shared, shared]);
    assert.deepStrictEqual(calls, [[true, [shared]]]);
    assert.strictEqual(conflict.folderSourceLookupFailed, undefined);
    assert.ok(conflict.findings.every((f) => f.location.sourceResolution === 'unresolved'));

    const miss = await resolve([shared, archived]);
    assert.strictEqual(miss.folderSourceLookupFailed, undefined);
    assert.strictEqual(miss.findings[1].location.fullPath, '/b/src/' + archived);

    const localMiss = await resolve([loose, missing]);
    assert.strictEqual(localMiss.folderSourceLookupFailed, undefined);
    assert.strictEqual(localMiss.findings[0].location.fullPath, '/b/src/' + loose);
    assert.strictEqual(localMiss.findings[1].location.sourceResolution, 'unresolved');

    await resolve([archived]);
    assert.deepStrictEqual(calls, [[false, [archived]]]);

    for (const kind of ['fail', 'cancel'] as const) {
      for (const at of [1, 2]) {
        interruption = { at, kind };
        token.isCancellationRequested = false;
        const interrupted = await resolve();
        assert.strictEqual(calls.length, at);
        assert.strictEqual(token.isCancellationRequested, kind === 'cancel');
        assert.strictEqual(
          interrupted.folderSourceLookupFailed,
          kind === 'fail' ? true : undefined,
        );
        assert.ok(interrupted.findings.every((f) => f.location.sourceResolution === 'unresolved'));
      }
    }

    // An open producer workspace already checks all paths together.
    interruption = undefined;
    token.isCancellationRequested = false;
    vscodeMock.workspace.workspaceFolders = [
      { name: 'producer', uri: vscodeMock.Uri.file('/producer') },
    ];
    await resolve();
    assert.deepStrictEqual(calls, [[true, [archived, shared, loose]]]);
  });

  it('recovers a local alias only for an eligible source of a linked output', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const src = path.normalize('/b/app/src');
    const main = path.join(src, 'main/java');
    const localFile = path.join(src, 'Local.java');
    // Adjacent IDs at this magnitude cannot be distinguished as JavaScript numbers.
    const file = { dev: 7n, ino: 2n ** 53n, isFile: () => true };
    const negativeId = { ...file, ino: -2n };
    const directory = { ...file, isFile: () => false };
    const noVolume = { ...file, dev: 0n };
    const noInode = { ...file, ino: 0n };
    const unknownId = { ...file, ino: -1n };
    // Java returned a unique match. The two paths may now refer to different files.
    const cases = [
      ['Local.java', file, { ...file }],
      ['Unreadable.java', file, file],
      ['NegativeId.java', negativeId, { ...negativeId }],
      ['Replaced.java', file, { ...file, ino: file.ino + 1n }],
      ['OtherVolume.java', file, { ...file, dev: 8n }],
      ['NoVolume.java', noVolume, noVolume],
      ['NoInode.java', noInode, noInode],
      ['UnknownId.java', unknownId, unknownId],
      ['Directory.java', file, directory],
      ['SourceDirectory.java', directory, file],
      ['Removed.java', file, undefined],
    ] as const;
    const stats = new Map<string, typeof file>();
    const matches = new Map<string, string>();
    for (const [name, source, alias] of cases) {
      matches.set(name, path.join(main, name));
      stats.set(path.join(main, name), source);
      if (alias) stats.set(path.join(src, name), alias);
    }
    const peer = path.normalize('/b/store/src/Peer.java');
    matches.set('Peer.java', peer);
    stats.set(peer, file);
    stats.set(path.join(src, 'Peer.java'), file);
    const statLocalPath = async (candidate: string) => {
      const stat = stats.get(candidate);
      if (!stat) throw new Error('not found');
      return stat;
    };
    const resolver = createPathResolver(
      makeDeps({
        getClasspathsOutcome: async () => ({ status: 'unavailable', issues: [] }),
        realpath: async (candidate) => {
          if (candidate === '/b/app/bin') return '/b/store/target/classes';
          if (candidate === path.join(main, 'Unreadable.java')) throw new Error('File unavailable');
          return candidate.replace(main, path.normalize('/b/store/real'));
        },
        statLocalPath,
        statPath: async (candidate) => ({
          type: (await statLocalPath(candidate)).isFile() ? FileType.File : FileType.Directory,
        }),
        requestProjectSourcePaths: async () => matches,
      }),
    );
    const findings = [...matches.keys(), 'Conflict.java'].map(makeFinding);
    const {
      findings: [local, unreadable, negative, ...unresolved],
    } = await resolver.addFullPaths(findings, bytecodeLookup('app/bin'));
    assert.strictEqual(local.location.fullPath, localFile);
    assert.strictEqual(unreadable.location.sourceResolution, 'unresolved');
    assert.strictEqual(negative.location.fullPath, path.join(src, 'NegativeId.java'));
    assert.strictEqual(unresolved.length, findings.length - 3);
    for (const { location } of unresolved) {
      assert.strictEqual(location.sourceResolution, 'unresolved', location.realSourcePath);
    }

    // The same external match cannot authorize recovery for a source folder selection.
    const folder = vscodeMock.Uri.file(src) as unknown as Uri;
    const roots = [main, src].map((root) => ({ root, canLink: true }));
    const {
      findings: [source],
    } = await resolver.addFullPaths(findings, {
      project: { fallback: { folder, roots } },
    });
    assert.strictEqual(source.location.sourceResolution, 'unresolved');
  });

  it('distinguishes folder lookup and verification failures from a miss or cancellation', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const { planFolderLookup } = await import('../workspace/sourceLookupPolicy');
    const lookup = bytecodeLookup('bin');
    const folder = lookup.project.fallback.workspaceFolder;
    const selected = vscodeMock.Uri.file('/b/src/main/java/demo') as unknown as Uri;
    const managed = planFolderLookup(selected, {
      kind: 'source',
      outputPath: '/b/bin',
      managed: true,
    });
    const relative = 'demo/Broken.java';
    const token = { isCancellationRequested: false };
    let mode: 'lookup-error' | 'folder-error' | 'miss' | 'lookup-cancel' | 'folder-cancel' =
      'lookup-error';
    const resolver = createPathResolver(
      makeDeps({
        getClasspathsOutcome: async () => ({ status: 'unavailable', issues: [] }),
        requestProjectSourcePaths: async () => {
          if (mode === 'miss') return new Map();
          if (mode === 'folder-error' || mode === 'folder-cancel') {
            return new Map([[relative, path.join(folder.fsPath, 'src', relative)]]);
          }
          if (mode === 'lookup-cancel') token.isCancellationRequested = true;
          throw new Error('Source lookup unavailable');
        },
        realpath: async (candidate) => {
          if (candidate !== folder.fsPath && candidate !== selected.fsPath) return candidate;
          if (mode === 'folder-cancel') token.isCancellationRequested = true;
          throw new Error('Source folder unavailable');
        },
      }),
    );
    const finding = makeFinding(relative);
    const standalone = planFolderLookup(selected, { kind: 'source', outputPath: '/b/bin' });
    const source = await resolver.addFullPaths([finding], { project: standalone.projectLookup });
    assert.strictEqual(source.folderSourceLookupFailed, undefined);
    assert.strictEqual(source.findings[0].location.sourceResolution, 'unresolved');

    for (const project of [lookup.project, managed.projectLookup]) {
      const resolve = () =>
        resolver.addFullPaths([finding], { project }, token as CancellationToken);
      token.isCancellationRequested = false;
      mode = 'lookup-error';
      const failed = await resolve();
      assert.deepStrictEqual(failed, { findings: source.findings, folderSourceLookupFailed: true });
      mode = 'folder-error';
      assert.deepStrictEqual(await resolve(), failed);
      mode = 'miss';
      assert.deepStrictEqual(await resolve(), { findings: failed.findings });
      for (const cancellation of ['lookup-cancel', 'folder-cancel'] as const) {
        mode = cancellation;
        token.isCancellationRequested = false;
        assert.deepStrictEqual(await resolve(), { findings: failed.findings });
        assert.ok(token.isCancellationRequested);
      }
    }
  });

  it('protects diagnostics only when a missing folder mapping prevents a needed lookup', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const resolver = createPathResolver(makeDeps());
    const lookup = { project: { fallback: 'metadata-failed' as const } };
    const finding = makeFinding('demo/Broken.java');
    const known = makeFinding('demo/Known.java');
    known.location.fullPath = '/b/custom/java/demo/Known.java';

    const failed = await resolver.addFullPaths([known, finding], lookup);
    assert.strictEqual(failed.folderSourceLookupFailed, true);
    assert.strictEqual(failed.findings[0], known);
    assert.strictEqual(failed.findings[1].location.sourceResolution, 'unresolved');
    const rejected = await resolver.addFullPaths([known, finding], {
      project: { fallback: 'unavailable' },
    });
    assert.deepStrictEqual(rejected, { findings: failed.findings });
    assert.deepStrictEqual(await resolver.addFullPaths([known], lookup), { findings: [known] });
    assert.deepStrictEqual(await resolver.addFullPaths([], lookup), { findings: [] });

    const unknown = makeFinding('demo/<Unknown>');
    const onlyUnknown = await resolver.addFullPaths([unknown], lookup);
    assert.strictEqual(onlyUnknown.folderSourceLookupFailed, undefined);
    assert.strictEqual(onlyUnknown.findings[0].location.sourceResolution, 'unresolved');
    const mixed = await resolver.addFullPaths([unknown, finding], lookup);
    assert.strictEqual(mixed.folderSourceLookupFailed, true);
  });

  it('keeps verified links and protects only managed source folders on file errors', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const { planFolderLookup } = await import('../workspace/sourceLookupPolicy');
    const folder = vscodeMock.Uri.file('/b/src/demo') as unknown as Uri;
    const source = (managed: boolean) => ({
      project: planFolderLookup(folder, { kind: 'source', outputPath: '/b/bin', managed })
        .projectLookup,
    });
    const broken = 'demo/Broken.java';
    const good = 'demo/Good.java';
    const token = { isCancellationRequested: false };
    let code = 'EACCES';
    let cancel = false;
    const resolver = createPathResolver(
      makeDeps({
        getClasspathsOutcome: async () => ({ status: 'unavailable', issues: [] }),
        requestProjectSourcePaths: async (_, paths) =>
          new Map(paths.map((relative) => [relative, '/b/src/' + relative])),
        realpath: async (file) => {
          if (file.endsWith(broken)) throw Object.assign(new Error(code), { code });
          if (cancel && file.endsWith(good)) token.isCancellationRequested = true;
          return file;
        },
      }),
    );
    const resolve = (lookup: SourceLookupContext) =>
      resolver.addFullPaths([broken, good].map(makeFinding), lookup, token as CancellationToken);
    const managed = source(true);
    const failed = await resolve(managed);
    assert.strictEqual(failed.folderSourceLookupFailed, true);
    assert.strictEqual(failed.findings[0].location.sourceResolution, 'unresolved');
    assert.strictEqual(failed.findings[1].location.fullPath, '/b/src/' + good);
    const partial = { findings: failed.findings };
    assert.deepStrictEqual(await resolve(source(false)), partial);
    assert.deepStrictEqual(await resolve(bytecodeLookup('bin')), partial);
    for (const missing of ['ENOENT', 'ENOTDIR']) {
      code = missing;
      assert.deepStrictEqual(await resolve(managed), partial, code);
    }

    code = 'EIO';
    cancel = true;
    const cancelled = await resolve(managed);
    assert.ok(token.isCancellationRequested);
    assert.strictEqual(cancelled.folderSourceLookupFailed, undefined);
    assert.ok(cancelled.findings.every((f) => f.location.sourceResolution === 'unresolved'));
  });

  it('limits bytecode fallback to local roots and stops on path errors, mismatch or cancellation', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const lookup = bytecodeLookup('bin');
    const calls: unknown[] = [];
    const token = { isCancellationRequested: false };
    let mode: 'unavailable' | 'path-error' | 'mismatch' | 'cancelled' = 'unavailable';
    const resolver = createPathResolver(
      makeDeps({
        getProjectRootPaths: async () => ['/a'],
        realpath: async (candidate) => {
          if (mode === 'path-error') throw new Error('Path unavailable');
          return candidate;
        },
        getClasspathsOutcome: async () => {
          if (mode === 'cancelled') token.isCancellationRequested = true;
          if (mode !== 'mismatch') return { status: 'unavailable', issues: [] };
          const code = 'JAVA_PROJECT_METADATA_MISMATCH';
          return {
            status: 'unavailable',
            issues: [
              { code, level: 'warn', source: 'java-ls', phase: 'get-classpaths', message: code },
            ],
          };
        },
        requestProjectSourcePaths: async (target) => {
          calls.push(target);
          return new Map([['Broken.java', '/b/src/Broken.java']]);
        },
      }),
    );
    const resolve = async () => {
      const findings = [makeFinding('Broken.java')];
      const result = await resolver.addFullPaths(findings, lookup, token as CancellationToken);
      assert.strictEqual(result.folderSourceLookupFailed, undefined, mode);
      return result.findings[0].location;
    };
    const {
      findings: [unknown],
    } = await resolver.addFullPaths([makeFinding('other/<Unknown>')], lookup);
    assert.strictEqual(unknown.location.sourceResolution, 'unresolved');
    assert.deepStrictEqual(calls, []);
    assert.strictEqual((await resolve()).fullPath, '/b/src/Broken.java');
    mode = 'path-error';
    assert.strictEqual((await resolve()).sourceResolution, 'unresolved');
    mode = 'mismatch';
    assert.strictEqual((await resolve()).sourceResolution, 'unresolved');
    mode = 'cancelled';
    assert.strictEqual((await resolve()).sourceResolution, 'unresolved');
    assert.deepStrictEqual(calls, [
      {
        projectUris: [],
        fallbackRootUris: ['src/main/java', 'src/test/java', 'src/java', 'src', 'java', ''].map(
          (root) => vscodeMock.Uri.file(path.join('/b', root)).toString(),
        ),
      },
    ]);
  });

  it('checks all folder candidates for ambiguity but only links eligible roots', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const { resolveFindingFilePath } = await import('../workspace/findingLocator');
    const folder = vscodeMock.Uri.file('/b/src') as unknown as Uri;
    const roots = [
      { root: '/b/src', canLink: true },
      { root: '/b/src/main/java', canLink: false },
      { root: '/b/src/test/java', canLink: true },
      { root: '/b', canLink: false },
    ];
    const calls: unknown[][] = [];
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths: async (...args) => {
          calls.push(args);
          return new Map([
            ['demo/Main.java', '/b/src/main/java/demo/Main.java'],
            ['demo/Test.java', '/b/src/test/java/demo/Test.java'],
            ['demo/Alias.java', '/b/src/main/java/demo/Alias.java'],
            ['src/Root.java', '/b/src/Root.java'],
          ]);
        },
        realpath: async (file) =>
          file === '/b/src/main/java/demo/Alias.java'
            ? path.normalize('/b/src/test/java/demo/Alias.java')
            : file,
        getProjectRootPaths: async () => {
          calls.push(['global']);
          return ['/a'];
        },
      }),
    );
    const known = makeFinding('demo/Known.java');
    known.location.fullPath = '/b/src/Known.java';
    const paths = [
      'demo/Main.java',
      'demo/Test.java',
      'demo/Both.java',
      'demo/Alias.java',
      'src/Root.java',
    ];
    const token = { isCancellationRequested: false } as CancellationToken;
    const { findings: results } = await resolver.addFullPaths(
      [known, ...paths.map(makeFinding), makeFinding('demo/Test.java')],
      { project: { fallback: { folder, roots } } },
      token,
    );
    const fallbackRootUris = roots.map(({ root }) => vscodeMock.Uri.file(root).toString());
    assert.deepStrictEqual(calls, [[{ projectUris: [], fallbackRootUris }, paths, 'all', token]]);
    const [preserved, main, test, ambiguous, alias, projectRoot, duplicate] = results;
    assert.strictEqual(preserved, known);
    for (const finding of [main, ambiguous, projectRoot]) {
      assert.strictEqual(finding.location.sourceResolution, 'unresolved');
      assert.strictEqual(await resolveFindingFilePath(finding), undefined);
    }
    for (const finding of [test, duplicate]) {
      assert.strictEqual(finding.location.fullPath, '/b/src/test/java/demo/Test.java');
    }
    assert.strictEqual(alias.location.fullPath, path.normalize('/b/src/test/java/demo/Alias.java'));

    const blocked = roots.filter(({ canLink }) => !canLink);
    const {
      findings: [unlinked],
    } = await resolver.addFullPaths([makeFinding('demo/Main.java')], {
      project: { fallback: { folder, roots: blocked } },
    });
    assert.strictEqual(unlinked.location.sourceResolution, 'unresolved');
    assert.strictEqual(calls.length, 1);
  });

  it('keeps folder links inside the selection and recovers a local alias of the same file', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const folder = vscodeMock.Uri.file('/b/main/demo') as unknown as Uri;
    const roots = ['/b/main', '/b/test'].map((root) => ({ root, canLink: true }));
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths: async () =>
          new Map([
            ['demo/Link.java', '/b/main/demo/Link.java'],
            ['demo/Alias.java', '/b/test/demo/Alias.java'],
            ['demo/External.java', '/b/main/demo/External.java'],
            ['demo/Peer.java', '/b/test/demo/Peer.java'],
            ['other/Side.java', '/b/main/other/Side.java'],
          ]),
        realpath: async (file) => {
          if (file.endsWith('External.java')) return '/a/External.java';
          if (file.endsWith('Side.java')) return '/b/main/demo/Side.java';
          if (file.endsWith('Alias.java')) return path.join(folder.fsPath, 'Alias.java');
          if (file.endsWith('Link.java')) return '/b/main/demo/nested/Link.java';
          return file;
        },
      }),
    );
    const findings = ['demo/Link', 'demo/Alias', 'demo/External', 'demo/Peer', 'other/Side'];
    const {
      findings: [link, alias, external, peer, side],
    } = await resolver.addFullPaths(
      findings.map((name) => makeFinding(`${name}.java`)),
      { project: { fallback: { folder, roots } } },
    );
    assert.strictEqual(link.location.fullPath, '/b/main/demo/Link.java');
    assert.strictEqual(alias.location.fullPath, path.join(folder.fsPath, 'Alias.java'));
    for (const finding of [external, peer, side]) {
      assert.strictEqual(finding.location.sourceResolution, 'unresolved');
    }

    // Both paths are inside the parent. Reanalysis must keep the same diagnostic URI.
    const parent = vscodeMock.Uri.file('/b') as unknown as Uri;
    const {
      findings: [fromParent],
    } = await resolver.addFullPaths([makeFinding('demo/Alias.java')], {
      project: { fallback: { folder: parent, roots } },
    });
    assert.strictEqual(fromParent.location.fullPath, alias.location.fullPath);

    const testOnly = roots.map(({ root }) => ({ root, canLink: root === '/b/test' }));
    const {
      findings: [fromTest],
    } = await resolver.addFullPaths([makeFinding('demo/Alias.java')], {
      project: { fallback: { folder: parent, roots: testOnly } },
    });
    assert.strictEqual(fromTest.location.fullPath, '/b/test/demo/Alias.java');
  });

  it('keeps the same workspace URI for parent and child lookups through a linked folder', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const parent = vscodeMock.Uri.file('/workspace/B/src') as unknown as Uri;
    const child = vscodeMock.Uri.file('/workspace/B/src/main/java') as unknown as Uri;
    const roots = [child.fsPath, '/workspace/B/src/test/java'].map((root) => ({
      root,
      canLink: true,
    }));
    const relative = 'demo/Broken.java';
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths: async () =>
          new Map([[relative, '/workspace/B/src/test/java/demo/Broken.java']]),
        realpath: async (file) =>
          file.endsWith('Broken.java')
            ? '/physical/B/src/main/java/demo/Broken.java'
            : file.replace('/workspace/B', '/physical/B'),
      }),
    );

    for (const folder of [parent, child]) {
      const {
        findings: [finding],
      } = await resolver.addFullPaths([makeFinding(relative)], {
        project: { fallback: { folder, roots } },
      });
      assert.strictEqual(finding.location.fullPath, path.join(child.fsPath, relative));
    }
  });

  it('discards partial folder matches on cancellation without searching other projects', async () => {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const folder = vscodeMock.Uri.file('/b/src') as unknown as Uri;
    const roots = [{ root: folder.fsPath, canLink: true }];
    const token = { isCancellationRequested: false };
    const resolver = createPathResolver(
      makeDeps({
        requestProjectSourcePaths: async () =>
          new Map([
            ['First.java', '/b/src/First.java'],
            ['Last.java', '/b/src/Last.java'],
          ]),
        realpath: async (file) => {
          if (file.endsWith('Last.java')) token.isCancellationRequested = true;
          return file;
        },
      }),
    );
    const { findings: results } = await resolver.addFullPaths(
      [makeFinding('First.java'), makeFinding('Last.java')],
      { project: { fallback: { folder, roots } } },
      token as CancellationToken,
    );
    assert.ok(token.isCancellationRequested);
    assert.ok(results.every((finding) => finding.location.sourceResolution === 'unresolved'));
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
    const { findings: results } = await resolver.addFullPaths(
      [known, missing, ambiguous, missing],
      lookup,
    );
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
    const { findings: unavailable } = await resolver.addFullPaths([known, missing], {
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
      const {
        findings: [result],
      } = await resolver.addFullPaths([finding], { project: { uri: projectUri, scope: 'all' } }, {
        isCancellationRequested,
      } as CancellationToken);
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
            return { type: FileType.File };
          }
          throw new Error('not found');
        },
      }),
    );

    const { findings: results } = await resolver.addFullPaths(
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
        statPath: async () => ({ type: FileType.File }),
      }),
    );

    const {
      findings: [findingA],
    } = await resolver.addFullPaths([makeFinding('com/acme/Foo.java')], {
      preferredResource: projectA,
    });
    const {
      findings: [findingB],
    } = await resolver.addFullPaths([makeFinding('com/acme/Foo.java')], {
      preferredResource: projectB,
    });

    assert.strictEqual(findingA.location.fullPath, '/workspace/project-a/source/com/acme/Foo.java');
    assert.strictEqual(findingB.location.fullPath, '/workspace/project-b/source/com/acme/Foo.java');
    assert.deepStrictEqual(requestedProjects, ['/workspace/project-a', '/workspace/project-b']);
  });
});

function bytecodeLookup(output: string) {
  const selected = vscodeMock.Uri.file(`/b/${output}`) as unknown as Uri;
  const workspaceFolder = vscodeMock.Uri.file('/b') as unknown as Uri;
  return { project: { fallback: { selected, workspaceFolder } } };
}

function makeDeps(overrides: Partial<PathResolverDeps> = {}): PathResolverDeps {
  return {
    requestProjectSourcePaths: async () => new Map(),
    getClasspaths: async () => undefined,
    getClasspathsOutcome: async () => assert.fail('Unexpected bytecode classpath lookup'),
    getProjectRootPaths: async () => [],
    getPrimaryWorkspaceFolder: () => undefined,
    realpath: async (candidate) => candidate,
    statPath: async () => {
      throw new Error('not found');
    },
    statLocalPath: async () => {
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
