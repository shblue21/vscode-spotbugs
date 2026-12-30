import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CancellationToken, Uri } from 'vscode';
import type { ClasspathLookupOutcome } from '../lsp/javaLsOutcome';
import type { SourceLookupContext } from '../model/analysisExecutionUnit';
import type { AnalyzedSources } from '../model/analysisMetadata';
import {
  hasLooseClassTargets,
  type findOutputFolderFromProject,
  type OutputFolderSelectionOptions,
  type OutputTargetPredicate,
} from '../workspace/outputResolver';
import { relativePath } from '../workspace/pathIdentity';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

describe('analysisTargetResolver', () => {
  beforeEach(() => {
    installVscodeMock();
    resetVscodeMock();
  });

  it('propagates classpath issues and emits OUTPUT_FALLBACK_USED when output fallback succeeds', async () => {
    const vscode = installVscodeMock();
    const resolverModule =
      require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
    const resolver = resolverModule.createTargetResolver({
      getClasspathsOutcome: async () => ({
        status: 'resolved',
        classpath: {
          sourceSelection: 'unknown' as const,
          projectRoot: 'file:///workspace/project',
          runtimeClasspaths: ['/deps/classes'],
          targetResolutionRoots: [],
          sourcepaths: [],
        },
        issues: [
          {
            code: 'JAVA_LS_NO_RESULT',
            level: 'warn',
            source: 'java-ls',
            phase: 'get-classpaths',
            message: 'Java LS classpath lookup returned no usable result.',
          },
        ],
      }),
      findOutputFolderFromProject: async () => '/workspace/project/target/classes',
      hasClassTargets: async () => true,
      isBytecodeTarget: () => false,
      getWorkspaceFolder: () =>
        ({
          name: 'workspace',
          index: 0,
          uri: vscode.Uri.file('/workspace') as any,
        }) as any,
      dirname: path.dirname,
      logger: { log: () => undefined } as any,
    });

    const result = await resolver.resolveProjectAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project') as any,
      vscode.Uri.file('/workspace') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.strictEqual(
      result.resolution.status === 'ok' ? result.resolution.target.unit.inputs[0].path : '',
      '/workspace/project/target/classes',
    );
    assert.deepStrictEqual(
      result.resolution.status === 'ok'
        ? result.resolution.target.unit.inputs[0].resolutionRoots
        : undefined,
      ['/workspace/project/target/classes'],
    );
    assert.deepStrictEqual(
      result.issues.map((issue) => issue.code),
      ['JAVA_LS_NO_RESULT', 'OUTPUT_FALLBACK_USED'],
    );
  });

  it('does not emit OUTPUT_FALLBACK_USED when Java LS output metadata is already present', async () => {
    const vscode = installVscodeMock();
    const resolverModule =
      require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
    const resolver = resolverModule.createTargetResolver({
      getClasspathsOutcome: async () => ({
        status: 'resolved',
        classpath: {
          sourceSelection: 'unknown' as const,
          projectRoot: 'file:///workspace/project',
          runtimeClasspaths: ['/deps/classes'],
          targetResolutionRoots: ['/workspace/project/build/classes'],
          sourcepaths: [],
        },
        issues: [],
      }),
      findOutputFolderFromProject: async () => {
        throw new Error('findOutputFolderFromProject should not be called');
      },
      hasClassTargets: async () => true,
      isBytecodeTarget: () => false,
      getWorkspaceFolder: () =>
        ({
          name: 'workspace',
          index: 0,
          uri: vscode.Uri.file('/workspace') as any,
        }) as any,
      dirname: path.dirname,
      logger: { log: () => undefined } as any,
    });

    const result = await resolver.resolveProjectAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project') as any,
      vscode.Uri.file('/workspace') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.deepStrictEqual(result.issues, []);
  });

  it('stops before checking another output when a successful project check is cancelled', async () => {
    const vscode = installVscodeMock();
    const project = vscode.Uri.file('/workspace/project') as unknown as Uri;
    const token = { isCancellationRequested: false };
    const checked: string[] = [];
    const resolver = createResolver(vscode, {
      targetResolutionRoots: ['/workspace/project/bin', '/workspace/project/out'],
      hasClassTargets: async (candidate, scanToken) => {
        assert.strictEqual(scanToken, token);
        checked.push(candidate);
        token.isCancellationRequested = true;
        return true;
      },
    });

    await assert.rejects(
      resolver.resolveProjectAnalysisTargetDetailed(project, project, token as CancellationToken),
      /cancelled/i,
    );
    assert.deepStrictEqual(checked, ['/workspace/project/bin']);
  });

  it('discards a direct artifact match cancelled during the last check', async () => {
    const vscode = installVscodeMock();
    const archive = vscode.Uri.file('/workspace/app.jar') as unknown as Uri;
    const token = { isCancellationRequested: false };
    const resolver = createResolver(vscode, {
      hasClassTargets: async (_, scanToken) => {
        assert.strictEqual(scanToken, token);
        token.isCancellationRequested = true;
        return true;
      },
    });

    await assert.rejects(
      resolver.resolveFileAnalysisTargetDetailed(archive, token as CancellationToken, 'artifact'),
      /cancelled/i,
    );
  });

  it('propagates cancellation when output fallback returns no folder', async () => {
    const vscode = installVscodeMock();
    const project = vscode.Uri.file('/workspace/project') as unknown as Uri;
    const token = { isCancellationRequested: false };
    const resolver = createResolver(vscode, {
      findOutputFolderFromProject: async (_projectRoot, _hasTargets, options) => {
        assert.strictEqual(options?.token, token);
        token.isCancellationRequested = true;
        return undefined;
      },
    });

    await assert.rejects(
      resolver.resolveProjectAnalysisTargetDetailed(project, project, token as CancellationToken),
      /cancelled/i,
    );
  });

  it('does not emit OUTPUT_FALLBACK_USED when fallback cannot resolve a usable output folder', async () => {
    const vscode = installVscodeMock();
    const resolverModule =
      require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
    const resolver = resolverModule.createTargetResolver({
      getClasspathsOutcome: async () => ({
        status: 'resolved',
        classpath: {
          sourceSelection: 'unknown' as const,
          projectRoot: 'file:///workspace/project',
          runtimeClasspaths: ['/deps/classes'],
          targetResolutionRoots: ['/workspace/project/target/classes'],
          sourcepaths: [],
        },
        issues: [],
      }),
      findOutputFolderFromProject: async () => undefined,
      hasClassTargets: async () => false,
      isBytecodeTarget: () => false,
      getWorkspaceFolder: () =>
        ({
          name: 'workspace',
          index: 0,
          uri: vscode.Uri.file('/workspace') as any,
        }) as any,
      dirname: path.dirname,
      logger: { log: () => undefined } as any,
    });

    const result = await resolver.resolveProjectAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project') as any,
      vscode.Uri.file('/workspace') as any,
    );

    assert.strictEqual(result.resolution.status, 'no-class-targets');
    assert.strictEqual(result.resolution.reason, 'no-usable-output');
    assert.deepStrictEqual(result.resolution.declaredOutputPaths, [
      '/workspace/project/target/classes',
    ]);
    assert.deepStrictEqual(result.issues, []);
  });

  for (const { name, targetPath, expectedKind } of [
    {
      name: 'Java source file analysis',
      targetPath: '/workspace/project/src/main/java/demo/Repro.java',
      expectedKind: 'file' as const,
    },
    {
      name: 'source folder analysis',
      targetPath: '/workspace/project/src/main/java',
      expectedKind: 'folder' as const,
    },
    {
      name: 'selected output root analysis',
      targetPath: '/workspace/project/target/classes',
      expectedKind: 'returned-files' as const,
    },
    {
      name: 'selected output subfolder analysis',
      targetPath: '/workspace/project/target/classes/demo',
      expectedKind: 'returned-files' as const,
    },
    {
      name: 'output child folders starting with dot-dot characters',
      targetPath: '/workspace/project/target/classes/..generated',
      expectedKind: 'returned-files' as const,
    },
    {
      name: 'output-prefix sibling folder',
      targetPath: '/workspace/project/target/classes-sibling/demo',
      expectedKind: 'folder' as const,
    },
  ]) {
    it(`classifies ${name} as ${expectedKind} diagnostic scope`, async () => {
      const vscode = installVscodeMock();
      const resolver = createResolver(vscode, {
        outputPath: '/workspace/project/target/classes',
      });

      await assertResolvedDiagnosticScope(vscode, resolver, targetPath, expectedKind);
    });
  }

  it('classifies alternate output root subfolders as returned-files diagnostic scope', async () => {
    const vscode = installVscodeMock();
    const resolver = createResolver(vscode, {
      outputPath: '/workspace/project/target/classes',
      runtimeClasspaths: ['/workspace/project/deps/library.jar'],
      targetResolutionRoots: [
        '/workspace/project/target/classes',
        '/workspace/project/target/test-classes',
      ],
    });

    await assertResolvedDiagnosticScope(
      vscode,
      resolver,
      '/workspace/project/target/test-classes/demo',
      'returned-files',
    );
  });

  it('classifies derived output subfolders as returned-files when classpath output is absent', async () => {
    const vscode = installVscodeMock();
    const derivedOutputPath = '/workspace/project/build/classes/java/main';
    const resolver = createResolver(vscode, {
      runtimeClasspaths: ['/workspace/project/deps/library.jar'],
      targetResolutionRoots: [],
      findOutputFolderFromProject: async () => derivedOutputPath,
    });

    await assertResolvedDiagnosticScope(
      vscode,
      resolver,
      '/workspace/project/build/classes/java/main/demo',
      'returned-files',
    );
  });

  it('classifies bytecode and archive analysis as returned-files diagnostic scope', async () => {
    const vscode = installVscodeMock();
    const resolver = createResolver(vscode, {});

    for (const targetPath of [
      '/workspace/project/target/classes/demo/Repro.class',
      '/workspace/project/build/libs/app.jar',
      '/workspace/project/build/libs/app.zip',
    ]) {
      await assertResolvedDiagnosticScope(vscode, resolver, targetPath, 'returned-files');
    }
  });

  it('rejects Java source analysis when archive-only output has no mapped class fallback', async () => {
    const vscode = installVscodeMock();
    const resolver = createResolver(vscode, {
      outputPath: '/workspace/project/target/classes',
      targetResolutionRoots: [],
      findOutputFolderFromProject: async () => undefined,
      hasClassTargets: async () => false,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/src/main/java/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'no-class-targets');
  });

  it('preserves runner paths for project sources and rechecks artifacts with JDT', async () => {
    const vscode = installVscodeMock();
    const project = vscode.Uri.file('/workspace/project') as unknown as Uri;
    const workspace = vscode.Uri.file('/workspace') as unknown as Uri;
    const outputPath = '/workspace/project/target/classes';
    const source = '/workspace/project/src/main/java';
    for (const hasLooseClasses of [false, true]) {
      const resolver = createResolver(vscode, {
        outputPath,
        sourcepaths: [source],
        sourceOutputs: { [source]: outputPath },
        hasClassTargets: async () => true,
        hasLooseClassTargets: async () => hasLooseClasses,
      });
      const { resolution } = await resolver.resolveProjectAnalysisTargetDetailed(
        project,
        workspace,
      );

      assert.strictEqual(resolution.status, 'ok');
      const { inputs, sourceLookup } = resolution.target.unit;
      assert.strictEqual(inputs[0].kind, hasLooseClasses ? 'source' : 'artifact');
      assert.strictEqual(inputs[0].path, hasLooseClasses ? project.fsPath : outputPath);
      assert.deepStrictEqual(
        sourceLookup.project,
        hasLooseClasses ? { fallback: 'unavailable' } : { uri: project, scope: 'runtime' },
      );
    }
  });

  it('stops at the first loose class match without dropping other project outputs', async () => {
    const vscode = installVscodeMock();
    const project = vscode.Uri.file('/workspace/project') as unknown as Uri;
    const roots = ['/workspace/project/bin', '/workspace/project/generated'];
    for (const [index, match] of roots.entries()) {
      const checked: string[] = [];
      const resolver = createResolver(vscode, {
        targetResolutionRoots: roots,
        sourcepaths: ['/workspace/project/src'],
        hasLooseClassTargets: async (candidate) => {
          checked.push(candidate);
          return candidate === match;
        },
      });

      const { resolution } = await resolver.resolveProjectAnalysisTargetDetailed(project, project);
      assert.strictEqual(resolution.status, 'ok');
      const [input] = resolution.target.unit.inputs;
      assert.strictEqual(input.kind, 'source');
      assert.deepStrictEqual(input.resolutionRoots, roots);
      assert.deepStrictEqual(checked, roots.slice(0, index + 1));
    }
  });

  it('stops before the next project output when a loose class check is cancelled', async () => {
    const vscode = installVscodeMock();
    const project = vscode.Uri.file('/workspace/project') as unknown as Uri;
    const token = { isCancellationRequested: false };
    const checked: string[] = [];
    const resolver = createResolver(vscode, {
      targetResolutionRoots: ['/workspace/project/bin', '/workspace/project/generated'],
      sourcepaths: ['/workspace/project/src'],
      hasLooseClassTargets: async (candidate) => {
        checked.push(candidate);
        token.isCancellationRequested = true;
        return false;
      },
    });

    await assert.rejects(
      resolver.resolveProjectAnalysisTargetDetailed(project, project, token as CancellationToken),
      /cancelled/i,
    );
    assert.deepStrictEqual(checked, ['/workspace/project/bin']);
  });

  it('verifies linked project sources and uses artifacts only for a filesystem fallback', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } =
      require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
    const project = vscode.Uri.file('/workspace/app') as unknown as Uri;
    const src = '/workspace/app/src';
    const bin = '/workspace/app/bin';
    const jdt = '/jdt/app/bin';
    const empty = '/jdt/empty';
    const token = { isCancellationRequested: false } as CancellationToken;
    const resolve = async (
      outputs: string[],
      mappedOutput: string,
      sourceSelection: 'selected' | 'unknown' = 'selected',
    ) => {
      const resolver = createTargetResolver({
        getClasspathsOutcome: async () => ({
          status: 'resolved',
          classpath: {
            projectRoot: project.toString(),
            hasVerifiedProjectLink: true,
            sourceSelection,
            runtimeClasspaths: [jdt],
            sourcepaths: [src],
            sourceOutputs: { [src]: mappedOutput },
            targetResolutionRoots: outputs,
          },
          issues: [],
        }),
        hasClassTargets: async (candidate) => candidate === bin || candidate === jdt,
        hasLooseClassTargets: async (candidate, scanToken) => {
          assert.strictEqual(scanToken, token);
          assert.strictEqual(candidate, jdt);
          return true;
        },
        findOutputFolderFromProject: async (_projectRoot, _hasTargets, options) => {
          assert.strictEqual(options?.token, token);
          return bin;
        },
      });
      const { resolution, issues } = await resolver.resolveProjectAnalysisTargetDetailed(
        project,
        project,
        token,
      );
      assert.strictEqual(resolution.status, 'ok');
      const unit = resolution.target.unit;
      assert.deepStrictEqual(unit.sourceLookup.project, { uri: project, scope: 'runtime' });
      assert.deepStrictEqual(unit.targetSourceRoots, [src]);
      return { input: unit.inputs[0], issues };
    };

    const { input: preferred } = await resolve([jdt], jdt);
    assert.strictEqual(preferred.kind, 'source');
    assert.strictEqual(preferred.path, project.fsPath);

    const { input: alternate, issues: alternateIssues } = await resolve([empty, jdt], jdt);
    assert.strictEqual(alternate.kind, 'source');
    assert.deepStrictEqual(alternate.sourceOutputs, { [src]: jdt });
    assert.deepStrictEqual(
      alternateIssues.map((issue) => issue.code),
      ['OUTPUT_FALLBACK_USED'],
    );

    for (const selection of ['selected', 'unknown'] as const) {
      const { input: fallback, issues } = await resolve([empty], empty, selection);
      assert.deepStrictEqual(
        issues.map((issue) => issue.code),
        ['OUTPUT_FALLBACK_USED'],
      );
      assert.strictEqual(fallback.kind, 'artifact');
      assert.strictEqual(fallback.path, bin);
      assert.deepStrictEqual(fallback.resolutionRoots, [bin]);
      assert.strictEqual(fallback.sourceOutputs, undefined);
    }
  });

  it('keeps test bytecode out of project fallbacks without blocking an empty test subtree', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } =
      require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spotbugs-runtime-'));
    const project = vscode.Uri.file(root) as unknown as Uri;
    const bin = path.join(root, 'bin');
    const tests = path.join(bin, 'test');
    const production = path.join(bin, 'production');
    const generated = path.join(bin, 'generated');
    const other = path.join(root, 'classes');
    const classpath = {
      sourceSelection: 'empty' as const,
      projectRoot: project.toString(),
      runtimeClasspaths: [],
      targetResolutionRoots: [] as string[],
      sourcepaths: [],
      projectSourceInfo: {
        hasRuntimeSources: true,
        runtimeOnlyOutputs: [production, generated],
        externalRuntimeSources: [
          { path: '/shared', output: production, nestedSourceRoots: ['/shared/tests'] },
          { path: '/another', output: generated, nestedSourceRoots: [] },
        ],
        testOnlyOutputs: [tests],
      },
    };
    const resolver = createTargetResolver({
      getClasspathsOutcome: async () => ({ status: 'resolved', classpath, issues: [] }),
    });
    const resolve = async () => {
      const { resolution } = await resolver.resolveProjectAnalysisTargetDetailed(project, project);
      return resolution.status === 'ok' ? resolution.target.unit.inputs[0].path : resolution.status;
    };
    try {
      fs.mkdirSync(tests, { recursive: true });
      fs.writeFileSync(path.join(bin, 'Runtime.class'), '');
      const { resolution: parent } = await resolver.resolveProjectAnalysisTargetDetailed(
        project,
        project,
      );
      assert.strictEqual(parent.status, 'ok');
      assert.strictEqual(parent.target.unit.inputs[0].path, bin);
      assert.strictEqual(parent.target.diagnosticScope, undefined);

      fs.writeFileSync(path.join(tests, 'Check.class'), '');
      assert.strictEqual(await resolve(), 'no-class-targets');

      fs.mkdirSync(production);
      fs.writeFileSync(path.join(production, 'Shared.class'), '');
      const { resolution } = await resolver.resolveProjectAnalysisTargetDetailed(project, project);
      assert.strictEqual(resolution.status, 'ok');
      assert.strictEqual(resolution.target.unit.inputs[0].path, production);
      assert.deepStrictEqual(resolution.target.diagnosticScope, {
        kind: 'project-output',
        projectUri: project,
        externalRoots: [{ path: '/shared', nestedSourceRoots: ['/shared/tests'] }],
      });

      fs.mkdirSync(generated);
      fs.writeFileSync(path.join(generated, 'Generated.class'), '');
      assert.strictEqual(await resolve(), 'no-class-targets');
      fs.rmSync(generated, { recursive: true });

      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, 'Api.jar'), '');
      assert.strictEqual(await resolve(), other);

      // The restriction applies only to fallback candidates, never a declared runtime output.
      classpath.targetResolutionRoots = [bin];
      assert.strictEqual(await resolve(), bin);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses a Java LS-declared external output when the default is empty', async () => {
    const vscode = installVscodeMock();
    const workspaceOutput = '/external/custom-main-output';
    const resolver = createResolver(vscode, {
      outputPath: '/workspace/project/empty-default-output',
      targetResolutionRoots: [workspaceOutput],
      findOutputFolderFromProject: async () => undefined,
      hasClassTargets: async (targetPath: string) => targetPath === workspaceOutput,
      hasLooseClassTargets: async () => assert.fail('No source paths to map'),
    });

    const result = await resolver.resolveProjectAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project') as any,
      vscode.Uri.file('/workspace') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.strictEqual(
      result.resolution.status === 'ok' ? result.resolution.target.unit.inputs[0].path : undefined,
      workspaceOutput,
    );
  });

  it('prefers the declared output when an external build populates it during discovery', async () => {
    const vscode = installVscodeMock();
    const project = vscode.Uri.file('/workspace/project') as unknown as Uri;
    const preferred = '/workspace/project/target/classes';
    const alternate = '/external/classes';
    let preferredReady = false;
    const resolver = createResolver(vscode, {
      targetResolutionRoots: [preferred, alternate],
      hasClassTargets: async (candidate) => {
        if (candidate === alternate) preferredReady = true;
        return preferredReady;
      },
    });

    const { resolution, issues } = await resolver.resolveProjectAnalysisTargetDetailed(
      project,
      project,
    );
    assert.strictEqual(resolution.status, 'ok');
    const [input] = resolution.target.unit.inputs;
    assert.strictEqual(input.path, preferred);
    assert.deepStrictEqual(input.resolutionRoots, [preferred, alternate]);
    assert.deepStrictEqual(issues, []);
  });

  it('keeps shared sources limited to initially usable outputs when the preferred output recovers', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    const project = vscode.Uri.file('/workspace/project') as unknown as Uri;
    const preferred = '/workspace/project/target/classes';
    const alternate = '/external/classes';
    const src = '/workspace/project/src';
    const generated = '/workspace/project/generated';
    let preferredReady = false;
    const resolver = createTargetResolver({
      getClasspathsOutcome: async () => ({
        status: 'resolved',
        issues: [],
        classpath: {
          projectRoot: project.toString(),
          sourceSelection: 'selected',
          runtimeClasspaths: [preferred, alternate],
          targetResolutionRoots: [preferred, alternate],
          sourcepaths: [src, generated],
          sourceOutputs: { [src]: preferred, [generated]: alternate },
          sharedSources: [
            { path: '/shared/A', output: preferred, nestedSourceRoots: [] },
            { path: '/shared/B', output: alternate, nestedSourceRoots: [] },
          ],
        },
      }),
      hasClassTargets: async (candidate) => {
        if (candidate === alternate) preferredReady = true;
        return preferredReady;
      },
      hasLooseClassTargets: async () => true,
    });

    const { resolution } = await resolver.resolveProjectAnalysisTargetDetailed(project, project);
    assert.strictEqual(resolution.status, 'ok');
    const { inputs, sourceLookup } = resolution.target.unit;
    assert.deepStrictEqual(inputs[0].resolutionRoots, [preferred, alternate]);
    assert.deepStrictEqual(
      inputs.map((input) => input.path),
      [project.fsPath, '/shared/B'],
    );
    assert.deepStrictEqual(sourceLookup.roots, [src, generated, '/shared/B']);
  });

  it('returns accepted output path as the Java source target-resolution root', async () => {
    const vscode = installVscodeMock();
    const resolver = createResolver(vscode, {
      outputPath: '/workspace/project/build/classes/java/main',
      targetResolutionRoots: ['/workspace/project/target/classes'],
      hasClassTargets: async (targetPath: string) =>
        targetPath === '/workspace/project/build/classes/java/main/demo/Repro.class',
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/src/main/java/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.deepStrictEqual(
      result.resolution.status === 'ok'
        ? result.resolution.target.unit.inputs[0].resolutionRoots
        : undefined,
      ['/workspace/project/build/classes/java/main'],
    );
  });

  it('accepts workspace-level Java LS output paths for selected project sources', async () => {
    const vscode = installVscodeMock();
    const resolver = createResolver(vscode, {
      outputPath: '/workspace/build/classes/java/main',
      targetResolutionRoots: [],
      findOutputFolderFromProject: async () => undefined,
      hasClassTargets: async (targetPath: string) =>
        targetPath === '/workspace/build/classes/java/main/demo/Repro.class',
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/src/main/java/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.deepStrictEqual(
      result.resolution.status === 'ok'
        ? result.resolution.target.unit.inputs[0].resolutionRoots
        : undefined,
      ['/workspace/build/classes/java/main'],
    );
  });

  it('falls back to target-resolution roots when Java source outputPath lacks the mapped class', async () => {
    const vscode = installVscodeMock();
    const archiveOutput = '/workspace/project/build/classes/java/main';
    const looseOutput = '/workspace/project/target/classes';
    const resolver = createResolver(vscode, {
      outputPath: archiveOutput,
      targetResolutionRoots: [archiveOutput, looseOutput],
      findOutputFolderFromProject: async () => {
        throw new Error('project fallback should not be used');
      },
      hasClassTargets: async (targetPath: string) =>
        targetPath === `${looseOutput}/demo/Repro.class`,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/src/main/java/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.deepStrictEqual(
      result.resolution.status === 'ok'
        ? result.resolution.target.unit.inputs[0].resolutionRoots
        : undefined,
      [looseOutput],
    );
    assert.deepStrictEqual(
      result.issues.map((issue) => issue.code),
      ['OUTPUT_FALLBACK_USED'],
    );
  });

  it('ranks fallback output roots by Java source set', async () => {
    const vscode = installVscodeMock();
    const mainOutput = '/workspace/project/target/classes';
    const testOutput = '/workspace/project/target/test-classes';

    for (const testCase of [
      {
        sourcePath: '/workspace/project/src/test/java/demo/Foo.java',
        roots: [mainOutput, testOutput],
        expectedRoots: [testOutput, mainOutput],
      },
      {
        sourcePath: '/workspace/project/src/main/java/demo/Foo.java',
        roots: [testOutput, mainOutput],
        expectedRoots: [mainOutput, testOutput],
      },
    ]) {
      const resolver = createResolver(vscode, {
        targetResolutionRoots: testCase.roots,
        findOutputFolderFromProject: async () => {
          throw new Error('project fallback should not be used');
        },
        hasClassTargets: async (targetPath: string) =>
          targetPath === `${mainOutput}/demo/Foo.class` ||
          targetPath === `${testOutput}/demo/Foo.class`,
      });

      const result = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(testCase.sourcePath) as any,
      );

      assert.strictEqual(result.resolution.status, 'ok', testCase.sourcePath);
      assert.deepStrictEqual(
        result.resolution.status === 'ok'
          ? result.resolution.target.unit.inputs[0].resolutionRoots
          : undefined,
        testCase.expectedRoots,
        testCase.sourcePath,
      );
    }
  });

  it('resolves Java source analysis through Java LS sourcepaths before source markers', async () => {
    const vscode = installVscodeMock();
    const outputRoot = '/workspace/project/target/classes';
    const resolver = createResolver(vscode, {
      outputPath: outputRoot,
      sourcepaths: ['/workspace/project/generated-sources'],
      hasClassTargets: async (targetPath: string) =>
        targetPath === `${outputRoot}/demo/Repro.class`,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/generated-sources/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
  });

  it('prefers the longest matching Java LS sourcepath for Java source analysis', async () => {
    const vscode = installVscodeMock();
    const outputRoot = '/workspace/project/target/classes';
    const resolver = createResolver(vscode, {
      outputPath: outputRoot,
      sourcepaths: [
        '/workspace/project/generated-sources',
        '/workspace/project/generated-sources/demo',
      ],
      hasClassTargets: async (targetPath: string) => targetPath === `${outputRoot}/Repro.class`,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/generated-sources/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
  });

  it('does not fall back to a broader Java LS sourcepath when the longest candidate has no class', async () => {
    const vscode = installVscodeMock();
    const outputRoot = '/workspace/project/target/classes';
    const resolver = createResolver(vscode, {
      outputPath: outputRoot,
      sourcepaths: [
        '/workspace/project/generated-sources',
        '/workspace/project/generated-sources/demo',
      ],
      hasClassTargets: async (targetPath: string) =>
        targetPath === `${outputRoot}/demo/Repro.class`,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/generated-sources/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'no-class-targets');
  });

  it('does not match Java LS sourcepaths by string prefix alone', async () => {
    const vscode = installVscodeMock();
    const outputRoot = '/workspace/project/target/classes';
    const resolver = createResolver(vscode, {
      outputPath: outputRoot,
      sourcepaths: ['/workspace/project/generated'],
      hasClassTargets: async (targetPath: string) =>
        targetPath === `${outputRoot}/-sources/demo/Repro.class`,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/generated-sources/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'no-class-targets');
  });

  it('lets Java identify classes without a filename match only in the owning source output', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } =
      require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spotbugs-source-file-'));
    const src = path.join(root, 'src');
    const nested = path.join(src, 'generated');
    const output = path.join(root, 'bin');
    const other = path.join(root, 'other');
    const file = vscode.Uri.file(path.join(nested, 'demo', 'Definitions.java')) as unknown as Uri;
    const mappings: Record<string, string> = { [src]: other };
    const token = { isCancellationRequested: false } as CancellationToken;
    const resolver = createTargetResolver({
      hasLooseClassTargets: async (candidate, scanToken) => {
        assert.strictEqual(scanToken, token);
        return hasLooseClassTargets(candidate, scanToken);
      },
      getClasspathsOutcome: async () => ({
        status: 'resolved',
        issues: [],
        classpath: {
          projectRoot: vscode.Uri.file(root).toString(),
          sourceSelection: 'selected',
          sourcepaths: [src, nested],
          sourceOutputs: mappings,
          targetResolutionRoots: [other, output],
          runtimeClasspaths: [],
        },
      }),
      findOutputFolderFromProject: async () => undefined,
      getWorkspaceFolder: () => undefined,
    });
    const resolve = async () =>
      (await resolver.resolveFileAnalysisTargetDetailed(file, token)).resolution;
    try {
      fs.mkdirSync(path.dirname(file.fsPath), { recursive: true });
      fs.writeFileSync(file.fsPath, 'package demo; class Broken {}');
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, 'Other.class'), '');
      fs.mkdirSync(path.join(output, 'demo'), { recursive: true });
      fs.writeFileSync(path.join(output, 'demo', 'Broken.class'), '');

      assert.strictEqual((await resolve()).status, 'no-class-targets');
      mappings[nested] = root;
      assert.strictEqual((await resolve()).status, 'no-class-targets');

      mappings[nested] = output;
      const { resolution: resolved, issues } = await resolver.resolveFileAnalysisTargetDetailed(
        file,
        token,
      );
      assert.strictEqual(resolved.status, 'ok');
      assert.deepStrictEqual(issues, []);
      assert.strictEqual(resolved.target.isJavaSourceDirectory, undefined);
      assert.strictEqual(resolved.target.unit.inputs[0].kind, 'compilation-unit');
      assert.deepStrictEqual(resolved.target.unit.sourceLookup.project, {
        fallback: 'unavailable',
      });
      assert.deepStrictEqual(resolved.target.unit.inputs[0].resolutionRoots, [output]);
      assert.deepStrictEqual(resolved.target.diagnosticScope, { kind: 'file', uri: file });

      fs.renameSync(
        path.join(output, 'demo', 'Broken.class'),
        path.join(output, 'demo', 'Broken.jar'),
      );
      assert.strictEqual((await resolve()).status, 'no-class-targets');

      // An existing filename match still takes precedence over deferred matching.
      fs.writeFileSync(path.join(output, 'demo', 'Broken.class'), '');
      fs.mkdirSync(path.join(other, 'demo'));
      fs.writeFileSync(path.join(other, 'demo', 'Definitions.class'), '');
      const existing = await resolve();
      assert.strictEqual(existing.status, 'ok');
      assert.strictEqual(existing.target.isJavaSourceDirectory, undefined);
      assert.deepStrictEqual(existing.target.unit.inputs[0].resolutionRoots, [other]);
      assert.strictEqual(existing.target.unit.inputs[0].kind, 'source');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects Java source output roots with only same-basename unmapped class', async () => {
    const vscode = installVscodeMock();
    const outputRoot = '/workspace/project/target/classes';
    const resolver = createResolver(vscode, {
      targetResolutionRoots: [outputRoot],
      sourcepaths: ['/workspace/project/generated-sources'],
      findOutputFolderFromProject: async () => undefined,
      hasClassTargets: async (targetPath: string) =>
        targetPath === `${outputRoot}/other/Repro.class`,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/generated-sources/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'no-class-targets');
  });

  it('skips archive-only fallback output candidates for Java source analysis', async () => {
    const vscode = installVscodeMock();
    const resolver = createResolver(vscode, {
      targetResolutionRoots: [],
      findOutputFolderFromProject: async (_projectRoot, hasTargets) => {
        for (const candidate of [
          '/workspace/project/build/classes/java/main',
          '/workspace/project/target/classes',
        ]) {
          if (!hasTargets || (await hasTargets(candidate))) {
            return candidate;
          }
        }
        return undefined;
      },
      hasClassTargets: async (targetPath: string) =>
        targetPath === '/workspace/project/target/classes/demo/Repro.class',
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/src/main/java/demo/Repro.java') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.deepStrictEqual(
      result.resolution.status === 'ok'
        ? result.resolution.target.unit.inputs[0].resolutionRoots
        : undefined,
      ['/workspace/project/target/classes'],
    );
  });

  it('rejects a fallback output when the matching class disappears after selection', async () => {
    const vscode = installVscodeMock();
    const file = vscode.Uri.file(
      '/workspace/project/src/main/java/demo/Repro.java',
    ) as unknown as Uri;
    const output = '/workspace/project/bin';
    let classExists = true;
    const resolver = createResolver(vscode, {
      findOutputFolderFromProject: async (_projectRoot, hasTargets) => {
        assert.ok(await hasTargets?.(output));
        classExists = false;
        return output;
      },
      hasClassTargets: async (candidate) =>
        classExists && candidate === `${output}/demo/Repro.class`,
    });

    const { resolution, issues } = await resolver.resolveFileAnalysisTargetDetailed(file);
    assert.strictEqual(resolution.status, 'no-class-targets');
    assert.deepStrictEqual(issues, []);
  });

  it('scopes unregistered source folders without changing analysis roots', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    const project = '/workspace/src/test/loose';
    const main = `${project}/src/main/java`;
    const test = `${project}/src/test/java`;
    const src = `${project}/src`;
    const srcJava = `${src}/java`;
    const java = `${project}/java`;
    const peers = [main, test, srcJava, src, java, project];
    const expectedRoots = (linkable: string[], excluded?: string) =>
      peers
        .filter((root) => root !== excluded)
        .map((root) => ({ root: path.normalize(root), canLink: linkable.includes(root) }));
    const lookup = async (selected: string, output: string, projects?: string[]) => {
      const folder = vscode.Uri.file(selected) as unknown as Uri;
      const resolver = createTargetResolver({
        ...createResolverDeps(vscode, {
          isDirectoryTarget: true,
          containsJavaSources: async () => true,
          findOutputFolderFromProject: async () => output,
        }),
        getJavaProjectRoots: async () => projects,
      });
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(folder);
      assert.strictEqual(resolution.status, 'ok');
      const { unit } = resolution.target;
      assert.deepStrictEqual(unit.inputs[0].resolutionRoots, [output]);
      assert.strictEqual(unit.targetSourceRoots, undefined);
      assert.strictEqual(unit.sourceLookup.roots, undefined);
      const policy = unit.sourceLookup.project;
      assert.ok(policy && typeof policy === 'object' && 'fallback' in policy);
      assert.ok(typeof policy.fallback === 'object' && 'folder' in policy.fallback);
      assert.strictEqual(policy.fallback.folder.fsPath, folder.fsPath);
      return policy.fallback.roots;
    };

    const pkg = `${main}/com/src/test/util`;
    const classes = `${project}/target/classes`;
    const testClasses = `${project}/target/test-classes`;
    assert.deepStrictEqual(await lookup(pkg, classes, ['/other']), expectedRoots([main], test));
    assert.deepStrictEqual(await lookup(`${test}/demo`, testClasses), expectedRoots([test], main));
    assert.deepStrictEqual(await lookup(`${test}/demo`, classes), expectedRoots([]));
    assert.deepStrictEqual(await lookup(`${srcJava}/demo`, classes), expectedRoots([srcJava]));
    assert.deepStrictEqual(await lookup(src, testClasses, []), expectedRoots([test, srcJava, src]));
    for (const root of [test, main, java]) {
      assert.deepStrictEqual(await lookup(`${root}/demo`, `${project}/bin`), expectedRoots([root]));
    }
    const custom = `${project}/custom/java`;
    assert.deepStrictEqual(await lookup(`${custom}/demo`, `${project}/bin`), [
      { root: path.normalize(custom), canLink: true },
    ]);
  });

  it('captures real paths and outputs only for unregistered source folders', async () => {
    const vscode = installVscodeMock();
    const project = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'spotbugs-folder-alias-'));
    try {
      const main = path.join(project, 'src', 'main', 'java');
      const alias = path.join(project, 'src', 'test', 'java');
      const output = path.join(project, 'bin');
      await fs.promises.mkdir(path.join(main, 'demo'), { recursive: true });
      await fs.promises.mkdir(path.dirname(alias));
      await fs.promises.symlink(main, alias, 'junction');
      const folder = vscode.Uri.file(path.join(alias, 'demo')) as unknown as Uri;
      const options = {
        isDirectoryTarget: true,
        containsJavaSources: async () => true,
        findOutputFolderFromProject: async () => output,
      };
      const resolver = createResolver(vscode, options);
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(folder);
      assert.strictEqual(resolution.status, 'ok');
      const scope = resolution.target.diagnosticScope;
      assert.ok(scope?.kind === 'folder' && scope.folderOwner);
      const policy = resolution.target.unit.sourceLookup.project;
      assert.ok(policy && typeof policy === 'object' && 'fallback' in policy);
      assert.ok(typeof policy.fallback === 'object' && 'folder' in policy.fallback);
      assert.strictEqual(scope.folderOwner.folder, folder);
      assert.deepStrictEqual(scope.folderOwner, {
        folder,
        roots: policy.fallback.roots,
        realFolder: await fs.promises.realpath(path.join(main, 'demo')),
        outputRoot: output,
      });
      assert.deepStrictEqual(
        scope.folderOwner.roots.filter((root) => root.canLink),
        [{ root: alias, canLink: true }],
      );

      const managed = createResolver(vscode, {
        ...options,
        projectRootPaths: [project],
        metadataProjectRoot: vscode.Uri.file(project).toString(),
      });
      const registered = await managed.resolveFileAnalysisTargetDetailed(folder);
      assert.strictEqual(registered.resolution.status, 'ok');
      assert.deepStrictEqual(registered.resolution.target.diagnosticScope, {
        kind: 'folder',
        uri: folder,
      });

      await fs.promises.unlink(alias);
      const missing = await resolver.resolveFileAnalysisTargetDetailed(folder);
      assert.strictEqual(missing.resolution.status, 'ok');
      assert.deepStrictEqual(missing.resolution.target.diagnosticScope, {
        kind: 'folder',
        uri: folder,
      });
    } finally {
      await fs.promises.rm(project, { recursive: true, force: true });
    }
  });

  async function assertLocalSource(lookup: SourceLookupContext, folder: string) {
    const { createPathResolver } = await import('../workspace/pathResolver');
    const vscode = await import('vscode');
    const relative = 'demo/Broken.java';
    const expected = path.join(folder, 'Broken.java');
    const paths = createPathResolver({
      realpath: async (file) => file,
      getProjectRootPaths: async () => ['/other'],
      statPath: async () => ({ type: vscode.FileType.File }),
      requestProjectSourcePaths: async (target) => {
        assert.ok(typeof target !== 'string');
        assert.deepStrictEqual(target.projectUris, []);
        const candidates = target.fallbackRootUris.map((uri) =>
          path.join(vscode.Uri.parse(uri).fsPath, relative),
        );
        return candidates.includes(expected) ? new Map([[relative, expected]]) : new Map();
      },
    });
    const { findings } = await paths.addFullPaths(
      [{ patternId: 'NP', location: { realSourcePath: relative } }],
      lookup,
    );
    assert.strictEqual(findings[0].location.fullPath, expected);
  }

  it('preserves source lookup when a plain Java folder falls back to bin', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    const project = '/workspace/project';
    const bin = `${project}/bin`;
    const resolver = createTargetResolver({
      ...createResolverDeps(vscode, {
        isDirectoryTarget: true,
        projectRootPaths: [project],
        containsJavaSources: async () => true,
        findOutputFolderFromProject: async () => bin,
      }),
      getClasspathsOutcome: async () => unavailableClasspath('JAVA_PROJECT_METADATA_MISMATCH'),
    });

    const folder = vscode.Uri.file(`${project}/src/main/java/demo`) as unknown as Uri;
    const { resolution, issues } = await resolver.resolveFileAnalysisTargetDetailed(folder);
    assert.strictEqual(resolution.status, 'ok');
    assert.ok(issues.some((issue) => issue.code === 'JAVA_PROJECT_METADATA_MISMATCH'));
    const { unit, isJavaSourceDirectory } = resolution.target;
    assert.strictEqual(isJavaSourceDirectory, true);
    assert.deepStrictEqual(unit.inputs[0].resolutionRoots, [bin]);
    assert.strictEqual(unit.sourceLookup.roots, undefined);
    assert.deepStrictEqual(resolution.target.diagnosticScope, { kind: 'folder', uri: folder });
    await assertLocalSource(unit.sourceLookup, folder.fsPath);
  });

  it('recovers only registered folder sources without changing analysis inputs or diagnostic ownership', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    const { buildAnalysisRequestPayload } = await import('../lsp/analysisRequestBuilder');
    const project = '/workspace/project';
    const root = project + '/custom/java';
    const output = project + '/bin/main';
    const folder = vscode.Uri.file(root + '/demo') as unknown as Uri;
    const scans: string[] = [];
    let outcome: ClasspathLookupOutcome = {
      ...unavailableClasspath('JAVA_LS_REQUEST_FAILED'),
      folderSources: [{ root, output }],
    };
    const resolver = createTargetResolver({
      ...createResolverDeps(vscode, {
        isDirectoryTarget: true,
        projectRootPaths: [project],
        containsJavaSources: async (selected) => {
          scans.push(selected);
          return true;
        },
        findOutputFolderFromProject: async () => output,
      }),
      getClasspathsOutcome: async (_, options) => ({
        ...outcome,
        folderSources: options?.includeFolderSources ? outcome.folderSources : undefined,
      }),
    });
    const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(folder);
    assert.strictEqual(resolution.status, 'ok');
    const { unit, diagnosticScope } = resolution.target;
    const payload = buildAnalysisRequestPayload({ effort: 'default' }, unit);
    assert.deepStrictEqual(payload.targetResolutionRoots, [output]);
    assert.strictEqual(payload.sourcepaths, null);
    assert.strictEqual(payload.sourceOutputs, undefined);
    assert.strictEqual(payload.sourceLookupPaths, undefined);
    assert.deepStrictEqual(diagnosticScope, { kind: 'folder', uri: folder });
    await assertLocalSource(unit.sourceLookup, folder.fsPath);

    // A verified JDT link can supply sources without replacing the external build output.
    outcome = {
      status: 'unavailable',
      issues: [],
      folderSources: [{ root, output: '/jdt/internal/bin' }],
    };
    const linked = await resolver.resolveFileAnalysisTargetDetailed(folder);
    assert.strictEqual(linked.resolution.status, 'ok');
    assert.deepStrictEqual(
      linked.issues.map((issue) => issue.code),
      ['OUTPUT_FALLBACK_USED'],
    );
    assert.deepStrictEqual(
      buildAnalysisRequestPayload({ effort: 'default' }, linked.resolution.target.unit),
      payload,
    );
    await assertLocalSource(linked.resolution.target.unit.sourceLookup, folder.fsPath);
    assert.deepStrictEqual(scans, [folder.fsPath, folder.fsPath]);
  });

  it('distinguishes missing metadata from a rejected custom source folder', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    const project = '/workspace/project';
    const output = project + '/bin/main';
    const folder = vscode.Uri.file(project + '/side/src/main/java/demo') as unknown as Uri;
    const deps = createResolverDeps(vscode, {
      isDirectoryTarget: true,
      projectRootPaths: [project],
      containsJavaSources: async () => true,
      findOutputFolderFromProject: async () => output,
    });
    const resolved = await deps.getClasspathsOutcome();
    const lookup = async (outcome: ClasspathLookupOutcome) => {
      const resolver = createTargetResolver({
        ...deps,
        getClasspathsOutcome: async (_, options) => ({
          ...outcome,
          folderSources: options?.includeFolderSources ? outcome.folderSources : undefined,
        }),
      });
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(folder);
      assert.strictEqual(resolution.status, 'ok');
      return resolution.target.unit.sourceLookup.project;
    };

    const unavailable = { fallback: 'unavailable' };
    assert.deepStrictEqual(
      await lookup({ ...resolved, folderSources: [{ root: project + '/src/main/java', output }] }),
      unavailable,
    );
    assert.deepStrictEqual(
      await lookup({ ...resolved, classpath: { ...resolved.classpath, sourceSelection: 'empty' } }),
      unavailable,
    );
    assert.deepStrictEqual(
      await lookup(unavailableClasspath('JAVA_PROJECT_METADATA_MISMATCH')),
      unavailable,
    );

    const failed = { fallback: 'metadata-failed' };
    assert.deepStrictEqual(await lookup(unavailableClasspath('JAVA_LS_REQUEST_FAILED')), failed);
    assert.deepStrictEqual(
      await lookup({
        ...resolved,
        issues: [
          {
            code: 'JAVA_LS_PROJECT_SETTINGS_FAILED',
            level: 'warn',
            source: 'java-ls',
            phase: 'get-classpaths',
            message: 'Settings unavailable',
          },
        ],
      }),
      failed,
    );
  });

  it('falls back from archive-only output for Java source folder analysis', async () => {
    const vscode = installVscodeMock();
    const archiveOutput = '/workspace/project/build/classes/java/main';
    const looseOutput = '/workspace/project/target/classes';

    for (const selectedFolder of [
      '/workspace/project/src/main/java/demo',
      '/workspace/project/generated/java/demo',
    ]) {
      const resolver = createResolver(vscode, {
        isDirectoryTarget: true,
        projectRootPaths: ['/workspace/project'],
        outputPath: archiveOutput,
        targetResolutionRoots: [],
        findOutputFolderFromProject: async (_projectRoot, hasTargets) => {
          for (const candidate of [archiveOutput, looseOutput]) {
            if (!hasTargets || (await hasTargets(candidate))) {
              return candidate;
            }
          }
          return undefined;
        },
        hasClassTargets: async (targetPath: string) =>
          targetPath === archiveOutput || targetPath === `${looseOutput}/demo`,
        containsJavaSources: async () => true,
      });

      const result = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(selectedFolder) as any,
      );

      assert.strictEqual(result.resolution.status, 'ok', selectedFolder);
      assert.strictEqual(result.resolution.target.isJavaSourceDirectory, true);
      await assertLocalSource(result.resolution.target.unit.sourceLookup, selectedFolder);
      assert.deepStrictEqual(
        result.resolution.target.unit.inputs[0].resolutionRoots,
        [looseOutput],
        selectedFolder,
      );
      assert.deepStrictEqual(
        result.issues.map((issue) => issue.code),
        ['OUTPUT_FALLBACK_USED'],
        selectedFolder,
      );
    }
  });

  it('does not treat marker-like archive folders without Java sources as source folders', async () => {
    const vscode = installVscodeMock();
    const selectedFolder = '/workspace/project/src/lib';
    const outputRoot = '/workspace/project/target/classes';
    const resolver = createResolver(vscode, {
      outputPath: outputRoot,
      hasClassTargets: async (targetPath: string) => targetPath === selectedFolder,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file(selectedFolder) as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.strictEqual(
      result.resolution.status === 'ok' ? result.resolution.target.unit.inputs[0].path : undefined,
      selectedFolder,
    );
  });

  it('analyzes a bytecode folder without reporting a fallback when no output is found', async () => {
    const vscode = installVscodeMock();
    const folder = vscode.Uri.file('/workspace/project/dist') as unknown as Uri;
    const resolver = createResolver(vscode, {
      isDirectoryTarget: true,
      projectRootPaths: ['/workspace/project'],
      hasClassTargets: async (candidate) => candidate === folder.fsPath,
      findOutputFolderFromProject: async () => undefined,
    });

    const { resolution, issues } = await resolver.resolveFileAnalysisTargetDetailed(folder);
    assert.strictEqual(resolution.status, 'ok');
    assert.strictEqual(resolution.target.unit.inputs[0].path, folder.fsPath);
    assert.deepStrictEqual(issues, []);
  });

  it('does not treat bytecode-only folders under sourcepaths as source folders', async () => {
    const vscode = installVscodeMock();
    const token = { isCancellationRequested: false } as CancellationToken;
    const selectedFolder = '/workspace/project/src/main/java/lib';
    const outputRoot = '/workspace/project/target/classes';
    for (const outputHasClasses of [false, true]) {
      const scans: string[] = [];
      let outputChecks = 0;
      const folderLookups: boolean[] = [];
      const resolver = createResolver(vscode, {
        isDirectoryTarget: true,
        projectRootPaths: ['/workspace/project'],
        outputPath: outputRoot,
        sourcepaths: ['/workspace/project/src/main/java'],
        hasClassTargets: async (targetPath) => {
          if (targetPath === outputRoot) {
            outputChecks++;
            return outputHasClasses;
          }
          return targetPath === selectedFolder;
        },
        containsJavaSources: async (selected, scanToken) => {
          assert.strictEqual(scanToken, token);
          scans.push(selected);
          return false;
        },
        onClasspathProject: (_, options) => folderLookups.push(!!options?.includeFolderSources),
      });

      const result = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(selectedFolder) as any,
        token,
      );

      assert.strictEqual(result.resolution.status, 'ok');
      assert.strictEqual(result.resolution.target.isJavaSourceDirectory, undefined);
      assert.strictEqual(result.resolution.target.unit.inputs[0].path, selectedFolder);
      assert.deepStrictEqual(scans, [selectedFolder]);
      assert.strictEqual(outputChecks, 1);
      assert.deepStrictEqual(folderLookups, [false]);
    }
  });

  it('rejects non-source folders without direct or mapped analysis targets', async () => {
    const vscode = installVscodeMock();
    const selectedFolder = '/workspace/project/src/lib';
    const outputRoot = '/workspace/project/target/classes';
    const resolver = createResolver(vscode, {
      outputPath: outputRoot,
      hasClassTargets: async (targetPath: string) => targetPath === outputRoot,
      containsJavaSources: async () => false,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file(selectedFolder) as any,
    );

    assert.strictEqual(result.resolution.status, 'no-class-targets');
  });

  it('falls back from unusable output for non-source folders with mapped Java sources', async () => {
    const vscode = installVscodeMock();
    const tempRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'spotbugs-folder-source-fallback-'),
    );
    try {
      const projectRoot = path.join(tempRoot, 'project');
      const archiveOutput = path.join(projectRoot, 'build', 'classes', 'java', 'main');
      const looseOutput = path.join(projectRoot, 'target', 'classes');
      await fs.promises.mkdir(path.join(projectRoot, 'src', 'main', 'java', 'demo'), {
        recursive: true,
      });
      await fs.promises.writeFile(
        path.join(projectRoot, 'src', 'main', 'java', 'demo', 'Repro.java'),
        '',
      );

      const resolver = createResolver(vscode, {
        outputPath: archiveOutput,
        targetResolutionRoots: [archiveOutput, looseOutput],
        isDirectoryTarget: true,
        projectRootPaths: [projectRoot],
        metadataProjectRoot: vscode.Uri.file(projectRoot).toString(),
        findOutputFolderFromProject: async () => undefined,
        hasClassTargets: async (targetPath: string) =>
          targetPath === path.join(looseOutput, 'demo', 'Repro.class'),
      });

      const result = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(projectRoot) as any,
      );

      assert.strictEqual(result.resolution.status, 'ok');
      assert.deepStrictEqual(
        result.resolution.status === 'ok'
          ? result.resolution.target.unit.inputs[0].resolutionRoots
          : undefined,
        [looseOutput],
      );
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('leaves class selection to Java for mapped source roots and packages', async () => {
    const vscode = installVscodeMock();
    const src = '/workspace/project/src/main/java';
    const generated = `${src}/demo/generated`;
    const output = '/workspace/project/custom';
    const generatedOutput = '/workspace/project/target/classes';
    const testSource = '/workspace/project/src/test/java';

    const mappings: Record<string, string>[] = [
      { [src]: output },
      { [src]: output, [generated]: generatedOutput },
      {
        [testSource]: '/workspace/project/target/test-classes',
        [src]: generatedOutput,
      },
    ];
    for (const sourceOutputs of mappings) {
      const outputs = Object.values(sourceOutputs);
      const resolver = createResolver(vscode, {
        isDirectoryTarget: true,
        projectRootPaths: ['/workspace/project'],
        sourcepaths: Object.keys(sourceOutputs),
        sourceOutputs,
        targetResolutionRoots: outputs,
        containsJavaSources: async () => true,
        hasClassTargets: async () => assert.fail('Java resolves the compiled classes'),
        findOutputFolderFromProject: async () => assert.fail('Unexpected output fallback'),
      });

      for (const folder of [src, `${src}/demo`]) {
        const { resolution, issues } = await resolver.resolveFileAnalysisTargetDetailed(
          vscode.Uri.file(folder) as unknown as Uri,
        );
        assert.strictEqual(resolution.status, 'ok');
        const { target } = resolution;
        assert.strictEqual(target.isJavaSourceDirectory, true);
        assert.deepStrictEqual(target.diagnosticScope, {
          kind: 'folder',
          uri: vscode.Uri.file(folder),
        });
        assert.deepStrictEqual(target.unit.inputs[0].resolutionRoots, outputs);
        assert.deepStrictEqual(target.unit.inputs[0].sourceOutputs, sourceOutputs);
        assert.deepStrictEqual(issues, []);
      }
    }
  });

  it('keeps output discovery without a usable mapping for the owning source root', async () => {
    const vscode = installVscodeMock();
    const project = '/workspace/project';
    const src = `${project}/src/main/java`;
    const tests = `${project}/src/test/java`;
    const testOutput = `${project}/target/test-classes`;
    const bin = `${project}/bin`;

    const mappings: Record<string, string>[] = [
      {},
      { [tests]: testOutput },
      { [src]: `${project}/unlisted` },
    ];
    for (const sourceOutputs of mappings) {
      const resolver = createResolver(vscode, {
        isDirectoryTarget: true,
        projectRootPaths: [project],
        sourcepaths: [src, tests],
        sourceOutputs,
        targetResolutionRoots: [testOutput],
        containsJavaSources: async () => true,
        hasClassTargets: async (candidate) => candidate === `${bin}/demo`,
        findOutputFolderFromProject: async () => bin,
      });
      const { resolution, issues } = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(`${src}/demo`) as unknown as Uri,
      );
      assert.strictEqual(resolution.status, 'ok');
      assert.deepStrictEqual(resolution.target.unit.inputs[0].resolutionRoots, [bin]);
      assert.deepStrictEqual(
        issues.map((issue) => issue.code),
        ['OUTPUT_FALLBACK_USED'],
      );
    }
  });

  it('keeps output discovery when a source folder overlaps a declared output', async () => {
    const vscode = installVscodeMock();
    const src = '/workspace/project/src';
    const folder = `${src}/demo`;
    const bin = '/workspace/project/bin';
    for (const output of [src, folder, `${folder}/classes`]) {
      const resolver = createResolver(vscode, {
        isDirectoryTarget: true,
        projectRootPaths: ['/workspace/project'],
        sourcepaths: [src],
        sourceOutputs: { [src]: output },
        outputPath: output,
        containsJavaSources: async () => true,
        hasClassTargets: async (candidate) => candidate === `${bin}/demo`,
        findOutputFolderFromProject: async () => bin,
      });
      const { resolution, issues } = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(folder) as unknown as Uri,
      );
      assert.strictEqual(resolution.status, 'ok');
      assert.strictEqual(resolution.target.diagnosticScope?.kind, 'folder');
      assert.deepStrictEqual(resolution.target.unit.inputs[0].resolutionRoots, [bin]);
      assert.deepStrictEqual(
        issues.map((issue) => issue.code),
        ['OUTPUT_FALLBACK_USED'],
      );
    }
  });

  it('stops walking an unmapped source tree when a class check is cancelled', async () => {
    const vscode = installVscodeMock();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'spotbugs-source-cancel-'));
    const src = path.join(root, 'custom');
    const token = { isCancellationRequested: false };
    let checks = 0;
    try {
      await fs.promises.mkdir(src);
      await fs.promises.writeFile(path.join(src, 'A.java'), '');
      await fs.promises.writeFile(path.join(src, 'B.java'), '');
      const resolver = createResolver(vscode, {
        outputPath: path.join(root, 'bin'),
        sourcepaths: [src],
        projectRootPaths: [root],
        isDirectoryTarget: true,
        containsJavaSources: async (_, scanToken) => {
          assert.strictEqual(scanToken, token);
          return true;
        },
        hasLooseClassTargets: async (_, scanToken) => {
          assert.strictEqual(scanToken, token);
          checks++;
          token.isCancellationRequested = true;
          return false;
        },
      });

      await assert.rejects(
        resolver.resolveFileAnalysisTargetDetailed(
          vscode.Uri.file(src) as unknown as Uri,
          token as CancellationToken,
        ),
        /cancelled/i,
      );
      assert.strictEqual(checks, 1);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('requires matching classes for an exact source root without an output mapping', async () => {
    const vscode = installVscodeMock();
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'spotbugs-source-root-'));
    try {
      const projectRoot = path.join(tempRoot, 'project');
      const sourceRoot = path.join(projectRoot, 'src', 'main', 'java');
      const outputRoot = path.join(projectRoot, 'target', 'classes');
      await fs.promises.mkdir(path.join(sourceRoot, 'demo'), { recursive: true });
      await fs.promises.mkdir(path.join(outputRoot, 'other'), { recursive: true });
      await fs.promises.writeFile(path.join(sourceRoot, 'demo', 'Missing.java'), '');
      await fs.promises.writeFile(path.join(outputRoot, 'other', 'Other.class'), '');

      const resolver = createResolver(vscode, {
        outputPath: outputRoot,
        sourcepaths: [sourceRoot],
        projectRootPaths: [projectRoot],
        metadataProjectRoot: vscode.Uri.file(projectRoot).toString(),
        isDirectoryTarget: true,
        hasClassTargets: async (candidate) => fs.existsSync(candidate),
        containsJavaSources: async () => true,
      });

      for (const selectedPath of [sourceRoot, `${sourceRoot}${path.sep}.`]) {
        const result = await resolver.resolveFileAnalysisTargetDetailed(
          vscode.Uri.file(selectedPath) as any,
        );

        assert.strictEqual(result.resolution.status, 'no-class-targets', selectedPath);
      }

      await fs.promises.mkdir(path.join(outputRoot, 'demo'));
      await fs.promises.writeFile(path.join(outputRoot, 'demo', 'Missing.class'), '');
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(sourceRoot) as unknown as Uri,
      );
      assert.strictEqual(resolution.status, 'ok');
      assert.strictEqual(resolution.target.isJavaSourceDirectory, true);
      assert.deepStrictEqual(resolution.target.unit.inputs[0].resolutionRoots, [outputRoot]);
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('keeps generated java sourcepath fallback scoped to the project root', async () => {
    const vscode = installVscodeMock();
    const outputRoot = '/workspace/project/target/classes';

    for (const testCase of [
      {
        sourcepath: '/workspace/project/generated/java',
        targetPath: '/workspace/project/generated/java/demo/Repro.java',
      },
      {
        sourcepath: '/workspace/project/target/generated-sources/annotations',
        targetPath: '/workspace/project/target/generated-sources/annotations/demo/Repro.java',
      },
    ]) {
      const resolver = createResolver(vscode, {
        targetResolutionRoots: [outputRoot],
        sourcepaths: [testCase.sourcepath],
        findOutputFolderFromProject: async () => {
          throw new Error('project fallback should not be used');
        },
        hasClassTargets: async (targetPath: string) =>
          targetPath === `${outputRoot}/demo/Repro.class`,
      });

      const result = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(testCase.targetPath) as any,
      );

      assert.strictEqual(result.resolution.status, 'ok', testCase.sourcepath);
      const unit = result.resolution.target.unit;
      assert.deepStrictEqual(unit.inputs[0].resolutionRoots, [outputRoot], testCase.sourcepath);
      assert.deepStrictEqual(unit.sourceLookup.project, { fallback: 'unavailable' });
      const lookupRoots = unit.sourceLookup.roots;
      assert.deepStrictEqual(lookupRoots, [testCase.sourcepath]);
      assert.ok(Array.isArray(lookupRoots));
      lookupRoots.push('/workspace/source-attachments');
      assert.deepStrictEqual(unit.targetSourceRoots, [testCase.sourcepath]);
    }
  });

  it('applies Java source-set ranking to project output folder fallback', async () => {
    const vscode = installVscodeMock();
    const token = { isCancellationRequested: false } as CancellationToken;
    const mainOutput = '/workspace/project/target/classes';
    const testOutput = '/workspace/project/target/test-classes';
    const resolver = createResolver(vscode, {
      targetResolutionRoots: [],
      findOutputFolderFromProject: async (_projectRoot, hasTargets, options) => {
        assert.strictEqual(options?.token, token);
        for (const candidate of rankRoots([mainOutput, testOutput], options)) {
          if (!hasTargets || (await hasTargets(candidate))) {
            return candidate;
          }
        }
        return undefined;
      },
      hasClassTargets: async (targetPath: string) =>
        targetPath === `${mainOutput}/demo/Foo.class` ||
        targetPath === `${testOutput}/demo/Foo.class`,
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project/src/test/java/demo/Foo.java') as any,
      token,
    );

    assert.deepStrictEqual(
      result.resolution.status === 'ok'
        ? result.resolution.target.unit.inputs[0].resolutionRoots
        : undefined,
      [testOutput],
    );
  });
  it('queries the deepest owning project and delegates folder scope inference', async () => {
    const vscode = installVscodeMock();
    const requested: string[] = [];
    const requestedScopes: Array<string | undefined> = [];
    const analysisResources: string[] = [];
    const resolver = createResolver(vscode, {
      outputPath: '/workspace/project-a/module/target/test-classes',
      hasClassTargets: async () => true,
      isDirectoryTarget: true,
      projectRootPaths: ['/workspace/project-a', '/workspace/project-a/module'],
      metadataProjectRoot: 'file:///workspace/project-a/module',
      onClasspathProject: (project, options) => {
        requested.push(typeof project === 'string' ? project : (project?.toString() ?? ''));
        requestedScopes.push(options?.scope);
        analysisResources.push(options?.analysisResource?.toString() ?? '');
      },
    });

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/project-a/module/src/test/java') as any,
    );

    assert.strictEqual(result.resolution.status, 'ok');
    assert.deepStrictEqual(requested, ['file:///workspace/project-a/module']);
    assert.deepStrictEqual(requestedScopes, [undefined]);
    assert.deepStrictEqual(analysisResources, ['file:///workspace/project-a/module/src/test/java']);
  });

  it('selects source lookup policies for archives, bytecode and Java sources', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    const requested: string[] = [];
    const extraLookups: string[] = [];
    const sourceRoot = '/workspace/project/src/main/java';
    const options = {
      outputPath: '/workspace/project/target/classes',
      hasClassTargets: async () => true,
      projectRootPaths: ['/workspace', '/workspace/project'],
      metadataProjectRoot: 'file:///workspace/project',
    };
    const lookup = async (
      file: string,
      isDirectoryTarget = false,
      command: 'artifact' | 'source' = 'artifact',
    ) => {
      const deps = createResolverDeps(vscode, {
        ...options,
        isDirectoryTarget,
        sourcepaths: [sourceRoot],
        sourceOutputs: { [sourceRoot]: options.outputPath },
        containsJavaSources: async (folder) => folder === sourceRoot,
        onClasspathProject: (project) => requested.push(project?.toString() ?? ''),
      });
      const resolver = createTargetResolver({
        ...deps,
        getJavaProjectRoots: async () => {
          extraLookups.push('projects');
          return deps.getJavaProjectRoots();
        },
        requestJavaProjectSettings: async () => {
          extraLookups.push('link');
          return undefined;
        },
      });
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(file) as unknown as Uri,
        undefined,
        command === 'artifact' ? 'artifact' : undefined,
      );
      assert.strictEqual(resolution.status, 'ok');
      assert.strictEqual(
        resolution.target.isJavaSourceDirectory,
        file === sourceRoot ? true : undefined,
      );
      return resolution.target.unit.sourceLookup.project;
    };

    const project = vscode.Uri.file('/workspace/project');
    const expected = { uri: project, scope: 'all' };
    assert.deepStrictEqual(await lookup('/workspace/project/target/app.jar'), expected);
    assert.deepStrictEqual(await lookup('/workspace/project/target/classes/copy.ZIP'), expected);
    assert.deepStrictEqual(requested, [project.toString(), project.toString()]);
    const standalone = { projectRoots: options.projectRootPaths, workspaceFolders: [] };
    assert.deepStrictEqual(await lookup('/other/app.jar'), standalone);
    requested.length = 0;
    extraLookups.length = 0;
    const classFile = '/workspace/project/target/Foo.class';
    assert.deepStrictEqual(await lookup(classFile), { fallback: expected });
    assert.deepStrictEqual(requested, [vscode.Uri.file(classFile).toString()]);
    assert.deepStrictEqual(extraLookups, []);
    assert.deepStrictEqual(await lookup('/workspace/project/target/folder.jar', true), {
      fallback: expected,
    });
    assert.deepStrictEqual(await lookup('/other/File.class'), standalone);
    assert.deepStrictEqual(await lookup('/other/classes', true), standalone);

    assert.deepStrictEqual(await lookup(options.outputPath, true, 'source'), {
      fallback: expected,
    });
    assert.deepStrictEqual(await lookup(sourceRoot, true, 'source'), { fallback: 'unavailable' });
    assert.deepStrictEqual(await lookup(`${sourceRoot}/Foo.java`, false, 'source'), {
      fallback: 'unavailable',
    });
  });

  it('requires a verified link before using a plain Java folder for bytecode lookup', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    const project = vscode.Uri.file('/workspace/b');
    const internal = 'file:///jdt/b';
    const deps = createResolverDeps(vscode, {
      metadataProjectRoot: internal,
      projectRootPaths: ['/workspace', project.fsPath],
    });
    const file = vscode.Uri.file('/workspace/b/bin/Test.class') as unknown as Uri;
    const folder = vscode.Uri.file('/workspace/b/bin') as unknown as Uri;

    const lookup = async (target: Uri, link?: string | Error, failure?: ClasspathFailure) => {
      const resolver = createTargetResolver({
        ...deps,
        isDirectory: async (targetPath) => targetPath === folder.fsPath,
        getClasspathsOutcome: async () =>
          failure ? unavailableClasspath(failure) : deps.getClasspathsOutcome(),
        requestJavaProjectSettings: async (uri, _token, includeLink) => {
          if (uri !== project.toString() || !includeLink) return undefined;
          if (link instanceof Error) throw link;
          return { settings: {}, declaredSourceOutputs: {}, linkedProjectUri: link };
        },
      });
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(
        target,
        undefined,
        'artifact',
      );
      assert.strictEqual(resolution.status, 'ok');
      return resolution.target.unit.sourceLookup.project;
    };
    const managed = { fallback: { uri: project, scope: 'all' } };
    const linked = { fallback: { uri: project, scope: 'runtime' } };
    const unavailable = { fallback: 'unavailable' };
    assert.deepStrictEqual(await lookup(file, internal), linked);
    assert.deepStrictEqual(await lookup(file, 'file:///jdt/a'), unavailable);
    assert.deepStrictEqual(
      await lookup(folder, internal, 'JAVA_PROJECT_METADATA_MISMATCH'),
      linked,
    );
    assert.deepStrictEqual(
      await lookup(folder, undefined, 'JAVA_PROJECT_METADATA_MISMATCH'),
      unavailable,
    );
    for (const target of [file, folder]) {
      assert.deepStrictEqual(await lookup(target, internal, 'JAVA_LS_REQUEST_FAILED'), linked);
      assert.deepStrictEqual(await lookup(target, undefined, 'JAVA_LS_REQUEST_FAILED'), managed);
    }

    const linkError = new Error('Project settings unavailable');
    assert.deepStrictEqual(
      await lookup(folder, linkError, 'JAVA_PROJECT_METADATA_MISMATCH'),
      unavailable,
    );
    assert.deepStrictEqual(await lookup(folder, linkError, 'JAVA_LS_REQUEST_FAILED'), managed);
  });

  it('forwards standalone archive lookup roots only after successful project discovery', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    const { addFullPaths } = await import('../workspace/pathResolver');
    const resolver = createTargetResolver({
      isDirectory: async () => false,
      hasClassTargets: async () => true,
    });
    const archive = vscode.Uri.file('/b/target/app.jar') as unknown as Uri;
    const calls: unknown[] = [];
    vscode.commands.executeCommand = async (_, command) => {
      calls.push(command);
      if (calls.length === 1) throw new Error('Java LS unavailable');
      return [];
    };
    const failed = await resolver.resolveFileAnalysisTargetDetailed(archive, undefined, 'artifact');
    assert.strictEqual(failed.resolution.status, 'ok');
    const source = {
      patternId: 'NP',
      message: 'Null pointer',
      location: { realSourcePath: 'demo/Broken.java' },
    };
    const {
      findings: [finding],
    } = await addFullPaths([source], failed.resolution.target.unit.sourceLookup);
    assert.strictEqual(finding.location.sourceResolution, 'unresolved');
    assert.deepStrictEqual(calls, ['java.project.getAll']);

    const empty = await resolver.resolveFileAnalysisTargetDetailed(archive, undefined, 'artifact');
    assert.strictEqual(empty.resolution.status, 'ok');
    assert.deepStrictEqual(empty.resolution.target.unit.sourceLookup.project, {
      projectRoots: [],
      workspaceFolders: [],
    });

    const project = vscode.Uri.file('/a');
    const extra = vscode.Uri.file('/c');
    vscode.workspace.workspaceFolders = [
      { name: 'a', uri: project },
      { name: 'c', uri: extra },
    ];
    const token = { isCancellationRequested: false } as CancellationToken;
    const requests: unknown[][] = [];
    vscode.commands.executeCommand = async (_, command, ...args) => {
      if (command === 'java.project.getAll') return [project.toString()];
      requests.push([command, ...args]);
      return JSON.stringify({
        results: [{ [source.location.realSourcePath]: '/c/demo/Broken.java' }],
      });
    };
    const standalone = await resolver.resolveFileAnalysisTargetDetailed(archive, token, 'artifact');
    assert.strictEqual(standalone.resolution.status, 'ok');
    const {
      findings: [recovered],
    } = await addFullPaths([source], standalone.resolution.target.unit.sourceLookup, token);
    assert.strictEqual(recovered.location.fullPath, '/c/demo/Broken.java');
    assert.deepStrictEqual(requests, [
      [
        'java.spotbugs.resolveProjectSources',
        [project.toString()],
        JSON.stringify(['demo/Broken.java']),
        'all',
        [extra.toString()],
        token,
      ],
    ]);
  });

  const bytecodeCandidates = ['src/main/java', 'src/test/java', 'src/java', 'src', 'java', ''];

  it('scopes bytecode lookups without changing analysis inputs or diagnostics', async () => {
    const vscode = installVscodeMock();
    const workspace = '/workspace/src/test/loose';
    const output = `${workspace}/bin`;
    const resolver = createResolver(vscode, {
      isDirectoryTarget: true,
      workspacePath: workspace,
      projectRootPaths: ['/other'],
      findOutputFolderFromProject: async () => output,
    });
    for (const selected of ['bin/demo/classes', 'target/classes', 'custom-output', 'module/bin']) {
      const uri = vscode.Uri.file(`${workspace}/${selected}`) as unknown as Uri;
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(uri);
      assert.strictEqual(resolution.status, 'ok');
      const { unit, diagnosticScope } = resolution.target;
      assert.deepStrictEqual(unit.inputs[0].resolutionRoots, [output]);
      assert.strictEqual(unit.targetSourceRoots, undefined);
      assert.strictEqual(unit.sourceLookup.roots, undefined);
      assert.strictEqual(unit.options?.includeAnalyzedSourcePaths, true, selected);
      const kind = selected === 'bin/demo/classes' ? 'returned-files' : 'folder';
      assert.deepStrictEqual(diagnosticScope, { kind, uri });
      const policy = unit.sourceLookup.project;
      assert.ok(policy && typeof policy === 'object' && 'fallback' in policy);
      assert.ok(typeof policy.fallback === 'object' && 'selected' in policy.fallback);
      assert.strictEqual(policy.fallback.selected, uri);
      assert.strictEqual(policy.fallback.workspaceFolder.fsPath, workspace);
    }
  });

  it('keeps a stable source boundary across packages, extra build files and finding batches', async () => {
    const vscode = installVscodeMock();
    const { createPathResolver } = await import('../workspace/pathResolver');
    const { createAnalysisExecutor } = await import('../services/analysisExecution');
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'spotbugs-bytecode-'));
    const resolver = createResolver(vscode, { workspacePath: workspace, isDirectoryTarget: true });
    const searches: (string | string[])[] = [];
    const paths = createPathResolver({
      // Some selections in this layout test have no files on disk.
      realpath: async (file) => file,
      getProjectRootPaths: async () => [],
      getClasspathsOutcome: async () => unavailableClasspath('JAVA_LS_REQUEST_FAILED'),
      requestProjectSourcePaths: async (target) => {
        searches.push(typeof target === 'string' ? target : [...target.fallbackRootUris]);
        return new Map();
      },
    });
    const broken = 'demo/Broken.java';
    const check = async (
      selection: string,
      expectedFolder: string | undefined,
      {
        depth,
        looseClassOutputDepth,
        sources = [broken],
        unknown = [],
        findings = [broken],
      }: {
        depth?: number;
        looseClassOutputDepth?: number;
        sources?: string[] | null;
        unknown?: string[];
        findings?: string[];
      } = {},
    ) => {
      const uri = vscode.Uri.file(path.join(workspace, selection)) as unknown as Uri;
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(uri);
      assert.strictEqual(resolution.status, 'ok');
      searches.length = 0;
      const executor = createAnalysisExecutor({
        runSpotBugsAnalysis: async ({ payload }) => {
          assert.strictEqual(payload.includeAnalyzedSourcePaths, true);
          return JSON.stringify({
            results: findings.map((realSourcePath) => ({ type: 'NP', realSourcePath })),
            reportSummary: sources && {
              analyzedSourcePaths: sources,
              unknownSourcePackages: unknown,
              analyzedOutputDepth: depth,
              looseClassOutputDepth,
            },
          });
        },
        addFullPaths: paths.addFullPaths,
      });
      const outcome = await executor.run({ effort: 'default' }, resolution.target.unit);
      assert.strictEqual(outcome.reportSummary, undefined);
      if (expectedFolder === undefined) {
        assert.deepStrictEqual(searches, [], selection);
        assert.strictEqual(outcome.findings.length, findings.length);
        for (const finding of outcome.findings) {
          assert.strictEqual(finding.location.sourceResolution, 'unresolved', selection);
        }
        return;
      }
      const roots = bytecodeCandidates.map((marker) =>
        vscode.Uri.file(path.join(workspace, expectedFolder, marker)).toString(),
      );
      assert.deepStrictEqual(searches, [roots], selection);
    };
    const add = (file: string) => {
      const target = path.join(workspace, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '');
    };
    const linkDirectory = (target: string, alias: string) => {
      const link = path.join(workspace, alias);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(workspace, target), link, 'junction');
    };
    try {
      add(broken);
      add('app/src/' + broken);
      add('app/bin/demo/Broken.class');
      await check('app', undefined);
      await check('app/bin', 'app', { depth: 0 });
      await check('app/bin/demo', 'app', { depth: 1 });
      fs.unlinkSync(path.join(workspace, 'app/src', broken));
      await check('app', undefined);

      // A package from another output cannot explain the deleted source's directory.
      add('app/other/src/demo/internal/Other.class');
      const mixed = { sources: [broken, 'src/demo/internal/Other.java'] };
      await check('app', undefined, mixed);
      add('app/src/demo/internal');
      add('app/src/demo/internalExtra/.keep');
      await check('app', undefined, mixed);

      // A mixed output may have no verified depth even when src is a compiled package.
      add('bin/demo/Broken.class');
      fs.mkdirSync(path.join(workspace, 'bin/src'));
      await check('bin', '');
      add('bin/src/demo/Extra.class');
      await check('bin', '', { sources: [broken, 'src/demo/Extra.java'] });
      add('bin/src/demo/Broken.java');
      await check('bin', undefined);
      // A loose class depth must not bypass the selected module's own source boundary.
      await check('bin', undefined, { looseClassOutputDepth: 0 });

      add('module-link/real/' + broken);
      add('module-link/custom-output/demo/Broken.class');
      linkDirectory('module-link/real/demo', 'module-link/src/demo');
      await check('module-link/custom-output', 'module-link');
      await check('module-link/custom-output/demo', 'module-link');
      await check('module-link/custom-output/demo', 'module-link', { depth: 1 });

      for (const name of ['classes', 'bin', 'out']) {
        const module = `container/${name}/client`;
        add(`${module}/pom.xml`);
        add(`${module}/target/classes/demo/Broken.class`);
        await check(`${module}/target/classes`, module, { depth: 0 });
        await check(`${module}/target/classes/demo`, module, { depth: 1 });
      }

      add('custom-output/demo/Broken.class');
      await check('custom-output/demo', '');
      add('custom-output/src/Clean.class');
      add('custom-output/src/main/Clean.class');
      const collision = 'company/classes/Broken.java';
      add('custom-output/company/classes/Broken.class');
      await check('custom-output/company/classes', '', {
        sources: [collision],
        findings: [collision],
        depth: 2,
      });
      await check('custom-output/demo', '', { depth: 1 });
      const nested = 'com/example/Nested.java';
      const nestedSource = { sources: [nested], findings: [nested] };
      add('custom-output/com/example/Nested.class');
      add('custom-output/src/example/Clean.class');
      await check('custom-output/com', '', { ...nestedSource, depth: 1 });
      add('custom-output/src/com/other/Clean.class');
      await check('custom-output/com/example', '', { ...nestedSource, depth: 2 });
      add('custom-output/src/com/example/internal/extra/Other.class');
      await check('custom-output', '', {
        sources: [broken, nested, 'src/com/example/internal/extra/Other.java'],
      });
      add('custom-output/src/com/example/Clean.class');
      await check('custom-output/com', '', { ...nestedSource, depth: 1 });
      await check('custom-output/com', '', nestedSource);
      add('dist/classes/classes/Extra.class');
      add('dist/classes/demo/Broken.class');
      add('dist/classes/com/example/Nested.class');
      add('dist/com/example/resource.txt');
      const analyzed = [broken, 'classes/Extra.java', nested];
      await check('dist/classes', '', { sources: analyzed, depth: 0 });
      add('dist/com/example/Other.java');
      add('dist/BuildInfo.java');
      await check('dist/classes', '', {
        sources: analyzed,
        findings: ['classes/Extra.java', broken],
      });
      await check('dist/classes', 'dist', { sources: null });
      await check('dist/classes/demo', '');
      add('dist/classes/BuildInfo.class');
      await check('dist/classes', 'dist', { sources: [...analyzed, 'BuildInfo.java'] });
      add('child/dist/classes/demo/Broken.class');
      add('child/custom-output/demo/Broken.class');
      add('child/' + broken);
      await check('child/dist', 'child');
      await check('child/dist/classes', 'child');
      await check('child/dist/classes/demo', 'child');
      await check('child/custom-output/demo', 'child');
      add('child/com/example/Definitions.java');
      await check('child/bin', 'child', {
        sources: ['com/example/Definitions.java', 'demo/Missing.java'],
        findings: ['demo/Missing.java'],
      });
      add('partial/other/extra/Definitions.java');
      await check('partial/classes', '', { sources: [broken, 'other/extra/Other.java'] });
      await check('partial/classes', '', { unknown: ['other'] });
      await check('partial/classes', 'partial', { unknown: ['other.extra'] });
      add('partial/Default.java');
      await check('partial/classes', 'partial', { unknown: [''] });
      add('linked/sources/' + broken);
      linkDirectory('linked/sources', 'linked/src');
      await check('linked/bin', 'linked');
      await check('linked/custom-output', 'linked');
      add('deleted/src/demo/.keep');
      add('deleted/custom-output/demo/Broken.class');
      await check('deleted/custom-output', 'deleted');
      add('sibling/custom-output/demo/Broken.class');
      add('sibling/custom-output/other/Secondary.class');
      add('sibling/src/other/resource.txt');
      await check('sibling/custom-output/demo', '', { depth: 1 });
      add('sibling/src/other/Definitions.java');
      await check('sibling/custom-output/demo', 'sibling', { depth: 1 });
      await check('sibling/custom-output/demo', 'sibling');
      add('dupe/com/example/Nested.class');
      add('dupe/com/util/Another.class');
      add('dupe/src/util/Other.java');
      await check('dupe/com/example', '', { ...nestedSource, depth: 2 });
      add('boundary/src/demo/sub/config.json');
      add('boundary/demo/demo/Broken.class');
      await check('boundary/demo', 'boundary', { depth: 0 });
      await check('boundary/demo', '', { depth: 1 });
      await check('boundary/demo', 'boundary');
      linkDirectory('missing', 'stale/src/com/example');
      add('stale/custom-output/com/example/Nested.class');
      await check('stale/custom-output/com/example', 'stale', { ...nestedSource, depth: 2 });
      add('module/dist/classes/demo/Broken.class');
      add('module/src/Other.java');
      await check('module/dist/classes', 'module');
      await check('missing/classes', 'missing');
      add('custom-output/pom.xml');
      await check('custom-output', '', { depth: 0 });
      await check('custom-output/demo', 'custom-output', { depth: 1 });
      await check('child/bin', 'child', { depth: 0 });
      await check('child/bin/demo', 'child', { depth: 1 });
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('checks a linked output through its workspace root but excludes the shared parent', async () => {
    const vscode = installVscodeMock();
    const { createPathResolver } = await import('../workspace/pathResolver');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'spotbugs-output-link-'));
    try {
      const root = fs.realpathSync(temp);
      const workspace = path.join(root, 'workspace');
      const shared = path.join(root, 'real', 'shared');
      const client = path.join(shared, 'client');
      const storage = path.join(shared, 'storage');
      const output = path.join(storage, 'dist/classes');
      const sharedOutput = path.join(shared, 'target/classes');
      const external = path.join(root, 'producer');
      const externalOutput = path.join(external, 'target/classes');
      const relative = 'demo/Broken.java';
      for (const folder of [client, shared]) {
        fs.mkdirSync(path.join(folder, 'src/demo'), { recursive: true });
        fs.writeFileSync(path.join(folder, 'src', relative), '');
      }
      fs.mkdirSync(output, { recursive: true });
      fs.mkdirSync(sharedOutput, { recursive: true });
      fs.mkdirSync(path.join(externalOutput, 'demo'), { recursive: true });
      fs.symlinkSync(path.dirname(shared), workspace, 'junction');
      fs.symlinkSync(output, path.join(client, 'bin'), 'junction');
      fs.symlinkSync(output, path.join(client, 'custom'), 'junction');
      fs.symlinkSync(sharedOutput, path.join(client, 'out'), 'junction');
      fs.symlinkSync(externalOutput, path.join(client, 'external'), 'junction');

      const resolver = createResolver(vscode, {
        workspacePath: workspace,
        isDirectoryTarget: true,
      });
      // A top-level link can point to an output nested inside another workspace.
      const bin = path.join(workspace, 'bin');
      fs.symlinkSync(output, bin, 'junction');
      const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(
        vscode.Uri.file(bin) as unknown as Uri,
      );
      assert.strictEqual(resolution.status, 'ok');
      assert.strictEqual(resolution.target.unit.options?.includeAnalyzedSourcePaths, true);
      const logical = path.join(workspace, 'shared/client');
      const source = path.join(logical, 'src', relative);
      const token = { isCancellationRequested: false } as CancellationToken;
      const paths = createPathResolver({
        getProjectRootPaths: async () => [],
        getClasspathsOutcome: async () => unavailableClasspath('JAVA_LS_REQUEST_FAILED'),
      });
      const check = async (
        name: string,
        depth: Pick<AnalyzedSources, 'outputDepth' | 'looseClassOutputDepth'>,
        expectedPeers: string[],
        match: string | undefined,
        expectedFile = match,
      ) => {
        const searches: unknown[][] = [];
        vscode.commands.executeCommand = async (_, command, ...args) => {
          searches.push([command, ...args]);
          return JSON.stringify({ results: [{ [relative]: match }] });
        };
        const uri = vscode.Uri.file(path.join(logical, name)) as unknown as Uri;
        const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(uri);
        assert.strictEqual(resolution.status, 'ok');
        const {
          findings: [finding],
        } = await paths.addFullPaths(
          [{ patternId: 'NP', message: 'Null pointer', location: { realSourcePath: relative } }],
          {
            ...resolution.target.unit.sourceLookup,
            analyzedSources: {
              paths: new Set([relative]),
              unknownPackages: new Set(),
              ...depth,
            },
          },
          token,
        );
        assert.strictEqual(finding.location.fullPath, expectedFile);
        const roots = [
          ...bytecodeCandidates.map((marker) => path.join(logical, marker)),
          ...expectedPeers,
        ].map((root) => vscode.Uri.file(root).toString());
        const args: unknown[] = [
          'java.spotbugs.resolveProjectSources',
          [],
          JSON.stringify([relative]),
          'all',
          roots,
        ];
        if (expectedPeers.length) {
          args.push(
            ['src/main/java', 'src/test/java', 'src', ''].map((marker) =>
              vscode.Uri.file(path.join(logical, marker)).toString(),
            ),
          );
        }
        assert.deepStrictEqual(searches, [[...args, token]]);
      };
      await check('bin', { outputDepth: 0 }, [], source);
      await check('out', { outputDepth: 0 }, [], source);
      // External roots are relative to the volume, including Windows case normalization.
      const volume = path.parse(external).root;
      const externalRoots = ['src/main/java', 'src'].map((marker) =>
        path.join(volume, relativePath(volume, external), marker),
      );
      await check('external', {}, [], source);
      await check('external', { outputDepth: 0 }, externalRoots, source);
      await check('external', { outputDepth: 0 }, externalRoots, undefined);
      await check('external/demo', { outputDepth: 1 }, externalRoots, undefined);
      await check('external', { looseClassOutputDepth: 0 }, externalRoots, source);
      await check('external/demo', { looseClassOutputDepth: 1 }, externalRoots, undefined);

      const storageRoots = bytecodeCandidates.map((marker) => path.join(storage, marker));
      fs.mkdirSync(path.join(storage, 'src/demo'), { recursive: true });
      const storedSource = path.join(storage, 'src', relative);

      // The physical output must not hide the producer's conflicting source root.
      fs.mkdirSync(path.join(output, 'src'));
      fs.writeFileSync(storedSource, '');
      await check('custom', {}, storageRoots, undefined);
      fs.unlinkSync(storedSource);
      fs.linkSync(source, storedSource);
      await check('bin', { outputDepth: 0 }, storageRoots, source);

      // Windows can allow junctions while denying file symlink creation.
      const checkFileSymlink = async () => {
        const linkedSource = path.join(logical, 'src/main/java', relative);
        fs.mkdirSync(path.dirname(linkedSource), { recursive: true });
        try {
          fs.symlinkSync(storedSource, linkedSource, 'file');
        } catch (error) {
          if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
            return;
          }
          throw error;
        }
        await check('bin', { outputDepth: 0 }, storageRoots, linkedSource, source);
        fs.unlinkSync(linkedSource);
      };
      await checkFileSymlink();

      // The nested workspace is more specific than the already matching physical parent.
      const alias = path.join(root, 'alias');
      fs.symlinkSync(storage, alias, 'junction');
      vscode.workspace.workspaceFolders = [
        { name: 'workspace', uri: vscode.Uri.file(workspace) },
        { name: 'nested', uri: vscode.Uri.file(alias) },
      ];
      await check('bin', { outputDepth: 0 }, storageRoots, source);
      // Without a source marker, only the nested workspace stops ascent before shared.
      fs.rmSync(path.join(storage, 'src'), { recursive: true });
      await check('bin', { outputDepth: 0 }, storageRoots, source);
      // Java omits the path when the candidates conflict.
      await check('bin', { outputDepth: 0 }, storageRoots, undefined);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('recovers a module registered after planning with a source-specific Eclipse output', async () => {
    const vscode = installVscodeMock();
    const { createPathResolver } = await import('../workspace/pathResolver');
    const project = '/workspace/project';
    const generated = `${project}/generated/java`;
    const output = `${project}/custom/generated`;
    const settings = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../src/test/fixtures/jdt-project-settings.json'),
        'utf8',
      ),
    );
    const resolver = createResolver(vscode, {
      workspacePath: '/workspace',
      isDirectoryTarget: true,
    });
    const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file(output) as unknown as Uri,
    );
    assert.strictEqual(resolution.status, 'ok');

    const projectRoot = vscode.Uri.file(project).toString();
    const relative = 'demo/Broken.java';
    const expected = `${generated}/${relative}`;
    const requests: unknown[] = [];
    vscode.commands.executeCommand = async (_, command, ...args) => {
      if (command === 'java.project.getAll') return [projectRoot];
      if (command === 'java.project.getClasspaths')
        return { projectRoot, classpaths: [output], modulepaths: [] };
      if (command === 'java.spotbugs.project.settings') {
        return JSON.stringify({
          results: [{ settings, declaredSourceOutputs: { [generated]: output } }],
        });
      }
      requests.push([command, ...args]);
      return JSON.stringify({ results: [{ [relative]: expected }] });
    };
    const paths = createPathResolver({ realpath: async (file) => file });
    const {
      findings: [finding],
    } = await paths.addFullPaths(
      [{ patternId: 'NP', message: 'Null pointer', location: { realSourcePath: relative } }],
      resolution.target.unit.sourceLookup,
    );
    assert.strictEqual(finding.location.fullPath, expected);
    assert.deepStrictEqual(requests, [
      ['java.spotbugs.resolveProjectSources', projectRoot, JSON.stringify([relative]), 'all'],
    ]);
  });

  it('keeps standalone bytecode fallback only when project discovery succeeds', async () => {
    const vscode = installVscodeMock();
    const { createTargetResolver } = await import('../workspace/analysisTargetResolver');
    let roots: string[] | undefined;
    const resolver = createTargetResolver({
      ...createResolverDeps(vscode, {}),
      isDirectory: async (file) => file.endsWith('classes'),
      getClasspathsOutcome: async () => ({ status: 'unavailable', issues: [] }),
      getJavaProjectRoots: async () => roots,
    });
    const failed = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace/app/classes') as unknown as Uri,
    );
    assert.strictEqual(failed.resolution.status, 'ok');
    assert.deepStrictEqual(failed.resolution.target.unit.sourceLookup.project, {
      fallback: 'unavailable',
    });
    assert.strictEqual(
      failed.resolution.target.unit.options?.includeAnalyzedSourcePaths,
      undefined,
    );
    for (const name of ['/outside/Test.class', '/outside/classes']) {
      const uri = vscode.Uri.file(name) as unknown as Uri;
      for (const projects of [undefined, []]) {
        roots = projects;
        const { resolution } = await resolver.resolveFileAnalysisTargetDetailed(
          uri,
          undefined,
          'artifact',
        );
        assert.strictEqual(resolution.status, 'ok');
        assert.strictEqual(resolution.target.unit.options?.includeAnalyzedSourcePaths, undefined);
        assert.deepStrictEqual(
          resolution.target.unit.sourceLookup.project,
          projects === undefined
            ? { fallback: 'unavailable' }
            : { projectRoots: [], workspaceFolders: [] },
        );
        if (name.endsWith('classes')) {
          const source = await resolver.resolveFileAnalysisTargetDetailed(uri);
          assert.strictEqual(source.resolution.status, 'ok');
          assert.deepStrictEqual(source.resolution.target.unit.sourceLookup.project, {
            fallback: 'unavailable',
          });
        }
      }
    }
  });

  it('rejects a folder spanning multiple projects before metadata lookup', async () => {
    const vscode = installVscodeMock();
    const resolverModule =
      require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
    const deps = createResolverDeps(vscode, {
      isDirectoryTarget: true,
      projectRootPaths: ['/workspace/project-a', '/workspace/project-b'],
    });
    let lookupCount = 0;
    deps.getClasspathsOutcome = async () => {
      lookupCount += 1;
      throw new Error('metadata lookup must not run');
    };
    const resolver = resolverModule.createTargetResolver(deps);

    const result = await resolver.resolveFileAnalysisTargetDetailed(
      vscode.Uri.file('/workspace') as any,
    );

    assert.strictEqual(result.resolution.status, 'no-class-targets');
    assert.strictEqual(lookupCount, 0);
    assert.strictEqual(
      result.resolution.status === 'no-class-targets' ? result.resolution.errorCode : undefined,
      'PROJECT_AGGREGATE_FOLDER_UNSUPPORTED',
    );
  });
});

type ClasspathFailure = 'JAVA_PROJECT_METADATA_MISMATCH' | 'JAVA_LS_REQUEST_FAILED';

function unavailableClasspath(code: ClasspathFailure): ClasspathLookupOutcome {
  return {
    status: 'unavailable',
    issues: [{ code, level: 'warn', source: 'java-ls', phase: 'get-classpaths', message: code }],
  };
}

function createResolver(
  vscode: ReturnType<typeof installVscodeMock>,
  options: Parameters<typeof createResolverDeps>[1],
) {
  const resolverModule =
    require('../workspace/analysisTargetResolver') as typeof import('../workspace/analysisTargetResolver');
  return resolverModule.createTargetResolver(createResolverDeps(vscode, options));
}

async function assertResolvedDiagnosticScope(
  vscode: ReturnType<typeof installVscodeMock>,
  resolver: {
    resolveFileAnalysisTargetDetailed(uri: unknown): Promise<any>;
  },
  targetPath: string,
  expectedKind: 'file' | 'folder' | 'returned-files',
): Promise<void> {
  const uri = vscode.Uri.file(targetPath) as any;
  const result = await resolver.resolveFileAnalysisTargetDetailed(uri);

  assert.strictEqual(result.resolution.status, 'ok');
  assert.deepStrictEqual(
    result.resolution.status === 'ok'
      ? {
          kind: result.resolution.target.diagnosticScope?.kind,
          uri: result.resolution.target.diagnosticScope?.uri.fsPath,
        }
      : undefined,
    { kind: expectedKind, uri: uri.fsPath },
  );
}

function createResolverDeps(
  vscode: ReturnType<typeof installVscodeMock>,
  options: {
    outputPath?: string;
    runtimeClasspaths?: string[];
    targetResolutionRoots?: string[];
    findOutputFolderFromProject?: typeof findOutputFolderFromProject;
    hasClassTargets?: OutputTargetPredicate;
    hasLooseClassTargets?: OutputTargetPredicate;
    containsJavaSources?: (targetPath: string, token?: CancellationToken) => Promise<boolean>;
    sourcepaths?: string[];
    sourceOutputs?: Record<string, string>;
    workspacePath?: string;
    isDirectoryTarget?: boolean;
    projectRootPaths?: string[];
    metadataProjectRoot?: string;
    onClasspathProject?: (
      project: string | { toString(): string } | undefined,
      lookupOptions?: {
        scope?: 'runtime' | 'test';
        includeFolderSources?: boolean;
        analysisResource?: { toString(): string };
      },
    ) => void;
  },
) {
  const targetResolutionRoots = Array.from(
    new Set(
      [options.outputPath, ...(options.targetResolutionRoots ?? [])].filter(
        (value): value is string => !!value,
      ),
    ),
  );
  const runtimeClasspaths = options.runtimeClasspaths ?? targetResolutionRoots;
  const hasClassTargets = options.hasClassTargets ?? (async () => true);
  return {
    getClasspathsOutcome: async (
      project?: string | { toString(): string },
      lookupOptions?: { scope?: 'runtime' | 'test'; includeFolderSources?: boolean },
    ) => {
      options.onClasspathProject?.(project, lookupOptions);
      return {
        status: 'resolved' as const,
        classpath: {
          sourceSelection: 'unknown' as const,
          projectRoot: options.metadataProjectRoot ?? 'file:///workspace/project',
          runtimeClasspaths,
          targetResolutionRoots,
          sourcepaths: options.sourcepaths ?? [],
          sourceOutputs: options.sourceOutputs,
        },
        issues: [],
      };
    },
    findOutputFolderFromProject: options.findOutputFolderFromProject ?? (async () => undefined),
    hasClassTargets,
    hasLooseClassTargets: options.hasLooseClassTargets ?? hasClassTargets,
    containsJavaSources: options.containsJavaSources ?? (async () => false),
    getJavaProjectRoots: async () => options.projectRootPaths ?? [],
    isDirectory: async () => options.isDirectoryTarget === true,
    isBytecodeTarget: (targetPath: string) =>
      ['.class', '.jar', '.zip'].includes(path.extname(targetPath).toLowerCase()),
    getWorkspaceFolder: () =>
      ({
        name: 'workspace',
        index: 0,
        uri: vscode.Uri.file(options.workspacePath ?? '/workspace') as any,
      }) as any,
    dirname: path.dirname,
    logger: { log: () => undefined } as any,
  };
}

function rankRoots(
  roots: readonly string[],
  options: OutputFolderSelectionOptions | undefined,
): string[] {
  return roots
    .map((targetPath, index) => ({
      targetPath,
      index,
      rank: options?.rankCandidate?.({ targetPath, index }) ?? 0,
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((candidate) => candidate.targetPath);
}
