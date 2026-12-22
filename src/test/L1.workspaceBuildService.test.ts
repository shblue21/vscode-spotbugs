import * as assert from 'assert';
import type { CancellationToken, Uri } from 'vscode';
import { JavaCompileWorkspaceStatus, JavaLanguageServerCommands } from '../constants/commands';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const { buildJavaAuto } =
  require('../services/workspaceBuildService') as typeof import('../services/workspaceBuildService');

describe('workspaceBuildService', () => {
  const project = vscode.Uri.file('/project') as unknown as Uri;
  const calls: unknown[][] = [];

  beforeEach(() => {
    resetVscodeMock();
    calls.length = 0;
    vscode.commands.getCommands = async () => [
      JavaLanguageServerCommands.COMPILE_WORKSPACE,
      JavaLanguageServerCommands.BUILD_PROJECT,
    ];
  });

  function respond(execute: (attempt: number) => unknown) {
    vscode.commands.executeCommand = async (...args) => {
      calls.push(args);
      return execute(calls.length);
    };
  }

  it('passes the token to workspace compilation and does not retry a cancelled build', async () => {
    const token = { isCancellationRequested: false } as CancellationToken;
    respond(() => JavaCompileWorkspaceStatus.cancelled);
    assert.strictEqual(
      await buildJavaAuto('workspace', token),
      JavaCompileWorkspaceStatus.cancelled,
    );
    assert.deepStrictEqual(calls, [['java.workspace.compile', false, token]]);
  });

  it('normalizes a successful incremental compile without starting a full retry', async () => {
    respond(() => JavaCompileWorkspaceStatus.succeeded);
    assert.strictEqual(await buildJavaAuto('workspace'), 0);
    assert.strictEqual(await buildJavaAuto(project), 0);
    assert.deepStrictEqual(calls, [
      ['java.workspace.compile', false],
      ['java.project.build', project, false],
    ]);
  });

  it('retries workspace builds with the same token after errors or a failed request', async () => {
    const token = { isCancellationRequested: false } as CancellationToken;
    for (const incremental of [
      JavaCompileWorkspaceStatus.withError,
      new Error('Java LS request failed'),
    ]) {
      calls.length = 0;
      respond((attempt) => {
        if (attempt > 1) return JavaCompileWorkspaceStatus.succeeded;
        if (incremental instanceof Error) throw incremental;
        return incremental;
      });
      assert.strictEqual(await buildJavaAuto('workspace', token), 0);
      assert.deepStrictEqual(calls, [
        ['java.workspace.compile', false, token],
        ['java.workspace.compile', true, token],
      ]);
    }
  });

  it('retries only the selected project and normalizes the final response', async () => {
    const token = { isCancellationRequested: false } as CancellationToken;
    const { failed, succeeded, withError, cancelled } = JavaCompileWorkspaceStatus;
    for (const [incremental, full, normalized] of [
      [withError, succeeded, 0],
      [failed, withError, withError],
      [withError, failed, 1],
      [withError, undefined, undefined],
      [undefined, cancelled, cancelled],
    ]) {
      calls.length = 0;
      respond((attempt) => (attempt === 1 ? incremental : full));
      assert.strictEqual(await buildJavaAuto(project, token), normalized);
      assert.deepStrictEqual(calls, [
        ['java.project.build', project, false, token],
        ['java.project.build', project, true, token],
      ]);
    }
  });

  it('honors token cancellation during either build attempt', async () => {
    for (const cancelAt of [1, 2]) {
      const token = { isCancellationRequested: false };
      calls.length = 0;
      respond((attempt) => {
        token.isCancellationRequested = attempt === cancelAt;
        return JavaCompileWorkspaceStatus.failed;
      });
      const result = await buildJavaAuto(project, token as CancellationToken);
      assert.strictEqual(result, JavaCompileWorkspaceStatus.cancelled);
      assert.strictEqual(calls.length, cancelAt);
    }
  });

  it('skips project builds cancelled before or during command readiness', async () => {
    const token = { isCancellationRequested: false };
    let checks = 0;
    vscode.commands.getCommands = async () => {
      checks++;
      token.isCancellationRequested = true;
      return [JavaLanguageServerCommands.BUILD_PROJECT];
    };
    respond(() => JavaCompileWorkspaceStatus.succeeded);

    const cancelled = JavaCompileWorkspaceStatus.cancelled;
    assert.strictEqual(await buildJavaAuto(project, token as CancellationToken), cancelled);
    assert.strictEqual(checks, 1);

    // Reusing the cancelled token must skip the readiness check entirely.
    assert.strictEqual(await buildJavaAuto(project, token as CancellationToken), cancelled);
    assert.strictEqual(checks, 1);
    assert.deepStrictEqual(calls, []);
  });

  it('keeps best-effort builds limited to the workspace when commands are unavailable', async () => {
    const utils = require('../core/utils') as typeof import('../core/utils');
    const original = utils.ensureJavaCommandsAvailable;
    const requested: string[][] = [];
    utils.ensureJavaCommandsAvailable = async (required = []) => {
      requested.push(required);
      return false;
    };
    respond(() => JavaCompileWorkspaceStatus.succeeded);
    try {
      assert.strictEqual(await buildJavaAuto(project), undefined);
      assert.deepStrictEqual(calls, []);
      assert.strictEqual(await buildJavaAuto('workspace'), 0);
      assert.deepStrictEqual(calls, [['java.workspace.compile', false]]);
      assert.deepStrictEqual(requested, [['java.project.build'], ['java.workspace.compile']]);
    } finally {
      utils.ensureJavaCommandsAvailable = original;
    }
  });

  it('never retries a cancelled project build or a cancelled language server request', async () => {
    for (const cancel of [
      () => JavaCompileWorkspaceStatus.cancelled,
      () => {
        throw Object.assign(new Error('cancelled'), { code: -32800 });
      },
    ]) {
      calls.length = 0;
      respond(cancel);
      assert.strictEqual(await buildJavaAuto(project), JavaCompileWorkspaceStatus.cancelled);
      assert.deepStrictEqual(calls, [['java.project.build', project, false]]);
    }
  });
});
