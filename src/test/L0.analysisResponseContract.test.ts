import * as assert from 'assert';
import { parseAnalysisResponse } from '../lsp/spotbugsParser';
import type { AnalysisResponse } from '../model/analysisProtocol';
import { readAnalysisProtocolFixtureJson } from './helpers/analysisProtocolFixtures';

type Scenario = 'sourcePackage' | 'artifactPackage' | 'unknownSource' | 'filtered';

describe('analysis response contract', () => {
  const responses = readAnalysisProtocolFixtureJson<Record<Scenario, AnalysisResponse>>(
    'run-analysis-success-responses.json',
  );

  function parse(name: Scenario) {
    const response = responses[name];
    const result = parseAnalysisResponse(JSON.stringify(response));
    assert.ok(result.ok, name);
    const { value } = result;
    assert.deepStrictEqual(value.bugs, response.results);
    assert.deepStrictEqual(value.errors, []);
    assert.deepStrictEqual(value.stats, response.stats);
    assert.deepStrictEqual(value.analyzedClassNames, new Set(['demo.extra.Shift']));
    assert.deepStrictEqual(value.reportSummary, {
      analyzedCodeSize: response.reportSummary?.analyzedCodeSize,
      analyzedClassCount: 1,
      analyzedPackageCount: 1,
    });
    return value;
  }

  it('keeps verified package depth separate from the source path', () => {
    const sources = {
      paths: new Set(['demo/extra/Shift.java']),
      unknownPackages: new Set(),
    };
    assert.deepStrictEqual(parse('sourcePackage').analyzedSources, { ...sources, outputDepth: 2 });
    assert.deepStrictEqual(parse('artifactPackage').analyzedSources, sources);
  });

  it('preserves an empty path set and depth zero when source files are unknown', () => {
    assert.deepStrictEqual(parse('unknownSource').analyzedSources, {
      paths: new Set(),
      unknownPackages: new Set(['demo.extra']),
      outputDepth: 0,
    });
  });

  it('retains class coverage without source metadata when all findings are filtered out', () => {
    const filtered = parse('filtered');
    assert.deepStrictEqual(filtered.bugs, []);
    assert.strictEqual(filtered.analyzedSources, undefined);
  });

  it('discards only source lookup metadata when one path is invalid', () => {
    const response = structuredClone(responses.sourcePackage);
    const paths = response.reportSummary?.analyzedSourcePaths;
    assert.ok(paths);
    paths.push('../Unexpected.java');
    const result = parseAnalysisResponse(JSON.stringify(response));
    assert.ok(result.ok);
    assert.deepStrictEqual(result.value, { ...parse('sourcePackage'), analyzedSources: undefined });
  });
});
