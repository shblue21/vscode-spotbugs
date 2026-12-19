/* eslint-disable @typescript-eslint/naming-convention */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Uri } from 'vscode';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

describe('source-less project target selection', () => {
  let restoreGateway: () => void;

  beforeEach(() => {
    installVscodeMock();
    resetVscodeMock();
    const gateway = require('../lsp/javaLsGateway') as typeof import('../lsp/javaLsGateway');
    const original = { ...gateway };
    restoreGateway = () => {
      Object.assign(gateway, original);
    };
  });

  afterEach(() => restoreGateway());

  for (const rootOutput of [false, true]) {
    it(`routes confirmed source-less output to artifacts${rootOutput ? ' even at the project root' : ''}`, async () => {
      const vscode = installVscodeMock();
      const project = fs.mkdtempSync(path.join(os.tmpdir(), 'spotbugs-source-less-'));
      const output = rootOutput ? project : path.join(project, 'bin');
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, 'A.class'), 'target inventory fixture');
      const library = path.join(project, 'helper.jar');
      fs.writeFileSync(library, 'library fixture');
      const uri = vscode.Uri.file(project) as any;
      const gateway = require('../lsp/javaLsGateway') as typeof import('../lsp/javaLsGateway');
      gateway.requestJavaClasspaths = async () => ({
        projectRoot: uri.toString(),
        classpaths: [library],
        modulepaths: [],
      });
      let settings: Record<string, unknown> | undefined = {
        'org.eclipse.jdt.ls.core.sourcePaths': [],
        'org.eclipse.jdt.ls.core.outputPath': output,
        'org.eclipse.jdt.ls.core.classpathEntries': [{ kind: 1, path: library, attributes: {} }],
      };
      gateway.requestJavaProjectSettings = async () =>
        settings ? { settings, declaredSourceOutputs: {} } : undefined;
      const runner =
        require('../workspace/classpathCommandRunner') as typeof import('../workspace/classpathCommandRunner');
      const resolver =
        require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
      try {
        const metadata = await runner.lookupJavaProjectClasspath(uri, { scope: 'runtime' });
        assert.strictEqual(metadata.status, 'resolved');
        if (metadata.status !== 'resolved') throw new Error('Expected resolved');
        assert.strictEqual(metadata.classpath.sourceSelection, 'source-less');
        // Do not rewrite the existing candidate list or runtime policy in this fix.
        assert.deepStrictEqual(metadata.classpath.sourcepaths, [library]);
        assert.deepStrictEqual(metadata.classpath.runtimeClasspaths, [library]);
        const target = await resolver.resolveProjectAnalysisTargetDetailed(uri, uri);
        assert.strictEqual(target.resolution.status, 'ok');
        if (target.resolution.status !== 'ok') throw new Error('Expected target');
        assert.strictEqual(target.resolution.target.unit.inputs[0].kind, 'artifact');
        assert.strictEqual(target.resolution.target.unit.inputs[0].path, output);
        const previousSettings = settings;
        const emptySource = path.join(project, 'empty-source');
        fs.mkdirSync(emptySource);
        settings = { ...settings, 'org.eclipse.jdt.ls.core.sourcePaths': [emptySource] };
        const withSource = await resolver.resolveProjectAnalysisTargetDetailed(uri, uri);
        assert.strictEqual(withSource.resolution.status, 'ok');
        if (withSource.resolution.status === 'ok') {
          assert.strictEqual(withSource.resolution.target.unit.inputs[0].kind, 'source');
          assert.strictEqual(withSource.resolution.target.unit.inputs[0].path, project);
        }
        settings = previousSettings;
        if (!rootOutput) {
          fs.unlinkSync(path.join(output, 'A.class'));
          assert.notStrictEqual(
            (await resolver.resolveProjectAnalysisTargetDetailed(uri, uri)).resolution.status,
            'ok',
          );
        }
        settings = undefined;
        const failed = await runner.lookupJavaProjectClasspath(uri, { scope: 'runtime' });
        assert.strictEqual(failed.status, 'resolved');
        if (failed.status === 'resolved')
          assert.strictEqual(failed.classpath.sourceSelection, 'unknown');
      } finally {
        fs.rmSync(project, { recursive: true, force: true });
      }
    });
  }

  it('skips test-only projects but keeps output discovery for external runtime sources and missing settings', async () => {
    const vscode = installVscodeMock();
    const gateway = require('../lsp/javaLsGateway') as typeof import('../lsp/javaLsGateway');
    const { resolveProjectAnalysisTargetDetailed } =
      require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spotbugs-test-only-'));
    const projectUri = vscode.Uri.file(root) as unknown as Uri;
    const mainOutput = path.join(root, 'bin/main');
    const testSource = path.join(root, 'checks');
    const testOutput = path.join(root, 'bin/checks');
    const sharedSource = path.resolve(root, '../shared');
    const entries: Record<string, unknown>[] = [
      { kind: 3, path: testSource, output: testOutput, attributes: { test: 'true' } },
      { kind: 1, path: path.join(root, 'lib.jar') },
    ];
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: projectUri.toString(),
      classpaths: [mainOutput],
      modulepaths: [],
    });
    gateway.requestJavaProjectSettings = async () => ({
      settings: {
        'org.eclipse.jdt.ls.core.sourcePaths': entries
          .filter((entry) => entry.kind === 3)
          .map((entry) => entry.path),
        'org.eclipse.jdt.ls.core.classpathEntries': entries,
      },
      declaredSourceOutputs: {},
    });
    try {
      fs.mkdirSync(mainOutput, { recursive: true });
      fs.writeFileSync(path.join(mainOutput, 'Shared.class'), '');
      const testOnly = await resolveProjectAnalysisTargetDetailed(projectUri, projectUri);
      assert.strictEqual(testOnly.resolution.status, 'no-class-targets');
      assert.strictEqual(testOnly.resolution.reason, 'test-only');
      assert.ok(!testOnly.issues.some((issue) => issue.code === 'OUTPUT_FALLBACK_USED'));

      const runtime = { kind: 3, path: sharedSource, output: mainOutput };
      entries.push(runtime);
      const mixed = await resolveProjectAnalysisTargetDetailed(projectUri, projectUri);
      assert.strictEqual(mixed.resolution.status, 'ok');
      assert.strictEqual(mixed.resolution.target.unit.inputs[0].path, mainOutput);

      runtime.output = path.join(root, 'bin/production');
      fs.renameSync(mainOutput, runtime.output);
      fs.mkdirSync(testOutput);
      fs.writeFileSync(path.join(testOutput, 'Check.class'), '');
      const recovered = await resolveProjectAnalysisTargetDetailed(projectUri, projectUri);
      assert.strictEqual(recovered.resolution.status, 'ok');
      const { inputs, sourceLookup } = recovered.resolution.target.unit;
      assert.strictEqual(inputs[0].kind, 'artifact');
      assert.strictEqual(inputs[0].path, runtime.output);
      assert.deepStrictEqual(inputs[0].resolutionRoots, [runtime.output]);
      assert.deepStrictEqual(sourceLookup.project, { uri: projectUri, scope: 'runtime' });
      assert.ok(recovered.issues.some((issue) => issue.code === 'OUTPUT_FALLBACK_USED'));

      gateway.requestJavaProjectSettings = async () => undefined;
      const unknown = await resolveProjectAnalysisTargetDetailed(projectUri, projectUri);
      assert.strictEqual(unknown.resolution.status, 'ok');
      assert.strictEqual(unknown.resolution.target.unit.inputs[0].path, path.join(root, 'bin'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not infer no sources from incomplete, contradictory, or nonempty settings', async () => {
    const gateway = require('../lsp/javaLsGateway') as typeof import('../lsp/javaLsGateway');
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: 'file:///p',
      classpaths: [],
      modulepaths: [],
    });
    const { lookupJavaProjectClasspath } =
      require('../workspace/classpathCommandRunner') as typeof import('../workspace/classpathCommandRunner');
    for (const settings of [
      {},
      { 'org.eclipse.jdt.ls.core.sourcePaths': [] },
      {
        'org.eclipse.jdt.ls.core.sourcePaths': null,
        'org.eclipse.jdt.ls.core.classpathEntries': [],
      },
      {
        'org.eclipse.jdt.ls.core.sourcePaths': [''],
        'org.eclipse.jdt.ls.core.classpathEntries': [],
      },
      {
        'org.eclipse.jdt.ls.core.sourcePaths': [],
        'org.eclipse.jdt.ls.core.classpathEntries': [{ kind: 3, path: '/p/src' }],
      },
      {
        'org.eclipse.jdt.ls.core.sourcePaths': ['/p/empty-src'],
        'org.eclipse.jdt.ls.core.classpathEntries': [],
      },
    ]) {
      gateway.requestJavaProjectSettings = async () => ({ settings, declaredSourceOutputs: {} });
      const result = await lookupJavaProjectClasspath('file:///p', { scope: 'runtime' });
      assert.strictEqual(result.status, 'resolved');
      if (result.status === 'resolved')
        assert.notStrictEqual(result.classpath.sourceSelection, 'source-less');
    }
  });
});
