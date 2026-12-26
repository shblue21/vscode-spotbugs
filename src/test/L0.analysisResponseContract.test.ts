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

  it('keeps class coverage separate from report metrics across runner responses', () => {
    parse('sourcePackage');
    parse('artifactPackage');
    parse('unknownSource');
  });

  it('retains class coverage when all findings are filtered out', () => {
    const filtered = parse('filtered');
    assert.deepStrictEqual(filtered.bugs, []);
  });
});
