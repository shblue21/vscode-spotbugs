import * as assert from 'assert';
import type { AnalysisPlan, PlannedAnalysisUnit } from '../model/analysisPlan';
import { installVscodeMock } from './helpers/mockVscode';

describe('analysis plan execution', () => {
  it('preserves failure metadata and distinguishes errors from explicit failures', () => {
    const vscode = installVscodeMock();
    const { summarizeResourceResults } =
      require('../services/analysisService') as typeof import('../services/analysisService');
    const uri = vscode.Uri.file('/workspace/A.java') as any;
    const reportSummary = { analyzedClassCount: 1 };
    const nativeSarif = '{"version":"2.1.0","runs":[]}';
    const baselineXml = '<BugCollection/>';
    const planResult = {
      results: [],
      context: { resolutionIssues: [] },
      cancelled: false,
      outcomes: [
        {
          selectionIndex: 0,
          outcome: {
            findings: [],
            stats: { spotbugsVersion: '4.10.4' },
            reportSummary,
            nativeSarif,
            baselineXml,
            failure: {
              kind: 'target' as const,
              level: 'error' as const,
              code: 'BROKEN',
              message: 'Failed',
            },
          },
        },
      ],
    };
    const failed = summarizeResourceResults(uri, planResult);
    assert.strictEqual(failed.outcome.failure?.code, 'BROKEN');
    const [run] = failed.reportRuns;
    assert.strictEqual(run.analysisStatus, 'failed');
    assert.strictEqual(run.spotbugsVersion, '4.10.4');
    assert.deepStrictEqual(run.summary, reportSummary);
    assert.strictEqual(run.nativeSarif, nativeSarif);
    assert.strictEqual(run.baselineXml, baselineXml);

    const errors = [{ code: 'BROKEN', message: 'Failed' }];
    const errorsOnly = summarizeResourceResults(uri, {
      ...planResult,
      outcomes: [{ selectionIndex: 0, outcome: { findings: [], errors } }],
    });
    assert.deepStrictEqual(errorsOnly.outcome.errors, errors);
    assert.strictEqual(errorsOnly.outcome.failure, undefined);
    assert.strictEqual(errorsOnly.reportRuns[0].analysisStatus, undefined);

    assert.strictEqual(
      summarizeResourceResults(uri, { ...planResult, cancelled: true }).outcome.failure?.code,
      'ANALYSIS_CANCELLED',
    );
    assert.strictEqual(
      summarizeResourceResults(uri, { ...planResult, outcomes: [] }).outcome.failure?.code,
      'no-class-targets',
    );
  });

  it('executes every unit, including multiple units for one selection, and retains planning failures', async () => {
    const vscode = installVscodeMock();
    const service =
      require('../services/analysisService') as typeof import('../services/analysisService');
    const resource = vscode.Uri.file('/workspace/A.java') as any;
    const other = vscode.Uri.file('/workspace/B.java') as any;
    const unit = (path: string): PlannedAnalysisUnit => ({
      selectionIndex: 0,
      resource,
      settings: { effort: 'default' },
      inputs: [{ kind: 'source', path }],
      environment: {},
      targetSourceRoots: undefined,
      sourceLookup: {},
    });
    const plan: AnalysisPlan = {
      units: [unit('/out/main/A.class'), unit('/out/test/A.class')],
      problems: [
        {
          selectionIndex: 1,
          resource: other,
          outcome: {
            findings: [],
            failure: {
              kind: 'target',
              level: 'warn',
              code: 'NO_CLASS_TARGETS',
              message: 'No classes',
            },
          },
        },
      ],
      resolutionIssues: [],
      cancelled: false,
    };
    const calls: unknown[][] = [];
    vscode.commands.executeCommand = async (...args: unknown[]) => {
      calls.push(args);
      return JSON.stringify({ results: [], errors: [] });
    };

    const result = await service.executeAnalysisPlan(plan);
    assert.deepStrictEqual(
      calls.map(([command, operation, target, payload]) => [
        command,
        operation,
        target,
        JSON.parse(payload as string).inputs,
      ]),
      ['/out/main/A.class', '/out/test/A.class'].map((target) => [
        'java.execute.workspaceCommand',
        'java.spotbugs.analyzeSources',
        target,
        [{ kind: 'source', path: target }],
      ]),
    );
    assert.strictEqual(result.results.length, 3);
    assert.ok(result.results.slice(0, 2).every((project) => !project.error));
    assert.strictEqual(result.results[2].errorCode, 'NO_CLASS_TARGETS');
  });
});
