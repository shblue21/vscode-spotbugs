import * as assert from 'assert';
import type { CancellationToken, Uri } from 'vscode';
import type { AnalysisSettings } from '../core/config';
import { buildAnalysisRequestPayload } from '../lsp/analysisRequestBuilder';
import type { AnalysisExecutionUnit } from '../model/analysisExecutionUnit';
import type { AnalysisExecutorDeps } from '../services/analysisExecution';
import type { Finding } from '../model/finding';
import { readAnalysisProtocolFixtureJson } from './helpers/analysisProtocolFixtures';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

type AnalysisExecutionModule = typeof import('../services/analysisExecution');

function loadAnalysisExecution(): AnalysisExecutionModule {
  return require('../services/analysisExecution') as AnalysisExecutionModule;
}

function makeTarget(vscode: ReturnType<typeof installVscodeMock>): AnalysisExecutionUnit {
  const preferredResource = vscode.Uri.file('/workspace/sources') as unknown as Uri;
  return {
    inputs: [
      {
        kind: 'source' as const,
        path: '/workspace/build/classes',
        resolutionRoots: ['/workspace/build/classes'],
        sourceOutputs: Object.fromEntries([
          ['/workspace/src/main/java', '/workspace/build/classes'],
        ]),
      },
    ],
    environment: {
      runtimeClasspaths: ['/workspace/build/classes', '/workspace/lib/dependency.jar'],
    },
    targetSourceRoots: ['/workspace/src/main/java'],
    sourceLookup: {
      preferredResource,
      roots: ['/workspace/source-lookup'],
    },
  };
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    patternId: 'NP',
    type: 'NP_ALWAYS_NULL',
    message: 'Null pointer',
    location: {
      realSourcePath: 'com/acme/Foo.java',
    },
    ...overrides,
  };
}

function makeDeps(overrides: Partial<AnalysisExecutorDeps> = {}): AnalysisExecutorDeps {
  return {
    runSpotBugsAnalysis: async () =>
      JSON.stringify({
        results: [],
      }),
    parseAnalysisResponse: () => ({
      ok: true,
      value: {
        bugs: [],
      },
    }),
    mapBugsToFindings: () => [],
    addFullPaths: async (findings) => ({ findings }),
    logger: {
      log: () => undefined,
      error: () => undefined,
    },
    ...overrides,
  };
}

describe('analysisExecution', () => {
  beforeEach(() => {
    installVscodeMock();
    resetVscodeMock();
  });

  it('logs missing classes once per analysis with all targets and ignores malformed metadata', async () => {
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const { parseAnalysisResponse } =
      require('../lsp/spotbugsParser') as typeof import('../lsp/spotbugsParser');
    const logs: string[] = [];
    let missingClasses: unknown = ['pkg.Z', 'pkg.A', 'pkg.Z', '', null];
    const executor = createAnalysisExecutor(
      makeDeps({
        runSpotBugsAnalysis: async () => JSON.stringify({ results: [], missingClasses }),
        parseAnalysisResponse,
        logger: { log: (message) => logs.push(message), error: () => undefined },
      }),
    );
    const target = makeTarget(installVscodeMock());
    target.inputs = [
      { kind: 'artifact', path: '/project/a.jar' },
      { kind: 'artifact', path: '/project/b.jar' },
    ];
    for (const value of [missingClasses, undefined, [], 'malformed']) {
      missingClasses = value;
      assert.strictEqual((await executor.run({ effort: 'default' }, target)).failure, undefined);
    }
    assert.deepStrictEqual(
      logs.filter((line) => line.startsWith('[Warning]')),
      [
        '[Warning] Missing classes required for SpotBugs analysis (/project/a.jar, /project/b.jar):\n  - pkg.A\n  - pkg.Z',
      ],
    );
  });

  for (const code of ['CFG_PLUGINS_INVALID', 'CFG_DETECTORS_INVALID']) {
    it(`preserves ${code} before backend execution`, async () => {
      const { createAnalysisExecutor } = loadAnalysisExecution();
      const unexpected = () => {
        throw new Error('Backend must not run');
      };
      const executor = createAnalysisExecutor(
        makeDeps({
          runSpotBugsAnalysis: unexpected,
        }),
      );
      const error = { code, message: 'Invalid setting' };
      const outcome = await executor.run(
        { effort: 'default', configurationError: error },
        makeTarget(installVscodeMock()),
      );
      assert.deepStrictEqual(outcome.errors, [error]);
      assert.strictEqual(outcome.failure?.code, code);
    });
  }

  it('passes resolved target settings into the backend request and parser', async () => {
    const vscode = installVscodeMock();
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const settings: AnalysisSettings = {
      effort: 'max',
      extraAuxClasspaths: ['/workspace/lib/extra.jar'],
    };
    const target = makeTarget(vscode);
    const backendResponse = JSON.stringify({
      results: [],
    });
    let backendRequest: Parameters<AnalysisExecutorDeps['runSpotBugsAnalysis']>[0] | undefined;
    let parserInput: string | undefined;

    const executor = createAnalysisExecutor(
      makeDeps({
        runSpotBugsAnalysis: async (request) => {
          backendRequest = request;
          return backendResponse;
        },
        parseAnalysisResponse: (raw) => {
          parserInput = raw;
          return {
            ok: true,
            value: {
              bugs: [],
            },
          };
        },
      }),
    );

    await executor.run(settings, target);

    assert.deepStrictEqual(backendRequest, {
      targetPath: target.inputs[0].path,
      payload: {
        inputs: [{ kind: 'source', path: target.inputs[0].path }],
        effort: settings.effort,
        targetResolutionRoots: target.inputs[0].resolutionRoots,
        runtimeClasspaths: target.environment.runtimeClasspaths,
        extraAuxClasspaths: settings.extraAuxClasspaths,
        sourcepaths: target.targetSourceRoots,
        sourceLookupPaths: target.sourceLookup.roots,
        sourceOutputs: target.inputs[0].sourceOutputs,
      },
    });
    assert.strictEqual(parserInput, backendResponse);
  });

  it('reports malformed JSON and unsupported response shapes as parsing failures', async () => {
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const logs: unknown[][] = [];
    let raw = '';
    const executor = createAnalysisExecutor({
      runSpotBugsAnalysis: async () => raw,
      logger: {
        log: () => undefined,
        error: (...args: unknown[]) => {
          logs.push(args);
        },
      },
      mapBugsToFindings: () => {
        throw new Error('Invalid responses must not reach finding mapping');
      },
    });
    for (const response of ['{', '[]', '[{"type":"NP"}]', '{"error":"boom"}']) {
      raw = response;
      const outcome = await executor.run({ effort: 'default' }, makeTarget(installVscodeMock()));
      assert.deepStrictEqual(outcome.findings, []);
      assert.strictEqual(outcome.targetPath, '/workspace/build/classes');
      assert.deepStrictEqual(outcome.failure, {
        kind: 'invalid-json',
        level: 'error',
        message: 'SpotBugs analysis failed: Invalid response payload.',
      });
    }
    assert.strictEqual(logs.length, 4);
    assert.ok(logs[0][1] instanceof SyntaxError);
  });

  it('keeps valid backend error and cancellation envelopes separate from parsing failures', async () => {
    const { createAnalysisExecutor } = loadAnalysisExecution();
    for (const code of ['ANALYSIS_FAILED', 'ANALYSIS_CANCELLED']) {
      const error = { code, message: 'Backend detail' };
      const executor = createAnalysisExecutor({
        runSpotBugsAnalysis: async () => JSON.stringify({ results: [], errors: [error] }),
        logger: { log: () => undefined, error: () => undefined },
      });
      const outcome = await executor.run({ effort: 'default' }, makeTarget(installVscodeMock()));
      assert.deepStrictEqual(outcome.errors, [error]);
      assert.strictEqual(outcome.failure?.kind, 'analysis-error');
      assert.strictEqual(outcome.failure?.code, code);
      assert.strictEqual(
        outcome.failure?.message,
        `SpotBugs analysis failed: [${code}] Backend detail`,
      );
    }
  });

  it('suggests plugin updates only for a missing method with configured plugins', async () => {
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const vscode = installVscodeMock();
    const target = makeTarget(vscode);
    const signature = 'java.util.List example.Detector.methods()';
    const originalTranslate = vscode.l10n.t;
    vscode.l10n.t = (message, ...args) => `translated: ${originalTranslate(message, ...args)}`;
    try {
      for (const [code, pluginCount, suggestUpdate] of [
        ['ANALYSIS_NO_SUCH_METHOD', 1, true],
        ['ANALYSIS_NO_SUCH_METHOD', 2, true],
        ['ANALYSIS_NO_SUCH_METHOD', 0, false],
        ['ANALYSIS_NO_SUCH_METHOD', undefined, false],
        ['ANALYSIS_FAILED', 1, false],
      ] as const) {
        const error = { code, message: signature };
        const logs: string[] = [];
        const executor = createAnalysisExecutor({
          runSpotBugsAnalysis: async () =>
            JSON.stringify({ results: [], errors: [error], stats: { pluginCount } }),
          logger: { log: () => undefined, error: (message) => logs.push(message) },
        });
        const outcome = await executor.run({ effort: 'default' }, target);
        const detail = `[${code}] ${signature}`;
        assert.deepStrictEqual(outcome.errors, [error]);
        assert.strictEqual(outcome.failure?.code, code);
        assert.strictEqual(
          outcome.failure.message,
          suggestUpdate
            ? `translated: A required method is unavailable. Try updating or disabling the configured SpotBugs plugins. ${detail}`
            : `SpotBugs analysis failed: ${detail}`,
        );
        assert.strictEqual(logs.length, 1);
        assert.ok(logs[0].includes(detail));
        assert.ok(!logs[0].includes('translated:'));
      }
    } finally {
      vscode.l10n.t = originalTranslate;
    }
  });

  it('returns ANALYSIS_NO_RESPONSE when backend returns no payload', async () => {
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const executor = createAnalysisExecutor(
      makeDeps({
        runSpotBugsAnalysis: async () => undefined,
        addFullPaths: async () => {
          throw new Error('addFullPaths should not run');
        },
      }),
    );

    const outcome = await executor.run({ effort: 'default' }, makeTarget(installVscodeMock()));

    assert.deepStrictEqual(outcome.findings, []);
    assert.strictEqual(outcome.targetPath, '/workspace/build/classes');
    assert.strictEqual(outcome.failure?.kind, 'analysis-error');
    assert.strictEqual(outcome.failure?.code, 'ANALYSIS_NO_RESPONSE');
    assert.strictEqual(
      outcome.failure?.message,
      'SpotBugs analysis failed: No response from SpotBugs backend.',
    );
  });

  it('preserves terminal backend errors with stats', async () => {
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const executor = createAnalysisExecutor(
      makeDeps({
        parseAnalysisResponse: () => ({
          ok: true,
          value: {
            bugs: [],
            errors: [{ code: 'ANALYSIS_FAILED', message: 'boom' }],
            warnings: [
              {
                code: 'PLUGIN_CLEANUP_FAILED',
                message: 'Could not delete plugin',
              },
            ],
            stats: {
              target: '/workspace/build/classes',
              durationMs: 9,
              spotbugsVersion: '4.9.8',
            },
          },
        }),
      }),
    );

    const outcome = await executor.run({ effort: 'default' }, makeTarget(installVscodeMock()));

    assert.deepStrictEqual(outcome.findings, []);
    assert.strictEqual(outcome.errors?.[0]?.code, 'ANALYSIS_FAILED');
    assert.strictEqual(outcome.warnings, undefined);
    assert.strictEqual(outcome.stats?.target, '/workspace/build/classes');
    assert.strictEqual(outcome.failure?.code, 'ANALYSIS_FAILED');
    assert.strictEqual(
      outcome.failure?.message,
      'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
    );
  });

  it('returns partial-success findings with backend errors and enriched paths', async () => {
    const vscode = installVscodeMock();
    const { createAnalysisExecutor } = loadAnalysisExecution();
    let addFullPathsProject: Uri | undefined;
    let addFullPathsSourcepaths: readonly string[] | null | undefined;
    const mappedFinding = makeFinding();
    const enrichedFinding = makeFinding({
      location: {
        realSourcePath: 'com/acme/Foo.java',
        fullPath: '/workspace/src/main/java/com/acme/Foo.java',
      },
    });
    const executor = createAnalysisExecutor(
      makeDeps({
        parseAnalysisResponse: () => ({
          ok: true,
          value: {
            bugs: [{ type: 'NP_ALWAYS_NULL' }],
            errors: [{ code: 'ANALYSIS_WARNING', message: 'partial' }],
            stats: {
              target: '/workspace/build/classes',
              durationMs: 12,
            },
            reportSummary: { analyzedClassCount: 3 },
            nativeSarif: '{"version":"2.1.0","runs":[]}',
          },
        }),
        mapBugsToFindings: () => [mappedFinding],
        addFullPaths: async (findings, lookup) => {
          assert.deepStrictEqual(findings, [mappedFinding]);
          addFullPathsProject = lookup?.preferredResource;
          addFullPathsSourcepaths = lookup?.roots;
          return { findings: [enrichedFinding] };
        },
      }),
    );

    const target = makeTarget(vscode);
    const outcome = await executor.run({ effort: 'default' }, target);

    assert.strictEqual(
      addFullPathsProject?.toString(),
      target.sourceLookup.preferredResource?.toString(),
    );
    assert.deepStrictEqual(addFullPathsSourcepaths, target.sourceLookup.roots);
    assert.deepStrictEqual(outcome.findings, [enrichedFinding]);
    assert.strictEqual(outcome.errors?.[0]?.code, 'ANALYSIS_WARNING');
    assert.strictEqual(outcome.failure, undefined);
    assert.strictEqual(outcome.stats?.durationMs, 12);
    assert.strictEqual(outcome.reportSummary?.analyzedClassCount, 3);
    assert.strictEqual(outcome.nativeSarif, '{"version":"2.1.0","runs":[]}');
  });

  it('separates source lookup, diagnostic coverage and report metrics from the same run', async () => {
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const { sourcePackage } = readAnalysisProtocolFixtureJson<{ sourcePackage: unknown }>(
      'run-analysis-success-responses.json',
    );
    const target = makeTarget(installVscodeMock());
    target.options = {
      includeBaselineXml: false,
      includeAnalyzedClassNames: true,
      includeAnalyzedSourcePaths: true,
    };
    let lookup: Parameters<AnalysisExecutorDeps['addFullPaths']>[1];
    const executor = createAnalysisExecutor({
      runSpotBugsAnalysis: async ({ payload }) => {
        assert.strictEqual('includeBaselineXml' in payload, false);
        assert.strictEqual(payload.includeAnalyzedClassNames, true);
        assert.strictEqual(payload.includeAnalyzedSourcePaths, true);
        return JSON.stringify(sourcePackage);
      },
      addFullPaths: async (findings, context) => {
        lookup = context;
        return { findings, folderSourceLookupFailed: true };
      },
    });

    const outcome = await executor.run({ effort: 'default' }, target);
    assert.deepStrictEqual(lookup, {
      ...target.sourceLookup,
      analyzedSources: {
        paths: new Set(['demo/extra/Shift.java']),
        unknownPackages: new Set(),
        outputDepth: 2,
      },
    });
    assert.strictEqual('analyzedSources' in target.sourceLookup, false);
    assert.strictEqual('analyzedSources' in outcome, false);
    assert.strictEqual(outcome.folderSourceLookupFailed, true);
    assert.deepStrictEqual(
      outcome.findings.map((finding) => finding.location.realSourcePath),
      ['demo/extra/Shift.java'],
    );
    assert.strictEqual(outcome.warnings, undefined);
    assert.strictEqual(outcome.failure, undefined);
    assert.deepStrictEqual(outcome.analyzedClassNames, new Set(['demo.extra.Shift']));
    assert.deepStrictEqual(outcome.reportSummary, {
      analyzedCodeSize: 4,
      analyzedClassCount: 1,
      analyzedPackageCount: 1,
    });
  });

  function jarBug(className: string, methodName = 'run', methodClassName = className) {
    return {
      type: 'NP_ALWAYS_NULL',
      className,
      methodClassName,
      methodName,
      realSourcePath: className.replaceAll('.', '/') + '.java',
      startLine: 5,
      jarMethodLocation: true,
    };
  }

  async function runWithMethodChecks(results: unknown[]) {
    const target = makeTarget(installVscodeMock());
    let lookup: Parameters<AnalysisExecutorDeps['addFullPaths']>[1];
    const executor = loadAnalysisExecution().createAnalysisExecutor({
      runSpotBugsAnalysis: async () => JSON.stringify({ results }),
      addFullPaths: async (findings, context) => {
        lookup = context;
        return { findings };
      },
      logger: { log: () => undefined, error: () => undefined },
    });
    const outcome = await executor.run({ effort: 'default' }, target);
    return { outcome, methodChecks: lookup?.methodChecks };
  }

  it('skips checks for the entire path when any finding is ineligible', async () => {
    const bug = jarBug('q.Broken', 'bugHere');
    const other = jarBug('q.Other', 'bugHere');
    const expected = { method: 'bugHere', line: 5 };
    for (const change of [
      { jarMethodLocation: undefined },
      { jarMethodLocation: 'true' },
      { className: 'q.Other', methodClassName: 'q.Other' },
    ]) {
      const ineligible = { ...bug, ...change };
      const results = [bug, other, ineligible, bug, other];
      const { outcome, methodChecks } = await runWithMethodChecks(results);
      assert.deepStrictEqual(methodChecks, new Map([['q/Other.java', [expected, expected]]]));
      assert.strictEqual(outcome.findings.length, results.length);
      assert.ok(outcome.findings.every((finding) => !('jarMethodLocation' in finding)));
      assert.ok(!('methodChecks' in outcome));

      const ineligibleFirst = await runWithMethodChecks([ineligible, other, bug]);
      assert.deepStrictEqual(ineligibleFirst.methodChecks, new Map([['q/Other.java', [expected]]]));
    }
  });

  it('groups JAR findings on different lines and methods by source path', async () => {
    const bug = jarBug('q.Broken');
    const { methodChecks } = await runWithMethodChecks([
      bug,
      jarBug('q.Other', 'keep'),
      { ...bug, startLine: 6 },
      jarBug('q.Broken', 'second'),
    ]);
    assert.deepStrictEqual(methodChecks?.get('q/Broken.java'), [
      { method: 'run', line: 5 },
      { method: 'run', line: 6 },
      { method: 'second', line: 5 },
    ]);
    assert.deepStrictEqual(methodChecks?.get('q/Other.java'), [{ method: 'keep', line: 5 }]);
  });

  it('checks only eligible top-level JAR methods with positive line numbers on unique paths', async () => {
    const { methodChecks } = await runWithMethodChecks([
      jarBug('q.Lambda', 'lambda$run$0'),
      jarBug('q.Outer$Child'),
      jarBug('q.Owner', 'run', 'q.Other'),
      jarBug('q.Constructor', '<init>'),
      { ...jarBug('q.InvalidLine'), startLine: 0 },
      jarBug('q.Valid'),
    ]);
    assert.deepStrictEqual(methodChecks, new Map([['q/Valid.java', [{ method: 'run', line: 5 }]]]));
  });

  it('keeps the analysis-start sourcepath snapshot through backend execution', async () => {
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const target = makeTarget(installVscodeMock());
    const targetRoots = ['/workspace/src/main/java'];
    const lookupRoots = ['/workspace/source-lookup'];
    target.targetSourceRoots = targetRoots;
    target.sourceLookup.roots = lookupRoots;
    let requestTargetRoots: string[] | null | undefined;
    let requestLookupPaths: string[] | null | undefined;
    let enrichmentSourcepaths: readonly string[] | null | undefined;
    const executor = createAnalysisExecutor(
      makeDeps({
        runSpotBugsAnalysis: async (request) => {
          requestTargetRoots = request.payload.sourcepaths;
          requestLookupPaths = request.payload.sourceLookupPaths;
          targetRoots.push('/extra-target');
          lookupRoots.splice(0, lookupRoots.length, '/mutated');
          return JSON.stringify({ results: [] });
        },
        parseAnalysisResponse: () => ({
          ok: true,
          value: {
            bugs: [{ type: 'NP_ALWAYS_NULL' }],
          },
        }),
        mapBugsToFindings: () => [makeFinding()],
        addFullPaths: async (findings, lookup) => {
          enrichmentSourcepaths = lookup?.roots;
          return { findings };
        },
      }),
    );

    await executor.run({ effort: 'default' }, target);

    assert.deepStrictEqual(requestTargetRoots, ['/workspace/src/main/java']);
    assert.deepStrictEqual(requestLookupPaths, ['/workspace/source-lookup']);
    assert.deepStrictEqual(enrichmentSourcepaths, ['/workspace/source-lookup']);
  });

  it('keeps the archive project out of the analysis payload and forwards cancellation to source lookup', async () => {
    const vscode = installVscodeMock();
    const { createAnalysisExecutor } = loadAnalysisExecution();
    const target = makeTarget(vscode);
    target.inputs = [{ kind: 'artifact', path: '/b/target/app.jar' }];
    const settings = { effort: 'default' };
    const expectedPayload = buildAnalysisRequestPayload(settings, target);
    const projectUri = vscode.Uri.file('/b') as unknown as Uri;
    target.sourceLookup.project = { uri: projectUri, scope: 'all' };
    const token = { isCancellationRequested: false } as CancellationToken;
    const calls: unknown[][] = [];
    vscode.commands.executeCommand = async (...args) => {
      calls.push(args);
      return JSON.stringify({ results: [{ ['demo/Foo.java']: '/b/src/demo/Foo.java' }] });
    };
    const executor = createAnalysisExecutor({
      runSpotBugsAnalysis: async ({ payload }, analysisToken) => {
        assert.deepStrictEqual(payload, expectedPayload);
        assert.strictEqual(analysisToken, token);
        return JSON.stringify({
          results: [{ type: 'NP_ALWAYS_NULL', realSourcePath: 'demo/Foo.java' }],
        });
      },
    });
    const outcome = await executor.run(settings, target, token);
    assert.strictEqual(outcome.findings[0].location.fullPath, '/b/src/demo/Foo.java');
    assert.deepStrictEqual(calls, [
      [
        'java.execute.workspaceCommand',
        'java.spotbugs.resolveProjectSources',
        projectUri.toString(),
        JSON.stringify(['demo/Foo.java']),
        'all',
        token,
      ],
    ]);
  });
});
