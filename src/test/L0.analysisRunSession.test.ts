import * as assert from 'assert';
import type { CancellationToken, Uri } from 'vscode';
import type {
  AnalysisProgressRunner,
  AnalysisSessionDependencies,
  RunFileAnalysisSessionArgs,
  RunWorkspaceAnalysisSessionArgs,
} from '../orchestration/analysisRunSession';
import {
  AnalysisRunCoordinator,
  type AnalysisRunLease,
} from '../orchestration/analysisRunCoordinator';
import type { AnalysisExecutionResult } from '../services/analysisService';
import type { Finding } from '../model/finding';
import type { ProjectResult } from '../services/projectResult';
import { JavaCompileWorkspaceStatus } from '../constants/commands';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const mock = installVscodeMock();
const { runFileAnalysisSession, runWorkspaceAnalysisSession } =
  require('../orchestration/analysisRunSession') as typeof import('../orchestration/analysisRunSession');

function createCurrentLease(token?: CancellationToken): AnalysisRunLease {
  return { token, isCurrent: () => true, cancel: () => undefined };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createFinding(file = '/workspace/src/Foo.java'): Finding {
  return {
    patternId: 'NP_NULL_ON_SOME_PATH',
    type: 'NP_NULL_ON_SOME_PATH',
    category: 'CORRECTNESS',
    message: 'Possible null pointer dereference',
    rank: 10,
    priority: '2',
    location: {
      fullPath: file,
      startLine: 7,
      endLine: 7,
    },
  };
}

function discoveredProjects(projectUris: string[], linkedRoots = new Map<string, string>()) {
  return { projectUris, linkedRoots, issues: [] };
}

function createBaseDependencies(
  vscode: ReturnType<typeof installVscodeMock>,
): AnalysisSessionDependencies {
  return {
    analyzeFileDetailed: async () => ({
      reportRuns: [{ projectUri: 'file:///workspace/src/Foo.java', findings: [] }],
      outcome: {
        findings: [],
        targetPath: '/workspace/src/Foo.java',
      },
      context: {
        resolutionIssues: [],
      },
    }),
    analyzeWorkspaceFromProjectsDetailed: async () => ({
      results: [],
      context: {
        resolutionIssues: [],
      },
    }),
    buildJavaAuto: async () => 0,
    getWorkspaceFolderUris: () => [vscode.Uri.file('/workspace') as unknown as Uri],
    getWorkspaceProjectDiscovery: async () => discoveredProjects([]),
    logger: {
      log: () => undefined,
      error: () => undefined,
    },
    now: () => 1100,
  };
}

function trackSourceChanges(events: string[]) {
  events.push('start');
  return { dispose: () => events.push('end') };
}

function createFileHarness() {
  const vscode = installVscodeMock();
  const calls: string[] = [];
  const tracking: string[] = [];
  const infos: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const shownResults: Parameters<RunFileAnalysisSessionArgs['tree']['showResults']>[] = [];
  const diagnosticUpdates: Parameters<
    RunFileAnalysisSessionArgs['diagnostics']['replaceForScope']
  >[] = [];

  return {
    tracking,
    calls,
    infos,
    warnings,
    errors,
    shownResults,
    diagnosticUpdates,
    args: {
      config: { getAnalysisSettings: () => ({}) } as any,
      tree: {
        showLoading: () => calls.push('loading'),
        showResults: (...args) => {
          shownResults.push(args);
          calls.push(`results:${args[0].length}`);
        },
        showAnalysisFailure: (message, code) => calls.push(`failure:${code ?? ''}:${message}`),
      },
      diagnostics: {
        trackSourceChanges: () => trackSourceChanges(tracking),
        prepareFolderScope: async (...args) => args[0],
        replaceForScope: (...args) => {
          tracking.push('publish');
          diagnosticUpdates.push(args);
          calls.push(`diagnostics:${args[1].length}`);
        },
        replaceAll: () => assert.fail('Unexpected workspace diagnostic refresh'),
        replaceProjects: () => calls.push('replaceProjects'),
        hasStandaloneDiagnosticsForEditedFiles: () =>
          assert.fail('Unexpected workspace diagnostic check'),
      },
      notifier: {
        info: (message) => infos.push(message),
        warn: (message) => warnings.push(message),
        error: (message) => errors.push(message),
      },
      selection: {
        kind: 'source',
        resource: vscode.Uri.file('/workspace/src/Foo.java') as unknown as Uri,
      },
      startedAtMs: 1000,
      lease: createCurrentLease(),
      dependencies: createBaseDependencies(vscode),
    } satisfies RunFileAnalysisSessionArgs,
  };
}

describe('analysisRunSession file analysis', () => {
  const projectSelection = {
    kind: 'project',
    resource: mock.Uri.file('/workspace/project-a') as unknown as Uri,
  } as const;

  beforeEach(() => {
    resetVscodeMock();
  });

  it('applies successful file analysis results and diagnostics', async () => {
    const { args, calls, infos, shownResults, diagnosticUpdates, tracking } = createFileHarness();
    const originalConfig = args.config;
    const uri = args.selection.resource;
    const finding = createFinding();
    let receivedConfig: unknown;
    let receivedSelection: unknown;
    let receivedToken: unknown;
    const token = { isCancellationRequested: false } as CancellationToken;
    args.lease = createCurrentLease(token);
    const deps = args.dependencies;
    deps.analyzeFileDetailed = async (actualConfig, actualSelection, actualToken) => {
      assert.deepStrictEqual(tracking, ['start']);
      receivedConfig = actualConfig;
      receivedSelection = actualSelection;
      receivedToken = actualToken;
      return {
        reportRuns: [
          {
            projectUri: uri.toString(),
            findings: [finding],
            nativeSarif: '{"version":"2.1.0","runs":[]}',
            baselineXml: '<BugCollection/>',
          },
        ],
        outcome: {
          findings: [finding],
          nativeSarif: '{"version":"2.1.0","runs":[]}',
          targetPath: uri.fsPath,
        },
        context: {
          resolutionIssues: [],
        },
      };
    };
    deps.now = () => 1125;
    deps.logger = {
      log: (message) => calls.push(`log:${message}`),
      error: () => undefined,
    };

    await runFileAnalysisSession(args);

    assert.deepStrictEqual(tracking, ['start', 'publish', 'end']);
    assert.strictEqual(receivedConfig, originalConfig);
    assert.strictEqual(receivedSelection, args.selection);
    assert.strictEqual(receivedToken, token);
    const [, resource, reports] = shownResults[0];
    assert.strictEqual(resource, uri);
    assert.ok(Array.isArray(reports));
    assert.deepStrictEqual(reports[0].findings, [finding]);
    assert.strictEqual(reports[0].baselineXml, '<BugCollection/>');
    assert.strictEqual(reports[0].nativeSarif, '{"version":"2.1.0","runs":[]}');
    assert.deepStrictEqual(diagnosticUpdates, [[{ kind: 'file', uri }, [finding]]]);
    assert.deepStrictEqual(calls, [
      'loading',
      'results:1',
      'diagnostics:1',
      'log:File analysis finished: elapsedMs=125, file=/workspace/src/Foo.java, findings=1',
    ]);
    assert.deepStrictEqual(infos, []);
  });

  it('uses diagnostic scope from detailed file analysis context', async () => {
    const vscode = installVscodeMock();
    const folderUri = vscode.Uri.file('/workspace/src') as unknown as Uri;
    const finding = createFinding('/workspace/src/Foo.java');
    const { args, calls, diagnosticUpdates } = createFileHarness();
    args.selection.resource = folderUri;
    const deps = args.dependencies;

    deps.analyzeFileDetailed = async () => ({
      reportRuns: [{ projectUri: folderUri.toString(), findings: [finding] }],
      outcome: {
        findings: [finding],
        targetPath: folderUri.fsPath,
      },
      context: {
        resolutionIssues: [],
        diagnosticScope: { kind: 'folder', uri: folderUri },
      },
    });

    await runFileAnalysisSession(args);

    assert.deepStrictEqual(calls, ['loading', 'results:1', 'diagnostics:1']);
    assert.deepStrictEqual(diagnosticUpdates, [[{ kind: 'folder', uri: folderUri }, [finding]]]);
  });

  it('renders warning-only file outcomes as successful empty results', async () => {
    const { args, calls, warnings, errors } = createFileHarness();
    const uri = args.selection.resource;
    const deps = args.dependencies;

    deps.analyzeFileDetailed = async () => ({
      reportRuns: [{ projectUri: uri.toString(), findings: [] }],
      outcome: {
        findings: [],
        targetPath: '/workspace/build/classes',
        warnings: [
          {
            code: 'PLUGIN_CLEANUP_FAILED',
            message: 'Could not delete plugin jar',
          },
        ],
      },
      context: {
        resolutionIssues: [],
      },
    });

    await runFileAnalysisSession(args);

    assert.deepStrictEqual(calls, ['loading', 'results:0', 'diagnostics:0']);
    assert.deepStrictEqual(warnings, [
      'SpotBugs analysis completed with warnings: [PLUGIN_CLEANUP_FAILED] Could not delete plugin jar',
    ]);
    assert.deepStrictEqual(errors, []);
  });

  it('builds the selected project and publishes usable results despite compilation errors', async () => {
    const { args, diagnosticUpdates } = createFileHarness();
    const token = { isCancellationRequested: false } as CancellationToken;
    args.lease = createCurrentLease(token);
    const builds: Parameters<AnalysisSessionDependencies['buildJavaAuto']>[] = [];
    args.dependencies.buildJavaAuto = async (...params) => {
      builds.push(params);
      return JavaCompileWorkspaceStatus.withError;
    };

    await runFileAnalysisSession({ ...args, selection: projectSelection });

    assert.deepStrictEqual(builds, [[projectSelection.resource, token]]);
    assert.strictEqual(diagnosticUpdates.length, 1);
  });

  it('stops before analysis and preserves diagnostics after a failed or unanswered build', async () => {
    for (const result of [1, undefined]) {
      const { args, calls, errors, tracking } = createFileHarness();
      args.dependencies.buildJavaAuto = async () => result;
      args.dependencies.analyzeFileDetailed = async () => assert.fail('Unexpected analysis');

      await runFileAnalysisSession({ ...args, selection: projectSelection });

      const message = 'SpotBugs analysis failed: The Java project build did not complete.';
      assert.deepStrictEqual(calls, ['loading', 'failure:ANALYSIS_FAILED:' + message]);
      assert.deepStrictEqual(errors, [message]);
      assert.deepStrictEqual(tracking, ['start', 'end']);
    }
  });

  it('stops before analysis after project build cancellation or reset', async () => {
    for (const [event, result] of [
      ['status', JavaCompileWorkspaceStatus.cancelled],
      ['token', 1],
      ['reset', 1],
      ['reset', 0],
    ] as const) {
      const { args, calls, errors, tracking } = createFileHarness();
      const token = { isCancellationRequested: false };
      const coordinator = new AnalysisRunCoordinator();
      args.lease = { ...coordinator.begin(), token: token as CancellationToken };
      const build = createDeferred<number>();
      args.dependencies.buildJavaAuto = () => build.promise;
      const analyze = args.dependencies.analyzeFileDetailed;
      args.dependencies.analyzeFileDetailed = async (...params) => {
        calls.push('analyze');
        return analyze(...params);
      };
      const pending = runFileAnalysisSession({ ...args, selection: projectSelection });
      if (event === 'reset') coordinator.invalidate();
      if (event === 'token') token.isCancellationRequested = true;
      build.resolve(result);
      await pending;

      assert.deepStrictEqual(
        calls,
        event === 'reset'
          ? ['loading']
          : ['loading', 'failure:ANALYSIS_CANCELLED:Analysis cancelled'],
      );
      assert.deepStrictEqual(errors, []);
      assert.deepStrictEqual(tracking, ['start', 'end']);
    }
  });

  it('preserves diagnostics on folder source lookup failure but refreshes on a valid miss', async () => {
    const uri = mock.Uri.file('/workspace/bin') as unknown as Uri;
    const finding = createFinding();
    finding.location = { realSourcePath: 'Foo.java', sourceResolution: 'unresolved' };

    for (const kind of ['returned-files', 'folder'] as const) {
      const { args, shownResults, diagnosticUpdates } = createFileHarness();
      const diagnosticScope = { kind, uri };
      const selection = { kind: 'source' as const, resource: uri };
      const result: AnalysisExecutionResult = {
        outcome: { findings: [finding], folderSourceLookupFailed: true },
        reportRuns: [{ projectUri: uri.toString(), findings: [finding] }],
        context: { resolutionIssues: [], diagnosticScope },
      };
      args.dependencies.analyzeFileDetailed = async () => result;

      await runFileAnalysisSession({ ...args, selection });
      assert.strictEqual(shownResults.length, 1);
      assert.deepStrictEqual(shownResults[0], [[finding], uri, result.reportRuns]);
      assert.strictEqual(diagnosticUpdates.length, 0);

      result.outcome = { findings: [finding] };
      await runFileAnalysisSession({ ...args, selection });
      assert.deepStrictEqual(diagnosticUpdates, [[diagnosticScope, [finding]]]);
    }
  });

  it('shows incomplete project findings without replacing existing diagnostics', async () => {
    const { args, calls, shownResults } = createFileHarness();
    const finding = createFinding();
    args.dependencies.analyzeFileDetailed = async () => ({
      outcome: {
        findings: [finding],
        warnings: [{ code: 'ANALYSIS_INCOMPLETE', message: 'Missing class' }],
      },
      reportRuns: [],
      context: { resolutionIssues: [] },
    });

    await runFileAnalysisSession({ ...args, selection: projectSelection });

    assert.deepStrictEqual(calls, ['loading', 'results:1']);
    assert.deepStrictEqual(shownResults[0][0], [finding]);
  });

  it('renders file analysis failures without updating diagnostics', async () => {
    const { args, calls, errors } = createFileHarness();
    const uri = args.selection.resource;
    const deps = args.dependencies;
    deps.now = () => 1125;
    deps.logger = {
      log: (message) => calls.push(`log:${message}`),
      error: () => undefined,
    };
    deps.analyzeFileDetailed = async () => ({
      reportRuns: [{ projectUri: uri.toString(), findings: [], analysisStatus: 'failed' }],
      outcome: {
        findings: [],
        targetPath: uri.fsPath,
        failure: {
          kind: 'analysis-error',
          level: 'error',
          code: 'ANALYSIS_FAILED',
          message: 'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
        },
      },
      context: {
        resolutionIssues: [],
      },
    });

    await runFileAnalysisSession(args);

    assert.deepStrictEqual(calls, [
      'loading',
      'failure:ANALYSIS_FAILED:SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
      'log:File analysis finished: elapsedMs=125, file=/workspace/src/Foo.java, findings=0',
    ]);
    assert.deepStrictEqual(errors, ['SpotBugs analysis failed: [ANALYSIS_FAILED] boom']);

    const cancelled = await deps.analyzeFileDetailed(args.config, args.selection);
    cancelled.outcome.failure!.code = 'ANALYSIS_CANCELLED';
    deps.analyzeFileDetailed = async () => cancelled;
    installVscodeMock().l10n.t = (message: string) =>
      message === 'Analysis cancelled' ? '분석이 취소되었습니다.' : message;
    calls.length = errors.length = 0;
    await runFileAnalysisSession(args);
    assert.strictEqual(calls[1], 'failure:ANALYSIS_CANCELLED:분석이 취소되었습니다.');
    assert.deepStrictEqual(errors, ['분석이 취소되었습니다.']);
  });

  it('renders unexpected file analysis exceptions as failure state', async () => {
    const { args, calls, errors } = createFileHarness();
    const loggedErrors: string[] = [];
    const deps = args.dependencies;
    deps.analyzeFileDetailed = async () => {
      throw new Error('transport boom');
    };
    deps.logger = {
      log: () => undefined,
      error: (message) => loggedErrors.push(message),
    };

    await runFileAnalysisSession(args);

    assert.deepStrictEqual(calls, [
      'loading',
      'failure:ANALYSIS_FAILED:SpotBugs analysis failed: transport boom',
    ]);
    assert.deepStrictEqual(errors, ['SpotBugs analysis failed: transport boom']);
    assert.deepStrictEqual(loggedErrors, ['An error occurred during SpotBugs analysis']);
  });

  it('guards the tree and diagnostics while folder cleanup is pending', async () => {
    for (const action of ['cancel', 'reset', 'supersede', 'finish']) {
      const { args, calls, tracking, diagnosticUpdates } = createFileHarness();
      const coordinator = new AnalysisRunCoordinator();
      const token = { isCancellationRequested: false };
      args.lease = { ...coordinator.begin(), token: token as CancellationToken };
      const uri = mock.Uri.file('/app/src') as unknown as Uri;
      args.selection.resource = uri;
      const scope = {
        kind: 'folder' as const,
        uri,
        folderOwner: { folder: uri, realFolder: uri.fsPath, outputRoot: '/app/bin', roots: [] },
      };
      args.dependencies.analyzeFileDetailed = async () => ({
        reportRuns: [],
        outcome: { findings: [], targetPath: uri.fsPath },
        context: { resolutionIssues: [], diagnosticScope: scope },
      });
      const started = createDeferred<void>();
      const pending = createDeferred<void>();
      const prepared = { ...scope };
      args.diagnostics.prepareFolderScope = async (input, findings, receivedToken) => {
        started.resolve();
        assert.strictEqual(input, scope);
        assert.deepStrictEqual(findings, []);
        assert.strictEqual(receivedToken, token);
        await pending.promise;
        return prepared;
      };
      const run = runFileAnalysisSession(args);
      await started.promise;
      assert.deepStrictEqual(calls, ['loading']);
      if (action === 'cancel') token.isCancellationRequested = true;
      if (action === 'reset') coordinator.invalidate();
      if (action === 'supersede') coordinator.begin();
      pending.resolve();
      await run;
      if (action === 'finish') {
        assert.strictEqual(diagnosticUpdates[0][0], prepared);
        assert.deepStrictEqual(tracking, ['start', 'publish', 'end']);
      } else {
        assert.deepStrictEqual(tracking, ['start', 'end']);
        assert.deepStrictEqual(
          calls,
          action === 'cancel'
            ? ['loading', 'failure:ANALYSIS_CANCELLED:Analysis cancelled']
            : ['loading'],
        );
      }
    }
  });

  it('does not apply a file result after a newer run begins', async () => {
    const { args, calls, infos, warnings, errors } = createFileHarness();
    const uri = args.selection.resource;
    const result = createDeferred<AnalysisExecutionResult>();
    const coordinator = new AnalysisRunCoordinator();
    const deps = args.dependencies;
    deps.analyzeFileDetailed = async () => result.promise;

    args.lease = coordinator.begin();
    const run = runFileAnalysisSession(args);
    coordinator.begin();
    result.resolve({
      reportRuns: [{ projectUri: uri.toString(), findings: [createFinding(uri.fsPath)] }],
      outcome: {
        findings: [createFinding(uri.fsPath)],
        targetPath: uri.fsPath,
      },
      context: { resolutionIssues: [] },
    });
    await run;

    assert.deepStrictEqual(calls, ['loading']);
    assert.deepStrictEqual([...infos, ...warnings, ...errors], []);
  });

  it('does not render a stale exception after its lease is invalidated', async () => {
    const { args, calls, infos, warnings, errors, tracking } = createFileHarness();
    const result = createDeferred<AnalysisExecutionResult>();
    const coordinator = new AnalysisRunCoordinator();
    const deps = args.dependencies;
    deps.analyzeFileDetailed = async () => result.promise;

    args.lease = coordinator.begin();
    const run = runFileAnalysisSession(args);

    coordinator.invalidate();
    result.reject(new Error('late failure'));
    await run;
    assert.deepStrictEqual(tracking, ['start', 'end']);

    assert.deepStrictEqual(calls, ['loading']);
    assert.deepStrictEqual([...infos, ...warnings, ...errors], []);
  });
});

function createWorkspaceHarness(overrides: Partial<AnalysisSessionDependencies> = {}) {
  const vscode = installVscodeMock();
  const calls: string[] = [];
  const tracking: string[] = [];
  const infos: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const progressMessages: string[] = [];
  const workspaceResults: ProjectResult[][] = [];
  const partialUpdates: ProjectResult[][] = [];
  const partialRoots: ReadonlyMap<string, string>[] = [];
  const workspaceResultUris: string[][] = [];
  const token = { isCancellationRequested: false } as any;
  const dependencies = {
    ...createBaseDependencies(vscode),
    ...overrides,
  };
  const runWithProgress: AnalysisProgressRunner = async (task) =>
    task(
      {
        report: (value: { message?: string; increment?: number }) =>
          progressMessages.push(value.message ?? ''),
      },
      token,
    );

  return {
    tracking,
    calls,
    infos,
    warnings,
    errors,
    progressMessages,
    workspaceResults,
    partialUpdates,
    partialRoots,
    workspaceResultUris,
    token,
    args: {
      config: { getAnalysisSettings: () => ({}) } as any,
      tree: {
        showAnalysisFailure: (message: string, code?: string) =>
          calls.push(`failure:${code ?? ''}:${message}`),
        showWorkspaceProgress: (projectUris: string[]) =>
          calls.push(`progress:${projectUris.length}`),
        markProjectRunning: (index) => calls.push(`running:${index}`),
        updateProjectResult: (index, result) =>
          calls.push(`result:${index}:${result.error ?? result.findings.length}`),
        showWorkspaceCancelled: () => calls.push('cancelled'),
        showWorkspaceResults: (projectResults, folderUris) => {
          workspaceResults.push(projectResults);
          workspaceResultUris.push(folderUris.map((uri) => uri.toString()));
          calls.push(`workspaceResults:${projectResults.length}`);
        },
      },
      diagnostics: {
        trackSourceChanges: () => trackSourceChanges(tracking),
        prepareFolderScope: async () => assert.fail('Unexpected folder cleanup'),
        replaceForScope: () => assert.fail('Workspace analysis must update diagnostics by project'),
        replaceAll: (projects, _folders, _linkedRoots): boolean => {
          tracking.push('publish');
          assert.deepStrictEqual(projects, workspaceResults.at(-1));
          calls.push(`replaceAll:${projects.flatMap((project) => project.findings).length}`);
          return false;
        },
        hasStandaloneDiagnosticsForEditedFiles: (): boolean => false,
        replaceProjects: (projects, roots) => {
          partialRoots.push(roots);
          tracking.push('publish');
          partialUpdates.push(projects);
          calls.push('replaceProjects');
        },
      },
      notifier: {
        info: (message: string) => infos.push(message),
        warn: (message: string) => warnings.push(message),
        error: (message: string) => errors.push(message),
      },
      runWithProgress,
      lease: createCurrentLease(),
      dependencies,
    } satisfies RunWorkspaceAnalysisSessionArgs,
  };
}

describe('analysisRunSession workspace analysis', () => {
  it('stops before discovery when the workspace build is cancelled', async () => {
    let receivedToken: unknown;
    let discoveryCalled = false;
    let analysisCalled = false;
    const harness = createWorkspaceHarness({
      buildJavaAuto: async (target, token) => {
        assert.strictEqual(target, 'workspace');
        receivedToken = token;
        return JavaCompileWorkspaceStatus.cancelled;
      },
      getWorkspaceProjectDiscovery: async () => {
        discoveryCalled = true;
        return discoveredProjects([]);
      },
      analyzeWorkspaceFromProjectsDetailed: async () => {
        analysisCalled = true;
        return { results: [], context: { resolutionIssues: [] } };
      },
    });

    await runWorkspaceAnalysisSession(harness.args);

    assert.strictEqual(receivedToken, harness.token);
    assert.deepStrictEqual(harness.tracking, ['start', 'end']);
    assert.strictEqual(discoveryCalled, false);
    assert.strictEqual(analysisCalled, false);
    assert.deepStrictEqual(harness.calls, ['cancelled']);
  });

  it('applies all-success workspace results and replaces diagnostics once', async () => {
    const finding = createFinding('/workspace/project-a/src/Foo.java');
    const harness = createWorkspaceHarness({
      getWorkspaceProjectDiscovery: async () => discoveredProjects(['file:///workspace/project-a']),
      analyzeWorkspaceFromProjectsDetailed: async (_config, _workspace, projectUris, notify) => {
        notify?.onStart?.(0, { uri: projectUris[0], current: 1, total: 1 });
        const project = { projectUri: projectUris[0], findings: [finding] };
        notify?.onResult?.(0, project);
        return {
          results: [project],
          context: {
            resolutionIssues: [],
          },
        };
      },
    });

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.tracking, ['start', 'publish', 'end']);
    assert.deepStrictEqual(harness.progressMessages, [
      'Building Java workspace...',
      '1/1 file:///workspace/project-a',
    ]);
    assert.deepStrictEqual(harness.calls, [
      'progress:1',
      'running:0',
      'result:0:1',
      'workspaceResults:1',
      'replaceAll:1',
    ]);
    assert.deepStrictEqual(harness.infos, ['SpotBugs: Workspace analysis completed. Findings: 1.']);
    assert.deepStrictEqual(harness.workspaceResultUris, [['file:///workspace']]);
  });

  it('ignores stale workspace callbacks and final state after invalidation', async () => {
    const coordinator = new AnalysisRunCoordinator();
    const projectUri = 'file:///workspace/project-a';
    const harness = createWorkspaceHarness({
      analyzeWorkspaceFromProjectsDetailed: async (_config, _workspace, _projectUris, notify) => {
        coordinator.invalidate();
        notify?.onStart?.(0, { uri: projectUri, current: 1, total: 1 });
        notify?.onResult?.(0, { projectUri, findings: [], error: 'late failure' });
        return {
          results: [],
          cancelled: true,
          context: { resolutionIssues: [] },
        };
      },
    });
    harness.args.lease = coordinator.begin();

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.progressMessages, ['Building Java workspace...']);
    assert.deepStrictEqual(harness.calls, ['progress:0']);
    assert.deepStrictEqual(harness.infos, []);
    assert.deepStrictEqual(harness.warnings, []);
    assert.deepStrictEqual(harness.errors, []);
  });

  it('renders warning-only workspace results without adding tree-visible warning state', async () => {
    const projectResult: ProjectResult = {
      projectUri: 'file:///workspace/project-a',
      findings: [],
    };
    const harness = createWorkspaceHarness({
      getWorkspaceProjectDiscovery: async () => discoveredProjects(['file:///workspace/project-a']),
      analyzeWorkspaceFromProjectsDetailed: async (_config, _workspace, projectUris, notify) => {
        notify?.onStart?.(0, { uri: projectUris[0], current: 1, total: 1 });
        notify?.onResult?.(0, projectResult);
        return {
          results: [projectResult],
          context: {
            resolutionIssues: [],
            projectWarnings: [
              {
                projectUri: projectUris[0],
                warning: {
                  code: 'PLUGIN_CLEANUP_FAILED',
                  message: 'Could not delete plugin jar',
                },
              },
            ],
          },
        };
      },
    });

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.calls, [
      'progress:1',
      'running:0',
      'result:0:0',
      'workspaceResults:1',
      'replaceAll:0',
    ]);
    assert.deepStrictEqual(harness.workspaceResults, [[projectResult]]);
    assert.deepStrictEqual(harness.warnings, [
      'SpotBugs: Workspace analysis completed - No issues found. Projects with warnings: 1. See the SpotBugs output for details.',
    ]);
    assert.deepStrictEqual(harness.errors, []);
  });

  it('renders workspace results only after the progress callback resolves', async () => {
    const finding = createFinding('/workspace/project-a/src/Foo.java');
    const harness = createWorkspaceHarness({
      getWorkspaceProjectDiscovery: async () => discoveredProjects(['file:///workspace/project-a']),
      analyzeWorkspaceFromProjectsDetailed: async (_config, _workspace, projectUris) => ({
        results: [
          {
            projectUri: projectUris[0],
            findings: [finding],
          },
        ],
        context: {
          resolutionIssues: [],
        },
      }),
    });
    harness.args.runWithProgress = async (task) => {
      harness.calls.push('progress:start');
      await task(
        {
          report: (value: { message?: string; increment?: number }) =>
            harness.progressMessages.push(value.message ?? ''),
        },
        harness.token,
      );
      harness.calls.push('progress:end');
    };
    harness.args.notifier.info = (message: string) => harness.calls.push(`info:${message}`);

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.calls, [
      'progress:start',
      'progress:1',
      'progress:end',
      'workspaceResults:1',
      'replaceAll:1',
      'info:SpotBugs: Workspace analysis completed. Findings: 1.',
    ]);
  });

  it('keeps the original report scope but refreshes diagnostics against the current folders', async () => {
    const vscode = installVscodeMock();
    const initialFolderUris = [
      vscode.Uri.file('/workspace'),
      vscode.Uri.file('/other'),
    ] as unknown as readonly Uri[];
    const linkedRoots = new Map([
      ['/workspace', '/real'],
      ['/other', '/removed'],
    ]);
    let currentFolderUris = initialFolderUris;
    let discoveryInput: readonly Uri[] | undefined;
    const projectUris = ['file:///workspace/project-a'];
    let receivedConfig: unknown;
    let receivedWorkspace: unknown;
    let receivedProjectUris: unknown;
    let receivedToken: unknown;
    const harness = createWorkspaceHarness({
      getWorkspaceFolderUris: () => currentFolderUris,
      getWorkspaceProjectDiscovery: async (uris) => {
        discoveryInput = uris;
        currentFolderUris = [initialFolderUris[0]];
        return discoveredProjects(projectUris, linkedRoots);
      },
      analyzeWorkspaceFromProjectsDetailed: async (
        config,
        workspace,
        backendProjectUris,
        _notify,
        token,
      ) => {
        receivedConfig = config;
        receivedWorkspace = workspace;
        receivedProjectUris = backendProjectUris;
        receivedToken = token;
        return {
          results: [{ projectUri: projectUris[0], findings: [] }],
          context: {
            resolutionIssues: [],
          },
        };
      },
    });
    harness.args.diagnostics.replaceAll = (_, folders, roots) => {
      assert.deepStrictEqual(roots, linkedRoots);
      assert.deepStrictEqual(folders, [initialFolderUris[0]]);
      return true;
    };

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.infos, [
      'SpotBugs: Workspace analysis completed - No issues found in analyzed projects. Problems still shows earlier diagnostics for projects that were not analyzed.',
    ]);
    assert.strictEqual(receivedConfig, harness.args.config);
    assert.deepStrictEqual(discoveryInput, initialFolderUris);
    assert.strictEqual(receivedWorkspace, initialFolderUris[0]);
    assert.deepStrictEqual(harness.workspaceResultUris, [
      initialFolderUris.map((uri) => uri.toString()),
    ]);
    assert.strictEqual(receivedProjectUris, projectUris);
    assert.strictEqual(receivedToken, harness.token);
  });

  it('logs and continues when workspace build returns non-zero', async () => {
    const logMessages: string[] = [];
    const harness = createWorkspaceHarness({
      buildJavaAuto: async () => 1,
      logger: {
        log: (message) => logMessages.push(message),
        error: () => undefined,
      },
      getWorkspaceProjectDiscovery: async () => discoveredProjects(['file:///workspace/project-a']),
      analyzeWorkspaceFromProjectsDetailed: async () => ({
        results: [
          {
            projectUri: 'file:///workspace/project-a',
            findings: [],
          },
        ],
        context: {
          resolutionIssues: [],
        },
      }),
    });

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(logMessages, [
      'Java workspace build returned non-zero (1). Proceeding with best-effort analysis...',
    ]);
    assert.deepStrictEqual(harness.calls, ['progress:1', 'workspaceResults:1', 'replaceAll:0']);
  });

  it('preserves diagnostics when all workspace projects fail', async () => {
    const harness = createWorkspaceHarness({
      getWorkspaceProjectDiscovery: async () =>
        discoveredProjects(['file:///workspace/project-a', 'file:///workspace/project-b']),
      analyzeWorkspaceFromProjectsDetailed: async () => ({
        results: [
          {
            projectUri: 'file:///workspace/project-a',
            findings: [],
            error: 'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
            errorCode: 'ANALYSIS_FAILED',
          },
          {
            projectUri: 'file:///workspace/project-b',
            findings: [],
            error: 'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
            errorCode: 'ANALYSIS_FAILED',
          },
        ],
        context: {
          resolutionIssues: [],
        },
      }),
    });

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.calls, ['progress:2', 'workspaceResults:2']);
    assert.deepStrictEqual(harness.errors, [
      'SpotBugs: Workspace analysis failed. Failed projects: 2. See the SpotBugs view for project errors.',
    ]);
  });

  it('preserves diagnostics when workspace projects are skipped for no class targets', async () => {
    const harness = createWorkspaceHarness({
      getWorkspaceProjectDiscovery: async () => discoveredProjects(['file:///workspace/project-a']),
      analyzeWorkspaceFromProjectsDetailed: async () => ({
        results: [
          {
            projectUri: 'file:///workspace/project-a',
            findings: [],
            error:
              'SpotBugs could not find compiled classes to analyze. Run a manual build, then try again.',
            errorCode: 'no-class-targets',
          },
        ],
        context: {
          resolutionIssues: [],
        },
      }),
    });

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.calls, ['progress:1', 'workspaceResults:1']);
    assert.deepStrictEqual(harness.workspaceResults, [
      [
        {
          projectUri: 'file:///workspace/project-a',
          findings: [],
          error:
            'SpotBugs could not find compiled classes to analyze. Run a manual build, then try again.',
          errorCode: 'no-class-targets',
        },
      ],
    ]);
    assert.deepStrictEqual(harness.warnings, [
      'SpotBugs could not find compiled classes to analyze. Run a manual build, then try again.',
    ]);
  });

  it('refreshes only successful projects, including those with no findings, after a partial failure', async () => {
    const complete = { projectUri: 'file:///workspace/project-b', findings: [] };
    const linkedRoots = new Map([['/workspace', '/real']]);
    const harness = createWorkspaceHarness({
      getWorkspaceProjectDiscovery: async () =>
        discoveredProjects(['file:///workspace/project-a', complete.projectUri], linkedRoots),
      analyzeWorkspaceFromProjectsDetailed: async (_config, _workspace, projectUris, notify) => {
        const failed = {
          projectUri: projectUris[0],
          findings: [],
          error: 'SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
          errorCode: 'ANALYSIS_FAILED',
        };
        notify?.onStart?.(0, { uri: failed.projectUri, current: 1, total: 2 });
        notify?.onResult?.(0, failed);
        notify?.onStart?.(1, { uri: complete.projectUri, current: 2, total: 2 });
        notify?.onResult?.(1, complete);
        return {
          results: [failed, complete],
          context: {
            resolutionIssues: [],
          },
        };
      },
    });

    harness.args.diagnostics.hasStandaloneDiagnosticsForEditedFiles = () => {
      assert.strictEqual(harness.partialUpdates.length, 1);
      return true;
    };
    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.tracking, ['start', 'publish', 'end']);
    assert.deepStrictEqual(harness.partialUpdates, [[complete]]);
    assert.deepStrictEqual(harness.partialRoots, [linkedRoots]);
    assert.deepStrictEqual(harness.calls, [
      'progress:2',
      'running:0',
      'result:0:SpotBugs analysis failed: [ANALYSIS_FAILED] boom',
      'running:1',
      'result:1:0',
      'workspaceResults:2',
      'replaceProjects',
    ]);
    assert.deepStrictEqual(harness.warnings, [
      'SpotBugs: Analysis completed. Failed projects: 1. Successful projects produced no findings. Earlier diagnostics remain in Problems. Reanalyze the original files, folders, or artifacts to refresh them.',
    ]);
  });

  it('publishes successful findings when another project is skipped without an error message', async () => {
    const project = { projectUri: 'file:///workspace/a', findings: [createFinding()] };
    const skipped = {
      projectUri: 'file:///workspace/b',
      findings: [],
      errorCode: 'no-class-targets',
    };
    const harness = createWorkspaceHarness({
      getWorkspaceProjectDiscovery: async () =>
        discoveredProjects([project.projectUri, skipped.projectUri]),
      analyzeWorkspaceFromProjectsDetailed: async () => ({
        results: [project, skipped],
        context: { resolutionIssues: [] },
      }),
    });

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.workspaceResults, [[project, skipped]]);
    assert.deepStrictEqual(harness.partialUpdates, [[project]]);
    assert.deepStrictEqual(harness.warnings, [
      'Skipped 1 of 2 projects because no compiled classes were found. Run a manual build, then try again.',
    ]);
    assert.deepStrictEqual(harness.calls, ['progress:2', 'workspaceResults:2', 'replaceProjects']);
  });

  it('preserves diagnostics when any result for the same project is incomplete', async () => {
    const linkedRoots = new Map([['/linked', '/workspace']]);
    const complete = {
      projectUri: 'file:///workspace/a',
      findings: [createFinding('/workspace/a/A.java')],
    };
    const incomplete = {
      projectUri: 'file:///workspace/b',
      findings: [createFinding('/workspace/b/B.java')],
      analysisIncomplete: true,
    };
    const empty = { projectUri: 'file:///workspace/c', findings: [], analysisIncomplete: true };
    const sameProject = { projectUri: incomplete.projectUri, findings: [] };
    const linkedProject = { projectUri: 'file:///linked/b', findings: [] };
    const failed = { projectUri: complete.projectUri, findings: [], error: 'Build failed' };
    const skipped = {
      projectUri: complete.projectUri,
      findings: [],
      errorCode: 'no-class-targets',
    };

    for (const { results, expectedUpdates, expectedCalls } of [
      {
        results: [complete, incomplete, empty],
        expectedUpdates: [[complete]],
        expectedCalls: ['progress:3', 'workspaceResults:3', 'replaceProjects'],
      },
      {
        results: [incomplete, empty],
        expectedUpdates: [],
        expectedCalls: ['progress:2', 'workspaceResults:2'],
      },
      {
        results: [sameProject, incomplete, complete, failed, skipped],
        expectedUpdates: [[complete]],
        expectedCalls: ['progress:5', 'workspaceResults:5', 'replaceProjects'],
      },
      {
        results: [incomplete, sameProject],
        expectedUpdates: [],
        expectedCalls: ['progress:2', 'workspaceResults:2'],
      },
      {
        results: [incomplete, linkedProject, complete],
        expectedUpdates: [[complete]],
        expectedCalls: ['progress:3', 'workspaceResults:3', 'replaceProjects'],
      },
      {
        results: [sameProject, { ...linkedProject, analysisIncomplete: true }],
        expectedUpdates: [],
        expectedCalls: ['progress:2', 'workspaceResults:2'],
      },
    ]) {
      const harness = createWorkspaceHarness({
        getWorkspaceProjectDiscovery: async () =>
          discoveredProjects(
            results.map((project) => project.projectUri),
            linkedRoots,
          ),
        analyzeWorkspaceFromProjectsDetailed: async (_config, _workspace, _uris, notify) => {
          results.forEach((project, index) => notify?.onResult?.(index, project));
          return { results, context: { resolutionIssues: [] } };
        },
      });
      const reported: [number, ProjectResult][] = [];
      harness.args.tree.updateProjectResult = (index, project) => reported.push([index, project]);

      await runWorkspaceAnalysisSession(harness.args);

      assert.deepStrictEqual(
        reported,
        results.map((project, index) => [index, project]),
      );
      assert.deepStrictEqual(harness.workspaceResults, [results]);
      assert.deepStrictEqual(harness.partialUpdates, expectedUpdates);
      assert.deepStrictEqual(harness.calls, expectedCalls);
    }
  });

  for (const scenario of [
    {
      name: 'service cancellation flag',
      tokenCancelled: false,
      expectedCalls: ['progress:1', 'cancelled'],
      result: {
        results: [],
        cancelled: true,
        context: {
          resolutionIssues: [],
        },
      },
    },
    {
      name: 'VS Code token cancellation',
      tokenCancelled: true,
      expectedCalls: ['cancelled'],
      result: {
        results: [],
        cancelled: false,
        context: {
          resolutionIssues: [],
        },
      },
    },
    {
      name: 'backend cancellation envelope',
      tokenCancelled: false,
      expectedCalls: ['progress:1', 'cancelled'],
      result: {
        results: [
          {
            projectUri: 'file:///workspace/project-a',
            findings: [],
            error: 'SpotBugs analysis failed: [ANALYSIS_CANCELLED] Command cancelled',
            errorCode: 'ANALYSIS_CANCELLED',
          },
        ],
        cancelled: false,
        context: {
          resolutionIssues: [],
        },
      },
    },
  ]) {
    it(`clears workspace progress tree state on ${scenario.name}`, async () => {
      const harness = createWorkspaceHarness({
        getWorkspaceProjectDiscovery: async () =>
          discoveredProjects(['file:///workspace/project-a']),
        analyzeWorkspaceFromProjectsDetailed: async () => scenario.result,
      });
      harness.token.isCancellationRequested = scenario.tokenCancelled;

      await runWorkspaceAnalysisSession(harness.args);

      assert.deepStrictEqual(harness.calls, scenario.expectedCalls);
      assert.deepStrictEqual(harness.errors, []);
    });
  }

  it('renders cancellation when project discovery is interrupted', async () => {
    const harness = createWorkspaceHarness({
      getWorkspaceProjectDiscovery: async () => {
        harness.token.isCancellationRequested = true;
        throw new Error('cancelled');
      },
    });

    await runWorkspaceAnalysisSession(harness.args);

    assert.deepStrictEqual(harness.calls, ['cancelled']);
    assert.deepStrictEqual(harness.errors, []);
  });

  for (const [stage, dependency, message, prefix, loggedPrefix] of [
    ['discovery', 'getWorkspaceProjectDiscovery', 'discovery boom', [], []],
    ['build', 'buildJavaAuto', 'build boom', [], []],
    ['backend', 'analyzeWorkspaceFromProjectsDetailed', 'backend boom', ['progress:1'], []],
    [
      'missing workspace',
      'getWorkspaceFolderUris',
      'No workspace folder found.',
      [],
      ['No workspace folder found.'],
    ],
  ] as const) {
    it(`renders ${stage} failure with exact messages and preserves diagnostics`, async () => {
      const loggedErrors: string[] = [];
      const fail = async () => {
        throw new Error(message);
      };
      const harness = createWorkspaceHarness({
        getWorkspaceProjectDiscovery: async () =>
          discoveredProjects(['file:///workspace/project-a']),
        [dependency]: dependency === 'getWorkspaceFolderUris' ? () => [] : fail,
        logger: { log: () => undefined, error: (text) => loggedErrors.push(text) },
      });

      await runWorkspaceAnalysisSession(harness.args);

      assert.deepStrictEqual(harness.calls, [
        ...prefix,
        `failure:WORKSPACE_ANALYSIS_FAILED:SpotBugs workspace analysis failed: ${message}`,
      ]);
      assert.deepStrictEqual(harness.errors, [`SpotBugs: Workspace analysis failed - ${message}`]);
      assert.deepStrictEqual(loggedErrors, [
        ...loggedPrefix,
        'An error occurred during workspace analysis',
      ]);
    });
  }
});
