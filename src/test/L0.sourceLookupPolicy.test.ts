import * as assert from 'assert';
import * as path from 'path';
import type { Uri } from 'vscode';
import { installVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const {
  bytecodeLayout,
  bytecodeSourceRoots,
  createSourceLookup,
  externalOutputPeers,
  planFolderLookup,
} = require('../workspace/sourceLookupPolicy') as typeof import('../workspace/sourceLookupPolicy');

describe('source lookup policy', () => {
  const folder = (name: string) => vscode.Uri.file(path.join('/workspace', name)) as unknown as Uri;
  const workspaceFolder = folder('');

  it('restricts fallback for mapped sources without overriding an explicit lookup', () => {
    const roots = ['/workspace/src'];
    const project = { uri: workspaceFolder, scope: 'runtime' as const };
    for (const kind of ['source', 'compilation-unit'] as const) {
      const lookup = createSourceLookup(workspaceFolder, kind, roots, undefined);
      assert.deepStrictEqual(lookup.project, { fallback: 'unavailable' });
      assert.strictEqual(
        createSourceLookup(workspaceFolder, kind, roots, project).project,
        project,
      );
    }
    assert.strictEqual(
      createSourceLookup(workspaceFolder, 'artifact', roots, undefined).project,
      undefined,
    );
  });

  it('only supplies diagnostic ownership for unregistered source folders', () => {
    const source = folder('module/src/main/java');
    const output = folder('module/target/classes');
    const plan = planFolderLookup(source, { kind: 'source', outputPath: output.fsPath });
    assert.strictEqual(plan.sourceFolder?.folder, source);
    assert.deepStrictEqual(
      plan.sourceFolder?.roots.filter((root) => root.canLink),
      [{ root: source.fsPath, canLink: true }],
    );

    const bytecode = planFolderLookup(output, { kind: 'bytecode', workspaceFolder });
    assert.strictEqual(bytecode.sourceFolder, undefined);
    assert.strictEqual(bytecode.includeAnalyzedSourcePaths, true);
  });

  it('checks project sources for conflicts only when a custom folder has a known owner', () => {
    const selected = folder('module/side/src/main/java');
    const outputPath = folder('module/bin/main').fsPath;
    const selection = { kind: 'source' as const, outputPath };
    const local = { root: selected.fsPath, canLink: true };
    const standalone = planFolderLookup(selected, selection);
    assert.deepStrictEqual(standalone.sourceFolder?.roots, [local]);

    const plan = planFolderLookup(selected, { ...selection, managed: true });
    assert.strictEqual(plan.sourceFolder, undefined);
    const policy = plan.projectLookup;
    assert.ok(typeof policy === 'object' && 'fallback' in policy);
    const lookup = policy.fallback;
    assert.ok(typeof lookup === 'object' && 'folder' in lookup);
    assert.deepStrictEqual(
      lookup.roots.filter((root) => root.canLink),
      [local],
    );
    assert.ok(lookup.roots.some(({ root }) => root === folder('module/src/main/java').fsPath));
    assert.ok(!lookup.roots.some(({ root }) => root === folder('module/src/test/java').fsPath));
  });

  it('limits links to the selected owner and checks peers sharing the analyzed output', () => {
    const main = folder('module/src/main/java').fsPath;
    const nested = folder('module/src/main/java/nested').fsPath;
    const custom = folder('module/custom/java').fsPath;
    const output = folder('module/bin/main').fsPath;
    const selection = {
      kind: 'source' as const,
      managed: true,
      outputPath: output,
      folderSources: [
        { root: main, output },
        { root: custom, output },
        { root: nested, output: folder('module/other').fsPath },
      ],
    };
    const selected = folder('module/src/main/java/q');
    assert.deepStrictEqual(planFolderLookup(selected, selection).projectLookup, {
      fallback: {
        folder: selected,
        managed: true,
        roots: [
          { root: main, canLink: true },
          { root: custom, canLink: false },
        ],
      },
    });
    for (const name of ['module/src/main/java/nested/q', 'module/side/src/main/java/q']) {
      assert.deepStrictEqual(planFolderLookup(folder(name), selection).projectLookup, {
        fallback: 'unavailable',
      });
    }

    const external = planFolderLookup(selected, {
      ...selection,
      outputPath: folder('module/target/classes').fsPath,
    }).projectLookup;
    assert.ok(typeof external === 'object' && 'fallback' in external);
    const lookup = external.fallback;
    assert.ok(typeof lookup === 'object' && 'folder' in lookup);
    assert.deepStrictEqual(
      lookup.roots.filter((root) => root.canLink),
      [{ root: main, canLink: true }],
    );
    assert.ok(lookup.roots.some((root) => root.root === custom && !root.canLink));
  });

  it('separates main and test peers only when the external build splits their outputs', () => {
    const main = folder('module/src/main/java');
    const test = folder('module/src/test/java');
    const custom = [folder('module/side/src/test/java'), folder('module/src/test/fixtures')];
    const output = folder('module/ide-classes').fsPath;
    const folderSources = [main, test, ...custom].map(({ fsPath }) => ({ root: fsPath, output }));

    for (const [selected, peer, target] of [
      [main, test, 'bin/main'],
      [test, main, 'bin/test'],
      [main, test, 'bin'],
    ] as const) {
      const policy = planFolderLookup(selected, {
        kind: 'source',
        managed: true,
        outputPath: folder('module/' + target).fsPath,
        folderSources,
      }).projectLookup;
      assert.ok(typeof policy === 'object' && 'fallback' in policy);
      const { fallback } = policy;
      assert.ok(typeof fallback === 'object' && 'folder' in fallback);
      assert.deepStrictEqual(
        fallback.roots.filter(({ canLink }) => canLink),
        [{ root: selected.fsPath, canLink: true }],
      );
      assert.strictEqual(
        fallback.roots.some(({ root }) => root === peer.fsPath),
        target === 'bin',
        target,
      );
      for (const { fsPath } of custom) {
        assert.ok(
          fallback.roots.some(({ root }) => root === fsPath),
          fsPath,
        );
      }
    }
  });

  it('distinguishes an empty selection from missing metadata and a source-less project', () => {
    const source = folder('module/src/main/java/q');
    const custom = folder('module/custom/java/q');
    const selection = {
      kind: 'source' as const,
      managed: true,
      outputPath: folder('module/bin/main').fsPath,
    };
    const unavailable = { fallback: 'unavailable' };
    assert.deepStrictEqual(
      planFolderLookup(source, { ...selection, sourceSelection: 'empty' }).projectLookup,
      unavailable,
    );
    assert.deepStrictEqual(
      planFolderLookup(custom, { ...selection, metadataStatus: 'mismatch' }).projectLookup,
      unavailable,
    );
    assert.deepStrictEqual(
      planFolderLookup(custom, { ...selection, metadataStatus: 'failed' }).projectLookup,
      { fallback: 'metadata-failed' },
    );
    assert.deepStrictEqual(
      planFolderLookup(source, { ...selection, metadataStatus: 'failed' }).projectLookup,
      planFolderLookup(source, selection).projectLookup,
    );
    assert.notDeepStrictEqual(
      planFolderLookup(custom, { ...selection, sourceSelection: 'source-less' }).projectLookup,
      unavailable,
    );
  });

  it('requests output depth below the workspace root, including direct children', () => {
    const selection = { kind: 'bytecode' as const, workspaceFolder };
    assert.strictEqual(
      planFolderLookup(workspaceFolder, selection).includeAnalyzedSourcePaths,
      false,
    );
    for (const name of [
      'bin',
      'custom-output',
      'module',
      'bin/demo',
      'module/bin/demo',
      'target/classes',
    ]) {
      const selected = folder(name);
      const plan = planFolderLookup(selected, selection);
      assert.strictEqual(plan.includeAnalyzedSourcePaths, true);
      assert.deepStrictEqual(plan.projectLookup, { fallback: { selected, workspaceFolder } });
    }
    const outside = planFolderLookup(folder('../outside/bin'), selection);
    assert.deepStrictEqual(outside.projectLookup, { fallback: 'unavailable' });
    assert.strictEqual(outside.includeAnalyzedSourcePaths, false);
  });

  it('classifies the output itself and uses path markers only for unverified packages', () => {
    const workspace = folder('src/test/loose').fsPath;
    for (const [selected, depth, base, sourceSet] of [
      ['bin/demo/classes', 2, '', 'unknown'],
      ['target/classes', 0, '', 'main'],
      ['custom-output', 0, '', undefined],
      ['dist/classes', 0, 'dist', 'unknown'],
      ['module/target/classes/demo', 1, 'module', 'main'],
      ['module/build/classes/java/test', 0, 'module', 'test'],
      ['module/target/classes/demo', undefined, 'module', 'main'],
      ['module/target/test-classes/demo', undefined, 'module', 'test'],
      [
        'module/target/test-classes/demo/target/classes',
        0,
        'module/target/test-classes/demo',
        'main',
      ],
    ] as const) {
      const layout = bytecodeLayout(path.join(workspace, selected), workspace, depth);
      assert.ok(layout);
      assert.strictEqual(layout.start, path.join(workspace, base), selected);
      assert.strictEqual(layout.outputSet, sourceSet, selected);
      const { roots } = bytecodeSourceRoots(layout.start, layout.outputSet);
      const linkable = ['', 'src'];
      if (sourceSet !== 'test') linkable.push('src/main/java');
      if (sourceSet !== 'main') linkable.push('src/test/java');
      assert.deepStrictEqual(
        roots,
        ['src/main/java', 'src/test/java', 'src/java', 'src', 'java', ''].map((marker) => ({
          root: path.join(layout.start, marker),
          canLink: linkable.includes(marker),
        })),
      );
    }
    assert.strictEqual(bytecodeLayout(path.join(workspace, 'bin/demo'), workspace, 3), undefined);
  });

  it('limits external conflicts to src and the verified output source set', () => {
    const root = path.parse(process.cwd()).root;
    const project = path.join(root, 'external', 'producer');
    for (const [selection, depth, sourceSet] of [
      ['target/classes', 0, 'main'],
      ['target/test-classes/demo', 1, 'test'],
      ['build/classes/java/main/com/classes', 2, 'main'],
      ['build/classes/kotlin/test', 0, 'test'],
      ['bin/main', 0, 'main'],
      ['bin/test', 0, 'test'],
      ['out/production', 0, 'main'],
    ] as const) {
      assert.deepStrictEqual(
        externalOutputPeers(path.join(project, selection), depth),
        [
          { root: path.join(project, 'src', sourceSet, 'java'), canLink: false },
          { root: path.join(project, 'src'), canLink: false },
        ],
        selection,
      );
    }

    assert.deepStrictEqual(
      externalOutputPeers(path.join(project, 'target/classes'), undefined),
      [],
    );
    assert.deepStrictEqual(externalOutputPeers(path.join(root, 'target/classes'), 0), []);
    if (path.sep === '/') {
      // A literal backslash does not separate the project from a target directory.
      assert.deepStrictEqual(
        externalOutputPeers(path.join(root, 'staging\\target/classes'), 0),
        [],
      );
    }
    for (const output of ['bin', 'out', 'dist/classes', 'build/classes', 'cache']) {
      assert.deepStrictEqual(externalOutputPeers(path.join(project, output), 0), [], output);
    }
  });
});
