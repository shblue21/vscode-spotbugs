import * as assert from 'assert';
import type { CancellationToken } from 'vscode';
import { buildAnalysisRequestPayload } from '../lsp/analysisRequestBuilder';
import type { AnalysisRequest } from '../model/analysisProtocol';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

function setupCommandRecorder() {
  const calls: unknown[][] = [];
  const vscode = resetVscodeMock();
  vscode.commands.executeCommand = async (...args: unknown[]) => {
    calls.push(args);
    return 'response';
  };
  const { runSpotBugsAnalysis } =
    require('../lsp/spotbugsClient') as typeof import('../lsp/spotbugsClient');
  return { calls, runSpotBugsAnalysis };
}

describe('analysis command boundaries', () => {
  beforeEach(() => {
    installVscodeMock();
    resetVscodeMock();
  });

  it('distinguishes suppression plans, unavailable edits and cancellation', async () => {
    const vscode = resetVscodeMock();
    const { prepareSuppression } =
      require('../lsp/spotbugsClient') as typeof import('../lsp/spotbugsClient');
    const finding = {
      patternId: 'EI',
      type: 'EI_EXPOSE_REP',
      className: 'Example',
      methodClassName: 'Example',
      methodName: 'values',
      methodSignature: '()[I',
      location: {},
    };
    const edit = { offset: 3, length: 2, newText: 'replacement' };
    const plan = {
      requiresJustification: false,
      edits: [edit],
      matchType: 'DEFAULT',
      additionalPatternTypes: ['EI_EXPOSE_REP2'],
      existingJustification: 'reviewed',
    };
    const request = (results: unknown[], errors: unknown[] = [], justification?: string) => {
      const token = { isCancellationRequested: false } as CancellationToken;
      vscode.commands.executeCommand = async (...args) => {
        assert.deepStrictEqual(
          args.slice(5),
          justification === undefined ? [token] : [justification, token],
        );
        return JSON.stringify({ results, errors });
      };
      return prepareSuppression('/Example.java', 'abcde', finding, justification, token);
    };
    const ready = await request([plan]);
    assert.ok(ready && !ready.requiresJustification);
    assert.strictEqual(ready.matchType, 'DEFAULT');
    assert.deepStrictEqual(ready.edit, edit);
    assert.strictEqual(ready.existingJustification, 'reviewed');
    assert.deepStrictEqual(ready.additionalPatternTypes, ['EI_EXPOSE_REP2']);
    for (const existingJustification of [undefined, '', '   ']) {
      await assert.rejects(
        request([{ ...plan, existingJustification }]),
        /Invalid SpotBugs suppression plan/,
      );
    }
    const newPlan = await request(
      [
        {
          ...plan,
          matchType: 'EXACT',
          additionalPatternTypes: [],
          existingJustification: undefined,
        },
      ],
      [],
      'new reason',
    );
    assert.ok(newPlan && !newPlan.requiresJustification);
    assert.strictEqual(newPlan.matchType, 'EXACT');
    assert.strictEqual(newPlan.existingJustification, undefined);
    assert.strictEqual(await request([]), null);
    assert.strictEqual(await request([], [{ code: 'ANALYSIS_CANCELLED' }]), undefined);
    await assert.rejects(request([], [{ code: 'COMMAND_FAILED' }]), /COMMAND_FAILED/);
    for (const edits of [[], [edit, edit], [{ ...edit, offset: 4 }], [{ ...edit, length: -1 }]]) {
      await assert.rejects(request([{ ...plan, edits }]), /Invalid SpotBugs suppression plan/);
    }
  });

  for (const kind of ['source', 'artifact'] as const) {
    it(`routes all ${kind} inputs in one request without changing the payload`, async () => {
      const { calls, runSpotBugsAnalysis } = setupCommandRecorder();
      const token = { isCancellationRequested: false } as any;
      const request: AnalysisRequest = {
        targetPath: '/display/project',
        payload: {
          effort: 'default',
          inputs: [
            { kind, path: '/first' },
            { kind, path: '/second' },
          ],
          runtimeClasspaths: ['/runtime'],
          sourcepaths: ['/navigation'],
          includeBaselineXml: true,
        },
      };
      const originalPayload = JSON.stringify(request.payload);
      assert.strictEqual(await runSpotBugsAnalysis(request, token), 'response');
      assert.deepStrictEqual(calls, [
        [
          'java.execute.workspaceCommand',
          kind === 'source' ? 'java.spotbugs.analyzeSources' : 'java.spotbugs.analyzeArtifacts',
          '/display/project',
          originalPayload,
          token,
        ],
      ]);
      assert.strictEqual(JSON.stringify(request.payload), originalPayload);
    });

    it(`does not retry ${kind} failures with the other endpoint or old run command`, async () => {
      const calls: string[] = [];
      resetVscodeMock({
        commands: {
          executeCommand: async (_outer: string, command: string) => {
            calls.push(command);
            throw new Error('Unknown command');
          },
        } as any,
      });
      const { runSpotBugsAnalysis } =
        require('../lsp/spotbugsClient') as typeof import('../lsp/spotbugsClient');
      await assert.rejects(
        runSpotBugsAnalysis({
          targetPath: '/display',
          payload: {
            effort: 'default',
            inputs: [{ kind, path: '/input' }],
          },
        }),
        /Unknown command/,
      );
      assert.deepStrictEqual(calls, [
        kind === 'source' ? 'java.spotbugs.analyzeSources' : 'java.spotbugs.analyzeArtifacts',
      ]);
    });
  }

  it('serializes a single compilation unit and sends it only to the source command', async () => {
    const { calls, runSpotBugsAnalysis } = setupCommandRecorder();
    const targetPath = '/src/Definitions.java';
    const input = { kind: 'compilation-unit', path: targetPath } as const;
    const payload = buildAnalysisRequestPayload(
      { effort: 'default' },
      {
        inputs: [input],
        environment: {},
        targetSourceRoots: ['/src'],
        sourceLookup: {},
      },
    );
    await runSpotBugsAnalysis({ targetPath, payload });
    assert.strictEqual(calls[0][1], 'java.spotbugs.analyzeSources');
    assert.deepStrictEqual(JSON.parse(calls[0][3] as string).inputs, [input]);

    for (const inputs of [
      [input, input],
      [{ ...input, path: '/src' }],
      [{ ...input, nestedSourceRoots: ['/src/nested'] }],
    ]) {
      await assert.rejects(
        runSpotBugsAnalysis({ targetPath, payload: { ...payload, inputs } }),
        /one Java file/,
      );
    }
    assert.strictEqual(calls.length, 1);
  });

  it('rejects empty and mixed units before dispatch instead of splitting or using the first input', async () => {
    let calls = 0;
    resetVscodeMock({
      commands: {
        executeCommand: async () => {
          calls++;
        },
      },
    } as any);
    const { runSpotBugsAnalysis } =
      require('../lsp/spotbugsClient') as typeof import('../lsp/spotbugsClient');
    for (const inputs of [
      [],
      [
        { kind: 'source', path: '/a' },
        { kind: 'artifact', path: '/b' },
      ],
      [
        { kind: 'artifact', path: '/b' },
        { kind: 'source', path: '/a' },
      ],
    ]) {
      await assert.rejects(
        runSpotBugsAnalysis({
          targetPath: '/display',
          payload: {
            effort: 'default',
            inputs,
          },
        } as AnalysisRequest),
        /inputs of one kind/,
      );
    }
    assert.strictEqual(calls, 0);
  });
});
