import * as assert from 'assert';
import { buildAnalysisRequestPayload } from '../lsp/analysisRequestBuilder';
import type { AnalysisExecutionUnit } from '../model/analysisExecutionUnit';
import type { AnalysisRequest } from '../model/analysisProtocol';
import type { AnalysisSettings } from '../core/config';
import { readAnalysisProtocolFixtureJson } from './helpers/analysisProtocolFixtures';

function makeSettings(overrides: Partial<AnalysisSettings> = {}): AnalysisSettings {
  return {
    effort: 'default',
    ...overrides,
  };
}

const unit: AnalysisExecutionUnit = {
  inputs: [{ kind: 'source', path: '/workspace/src/App.java' }],
  environment: {},
  targetSourceRoots: undefined,
  sourceLookup: {},
};

describe('analysisRequestBuilder', () => {
  it('validates confidence only when building an analysis request', () => {
    for (const minimumConfidence of [undefined, null, 'default', 'high', 'medium', 'low']) {
      const payload = buildAnalysisRequestPayload(makeSettings({ minimumConfidence }), unit);
      assert.strictEqual(
        payload.minimumConfidence,
        ['high', 'medium', 'low'].includes(minimumConfidence as string)
          ? minimumConfidence
          : undefined,
      );
    }
    for (const minimumConfidence of ['', 'HIGH', 'unknown', 1, false, [], {}]) {
      assert.throws(
        () => buildAnalysisRequestPayload(makeSettings({ minimumConfidence }), unit),
        /minimumConfidence/,
      );
    }
  });

  it('builds the shared run-analysis request payload fixture', () => {
    const fixture = readAnalysisProtocolFixtureJson<AnalysisRequest>(
      'run-analysis-request-full.json',
    );
    const includeFilterPaths = ['test-fixtures/analysis-protocol/include-filter.xml'];
    const excludeFilterPaths = ['test-fixtures/analysis-protocol/exclude-filter.xml'];
    const excludeBaselineBugsPaths = ['test-fixtures/analysis-protocol/baseline-bugs.xml'];

    const payload = buildAnalysisRequestPayload(
      makeSettings({
        effort: 'max',
        extraAuxClasspaths: ['.'],
        includeFilterPaths,
        excludeFilterPaths,
        excludeBaselineBugsPaths,
        plugins: ['/workspace/plugin-a.jar', '/workspace/plugin-b.jar'].map((path) => ({
          path,
          detectors: {},
        })),
        priorityThreshold: 5,
      }),
      {
        inputs: [
          {
            kind: 'artifact',
            path: fixture.targetPath,
            resolutionRoots: ['/workspace/build/classes', '/workspace/build/generated'],
            sourceOutputs: Object.fromEntries([
              ['/workspace/src/main/java', '/workspace/build/classes'],
              ['/workspace/generated/sources', '/workspace/build/generated'],
            ]),
          },
        ],
        environment: {
          runtimeClasspaths: ['/workspace/build/classes', '/workspace/lib/dependency.jar'],
        },
        targetSourceRoots: ['/workspace/src/main/java', '/workspace/generated/sources'],
        sourceLookup: { roots: ['/workspace/source-attachments'] },
        options: { includeBaselineXml: true },
      },
    );

    assert.strictEqual(fixture.targetPath, '/workspace/build/classes');
    assert.deepStrictEqual(payload, fixture.payload);
  });

  it('preserves explicit empty source lookup paths while omitting empty filters', () => {
    const payload = buildAnalysisRequestPayload(
      makeSettings({
        extraAuxClasspaths: [],
        includeFilterPaths: [],
        excludeFilterPaths: [],
        excludeBaselineBugsPaths: [],
      }),
      { ...unit, sourceLookup: { roots: [] } },
    );

    assert.deepStrictEqual(payload.sourceLookupPaths, []);
    assert.strictEqual('targetResolutionRoots' in payload, true);
    assert.strictEqual(payload.targetResolutionRoots, null);
    assert.strictEqual('runtimeClasspaths' in payload, true);
    assert.strictEqual(payload.runtimeClasspaths, null);
    assert.strictEqual('extraAuxClasspaths' in payload, true);
    assert.deepStrictEqual(payload.extraAuxClasspaths, []);
    assert.strictEqual('includeFilterPaths' in payload, false);
    assert.strictEqual('excludeFilterPaths' in payload, false);
    assert.strictEqual('excludeBaselineBugsPaths' in payload, false);
    assert.strictEqual('includeBaselineXml' in payload, false);
  });

  it('merges input mappings and keeps the first occurrence of each output root', () => {
    const src = '/src';
    const gen = '/gen';
    const first = {
      kind: 'source' as const,
      path: '/src/A.java',
      resolutionRoots: ['/b', '/a'],
      sourceOutputs: { [src]: '/a' },
    };
    const second = {
      kind: 'source' as const,
      path: gen,
      nestedSourceRoots: ['/gen/checks'],
      resolutionRoots: ['/a', '/c'],
      sourceOutputs: { [src]: '/a', [gen]: '/c' },
    };
    const payload = buildAnalysisRequestPayload(makeSettings(), {
      ...unit,
      inputs: [first, second],
    });
    assert.deepStrictEqual(payload.inputs, [
      { kind: 'source', path: first.path },
      { kind: 'source', path: second.path, nestedSourceRoots: second.nestedSourceRoots },
    ]);
    assert.deepStrictEqual(payload.targetResolutionRoots, ['/b', '/a', '/c']);
    assert.deepStrictEqual(payload.sourceOutputs, { [src]: '/a', [gen]: '/c' });
    assert.throws(
      () =>
        buildAnalysisRequestPayload(makeSettings(), {
          ...unit,
          inputs: [first, { ...second, sourceOutputs: { [src]: '/conflicting' } }],
        }),
      /Conflicting source output mappings in one analysis unit/,
    );
  });

  it('copies filter arrays to prevent payload mutation from caller arrays', () => {
    const include = ['/tmp/spotbugs/include.xml'];
    const exclude = ['/tmp/spotbugs/exclude.xml'];
    const baseline = ['/tmp/spotbugs/baseline.xml'];
    const extraAux = ['/tmp/spotbugs/lib.jar'];
    const runtimeClasspaths = ['/workspace/build/classes'];
    const targetResolutionRoots = ['/workspace/build/classes'];

    const payload = buildAnalysisRequestPayload(
      makeSettings({
        extraAuxClasspaths: extraAux,
        includeFilterPaths: include,
        excludeFilterPaths: exclude,
        excludeBaselineBugsPaths: baseline,
      }),
      {
        ...unit,
        inputs: [{ ...unit.inputs[0], resolutionRoots: targetResolutionRoots }],
        environment: { runtimeClasspaths },
      },
    );

    include.push('/tmp/spotbugs/include2.xml');
    exclude.push('/tmp/spotbugs/exclude2.xml');
    baseline.push('/tmp/spotbugs/baseline2.xml');
    extraAux.push('/tmp/spotbugs/lib2.jar');
    runtimeClasspaths.push('/workspace/lib/dependency.jar');
    targetResolutionRoots.push('/workspace/bin');

    assert.deepStrictEqual(payload.targetResolutionRoots, ['/workspace/build/classes']);
    assert.deepStrictEqual(payload.runtimeClasspaths, ['/workspace/build/classes']);
    assert.deepStrictEqual(payload.extraAuxClasspaths, ['/tmp/spotbugs/lib.jar']);
    assert.deepStrictEqual(payload.includeFilterPaths, ['/tmp/spotbugs/include.xml']);
    assert.deepStrictEqual(payload.excludeFilterPaths, ['/tmp/spotbugs/exclude.xml']);
    assert.deepStrictEqual(payload.excludeBaselineBugsPaths, ['/tmp/spotbugs/baseline.xml']);
  });
});
