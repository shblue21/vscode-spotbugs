import * as assert from 'assert';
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
