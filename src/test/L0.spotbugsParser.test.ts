import * as assert from 'assert';
import { parseAnalysisResponse } from '../lsp/spotbugsParser';
import type { AnalysisResponse } from '../model/analysisProtocol';
import { readAnalysisProtocolFixtureJson } from './helpers/analysisProtocolFixtures';

describe('spotbugsParser', () => {
  it('returns a parsing error with its cause for malformed JSON', () => {
    const result = parseAnalysisResponse('{');
    assert.strictEqual(result.ok, false);
    if (!result.ok) {
      assert.strictEqual(result.error.message, 'Invalid response payload.');
      assert.ok(result.error.cause instanceof SyntaxError);
    }
  });

  it('uses envelope errors instead of an unrelated top-level error field', () => {
    const result = parseAnalysisResponse(
      JSON.stringify({
        error: 'ignored',
        results: [],
        errors: [{ code: 'ANALYSIS_FAILED', message: 'actual failure' }],
      }),
    );
    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.deepStrictEqual(result.value.errors, [
        { code: 'ANALYSIS_FAILED', message: 'actual failure' },
      ]);
    }
  });

  it('rejects unsupported JSON protocol shapes', () => {
    const samples = [
      JSON.stringify({ error: 'boom' }),
      JSON.stringify([]),
      JSON.stringify([{ type: 'NP' }]),
      JSON.stringify([null]),
      JSON.stringify(['NP']),
      JSON.stringify([[]]),
      JSON.stringify({}),
      JSON.stringify({ stats: { durationMs: 1 } }),
      JSON.stringify({ errors: [] }),
      JSON.stringify({ errors: [null, 'bad', {}] }),
      JSON.stringify({
        warnings: [{ code: 'PLUGIN_CLEANUP_FAILED', message: 'Could not delete plugin' }],
      }),
      JSON.stringify(null),
      JSON.stringify('boom'),
    ];

    for (const sample of samples) {
      const result = parseAnalysisResponse(sample);
      assert.strictEqual(result.ok, false, sample);
      if (!result.ok) {
        assert.strictEqual(result.error.message, 'Invalid response payload.');
      }
    }
  });

  it('parses envelope responses with normalized errors and stats', () => {
    const result = parseAnalysisResponse(
      JSON.stringify({
        results: [{ type: 'UR' }],
        errors: [null, { code: 'X', message: 'warn' }],
        stats: { target: '/tmp/Foo', durationMs: 12 },
        nativeSarif: '{"version":"2.1.0","runs":[]}',
      }),
    );
    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.strictEqual(result.value.bugs.length, 1);
      assert.strictEqual(result.value.errors?.length, 1);
      assert.strictEqual(result.value.errors?.[0]?.code, 'X');
      assert.strictEqual(result.value.errors?.[0]?.message, 'warn');
      assert.strictEqual(result.value.stats?.target, '/tmp/Foo');
      assert.strictEqual(result.value.nativeSarif, '{"version":"2.1.0","runs":[]}');
    }
  });

  it('parses errors-only envelopes without results', () => {
    const result = parseAnalysisResponse(
      JSON.stringify({
        errors: [{ code: 'ANALYSIS_FAILED', message: 'boom' }],
      }),
    );

    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.deepStrictEqual(result.value.bugs, []);
      assert.deepStrictEqual(result.value.errors, [{ code: 'ANALYSIS_FAILED', message: 'boom' }]);
    }
  });

  it('parses empty results with warnings as a successful response', () => {
    const result = parseAnalysisResponse(
      JSON.stringify({
        results: [],
        warnings: [
          { code: 'PLUGIN_CLEANUP_FAILED', message: 'Could not delete plugin' },
          { code: 'CODE_ONLY' },
          { message: 'message only' },
          { code: '', message: 'non-empty message' },
          { code: 'NON_EMPTY_CODE', message: '' },
          { code: '', message: '' },
        ],
      }),
    );

    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.deepStrictEqual(result.value.bugs, []);
      assert.deepStrictEqual(result.value.warnings, [
        { code: 'PLUGIN_CLEANUP_FAILED', message: 'Could not delete plugin' },
        { code: '', message: 'non-empty message' },
        { code: 'NON_EMPTY_CODE', message: '' },
      ]);
      assert.strictEqual(result.value.ignoredMalformedWarnings, undefined);
    }
  });

  it('marks malformed warning fields without rejecting the envelope', () => {
    const malformed = parseAnalysisResponse(
      JSON.stringify({
        results: [],
        warnings: { code: 'INVALID_SHAPE', message: 'not an array' },
      }),
    );

    assert.strictEqual(malformed.ok, true);
    if (malformed.ok) {
      assert.strictEqual(malformed.value.warnings, undefined);
      assert.strictEqual(malformed.value.ignoredMalformedWarnings, true);
    }
  });

  it('rejects envelope result arrays with non-object entries', () => {
    const samples = [
      JSON.stringify({ results: [null] }),
      JSON.stringify({ results: ['NP'] }),
      JSON.stringify({ results: [[]] }),
    ];

    for (const sample of samples) {
      const result = parseAnalysisResponse(sample);
      assert.strictEqual(result.ok, false, sample);
      if (!result.ok) {
        assert.strictEqual(result.error.message, 'Invalid response payload.');
      }
    }
  });

  it('normalizes envelope stats without failing usable results', () => {
    const result = parseAnalysisResponse(
      JSON.stringify({
        results: [{ type: 'UR' }],
        stats: {
          target: '/tmp/Foo',
          durationMs: '12',
          findingCount: 1,
          spotbugsVersion: '4.9.8',
          targetResolutionRootCount: 2,
          runtimeClasspathCount: false,
          extraAuxClasspathCount: 3,
          auxClasspathCount: 4,
          targetCount: null,
          pluginCount: 5,
          ignored: 'value',
        },
        reportSummary: {
          analyzedCodeSize: 1200,
          analyzedClassCount: 4,
          analyzedPackageCount: 2,
        },
      }),
    );

    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.deepStrictEqual(result.value.stats, {
        target: '/tmp/Foo',
        findingCount: 1,
        spotbugsVersion: '4.9.8',
        targetResolutionRootCount: 2,
        extraAuxClasspathCount: 3,
        auxClasspathCount: 4,
        pluginCount: 5,
      });
      assert.deepStrictEqual(result.value.reportSummary, {
        analyzedCodeSize: 1200,
        analyzedClassCount: 4,
        analyzedPackageCount: 2,
      });
    }
  });

  it('keeps class coverage separate from report metrics and ignores malformed lists', () => {
    const parse = (analyzedClassNames: unknown) => {
      const result = parseAnalysisResponse(
        JSON.stringify({
          results: [{ type: 'UR' }],
          reportSummary: { analyzedClassCount: 2, analyzedClassNames },
        }),
      );
      assert.ok(result.ok);
      assert.deepStrictEqual(result.value.reportSummary, { analyzedClassCount: 2 });
      assert.strictEqual(result.value.bugs.length, 1);
      return result.value.analyzedClassNames;
    };
    const names = ['demo.Broken', 'demo.Broken$Helper'];
    assert.deepStrictEqual(parse(names), new Set(names));
    assert.deepStrictEqual(parse([]), new Set());
    for (const invalid of [null, 'demo.Broken', ['demo.Broken', null], [' ']]) {
      assert.strictEqual(parse(invalid), undefined);
    }
  });

  it('keeps source lookup metadata separate from report metrics and rejects unsafe paths', () => {
    const parse = (
      analyzedSourcePaths: unknown,
      unknownSourcePackages?: unknown,
      depths: {
        analyzedOutputDepth?: unknown;
        looseClassOutputDepth?: unknown;
        mixedOutput?: unknown;
      } = {},
    ) => {
      const reportSummary = {
        analyzedClassCount: 3,
        analyzedSourcePaths,
        unknownSourcePackages,
        ...depths,
      };
      const result = parseAnalysisResponse(
        JSON.stringify({ results: [{ type: 'NP' }], reportSummary }),
      );
      assert.ok(result.ok);
      assert.deepStrictEqual(result.value.reportSummary, { analyzedClassCount: 3 });
      assert.strictEqual(result.value.bugs.length, 1);
      return result.value.analyzedSources;
    };
    assert.deepStrictEqual(parse(['demo/Definitions.java']), {
      paths: new Set(['demo/Definitions.java']),
      unknownPackages: new Set(),
    });
    assert.deepStrictEqual(parse([], ['', 'demo.extra']), {
      paths: new Set(),
      unknownPackages: new Set(['', 'demo.extra']),
    });
    const expectedSources = {
      paths: new Set(['Good.java']),
      unknownPackages: new Set<string>(),
    };
    const mixed = {
      mixedOutput: { depth: 0, looseSourcePaths: ['Good.java', 'Good.java'] },
    } satisfies AnalysisResponse['reportSummary'];
    assert.deepStrictEqual(parse(['Good.java'], [], mixed), {
      ...expectedSources,
      mixedOutput: { depth: 0, looseSourcePaths: new Set(['Good.java']) },
    });
    assert.deepStrictEqual(parse(['Good.java'], [], { ...mixed, analyzedOutputDepth: 1 }), {
      ...expectedSources,
      outputDepth: 1,
    });
    for (const mixedOutput of [
      null,
      { depth: -1, looseSourcePaths: ['Good.java'] },
      { depth: 1, looseSourcePaths: [] },
      { depth: 1, looseSourcePaths: ['Good.java', '../Bad.java'] },
    ]) {
      assert.deepStrictEqual(parse(['Good.java'], [], { mixedOutput }), expectedSources);
    }
    for (const depth of [0, 2]) {
      assert.strictEqual(
        parse(['demo/extra/Good.java'], [], { analyzedOutputDepth: depth })?.outputDepth,
        depth,
      );
      const mixedDepth = {
        looseClassOutputDepth: depth,
      } satisfies AnalysisResponse['reportSummary'];
      assert.deepStrictEqual(parse(['Good.java'], [], mixedDepth), {
        ...expectedSources,
        looseClassOutputDepth: depth,
      });
    }
    for (const depth of [null, '2', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.deepStrictEqual(
        parse(['Good.java'], [], { analyzedOutputDepth: depth }),
        expectedSources,
      );
      assert.deepStrictEqual(
        parse(['Good.java'], [], { looseClassOutputDepth: depth }),
        expectedSources,
      );
    }
    for (const invalid of [
      null,
      '',
      '../Bad.java',
      '/Bad.java',
      'C:/Bad.java',
      'a\\Bad.java',
      'a//Bad.java',
    ]) {
      assert.strictEqual(parse(['Good.java', invalid]), undefined);
    }
    for (const invalid of [null, 'demo', ['a..b'], ['demo/other'], [1]]) {
      assert.strictEqual(parse(['Good.java'], invalid), undefined);
    }
    assert.strictEqual(parse(undefined, ['demo']), undefined);
    assert.strictEqual(parse(undefined, [], { analyzedOutputDepth: 0 }), undefined);
  });

  it('ignores malformed stats values without rejecting the envelope', () => {
    const samples = [
      JSON.stringify({
        results: [],
        errors: [{ code: 'ANALYSIS_FAILED', message: 'boom' }],
        stats: 'bad',
      }),
      JSON.stringify({
        results: [],
        errors: [{ code: 'ANALYSIS_FAILED', message: 'boom' }],
        stats: { ignored: 'value', durationMs: '12' },
      }),
    ];

    for (const sample of samples) {
      const result = parseAnalysisResponse(sample);
      assert.strictEqual(result.ok, true, sample);
      if (result.ok) {
        assert.strictEqual(result.value.stats, undefined);
        assert.strictEqual(result.value.errors?.[0]?.code, 'ANALYSIS_FAILED');
      }
    }
  });

  it('parses terminal analysis failure envelopes with stats', () => {
    const fixture = readAnalysisProtocolFixtureJson<AnalysisResponse>(
      'run-analysis-response-error-with-stats.json',
    );
    const result = parseAnalysisResponse(JSON.stringify(fixture));

    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.deepStrictEqual(result.value.bugs, fixture.results);
      assert.deepStrictEqual(result.value.errors, fixture.errors);
      assert.deepStrictEqual(result.value.stats, fixture.stats);
    }
  });

  it('parses terminal analysis cancellation envelopes with stats', () => {
    const result = parseAnalysisResponse(
      JSON.stringify({
        results: [],
        errors: [
          {
            code: 'ANALYSIS_CANCELLED',
            message: 'Command cancelled',
          },
        ],
        stats: {
          target: '/workspace/build/classes',
          durationMs: 4,
          spotbugsVersion: '4.8.3',
        },
      }),
    );

    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.deepStrictEqual(result.value.bugs, []);
      assert.strictEqual(result.value.errors?.[0]?.code, 'ANALYSIS_CANCELLED');
      assert.strictEqual(result.value.errors?.[0]?.message, 'Command cancelled');
      assert.strictEqual(result.value.stats?.target, '/workspace/build/classes');
      assert.strictEqual(result.value.stats?.durationMs, 4);
    }
  });
});
