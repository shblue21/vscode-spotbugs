import * as assert from 'assert';
import type { Uri } from 'vscode';
import { JavaCompileWorkspaceStatus } from '../constants/commands';
import { AnalysisRunCoordinator } from '../orchestration/analysisRunCoordinator';
import type {
  RunFileAnalysisSessionArgs,
  RunWorkspaceAnalysisSessionArgs,
} from '../orchestration/analysisRunSession';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const mock = installVscodeMock();

function commandArgs(coordinator: AnalysisRunCoordinator) {
  return {
    config: { getAnalysisSettings: () => ({}) } as any,
    tree: createNoopTree(),
    diagnostics: createNoopDiagnostics(),
    inspector: { clear: () => undefined },
    coordinator,
  };
}

function createNoopTree() {
  return {
    showLoading: () => undefined,
    showResults: () => undefined,
    showAnalysisFailure: () => undefined,
    showWorkspaceProgress: () => undefined,
    markProjectRunning: () => undefined,
    updateProjectResult: () => undefined,
    showWorkspaceCancelled: () => undefined,
    showWorkspaceResults: () => undefined,
  } as any;
}

function createNoopDiagnostics() {
  return {
    trackSourceChanges: () => ({ dispose: () => undefined }),
    replaceForScope: () => undefined,
    replaceAll: () => undefined,
    replaceProjects: () => undefined,
    hasStandaloneDiagnosticsForEditedFiles: () => false,
  } as any;
}

function captureFileAnalysisSessions(): {
  delegated: RunFileAnalysisSessionArgs[];
  restore: () => void;
} {
  const session =
    require('../orchestration/analysisRunSession') as typeof import('../orchestration/analysisRunSession');
  const original = session.runFileAnalysisSession;
  const delegated: RunFileAnalysisSessionArgs[] = [];
  session.runFileAnalysisSession = async (args) => {
    delegated.push(args);
  };
  return {
    delegated,
    restore: () => {
      session.runFileAnalysisSession = original;
    },
  };
}

describe('analysisRunner', () => {
  beforeEach(() => {
    resetVscodeMock();
  });

  for (const pendingStage of ['lookup', 'picker'] as const) {
    it(`does not let a delayed project ${pendingStage} supersede a newer source run`, async () => {
      const discovery =
        require('../workspace/projectDiscovery') as typeof import('../workspace/projectDiscovery');
      const originalLookup = discovery.getProjectRootPaths;
      let release!: (value: any) => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pending = new Promise<any>((resolve) => {
        release = resolve;
      });
      const vscode = resetVscodeMock({
        window: {
          showQuickPick: (async () => {
            entered();
            return pending;
          }) as any,
        } as any,
      });
      discovery.getProjectRootPaths = async () => {
        if (pendingStage === 'lookup') {
          entered();
          return pending;
        }
        return ['/project'];
      };
      const { delegated, restore } = captureFileAnalysisSessions();
      const coordinator = new AnalysisRunCoordinator();
      const { analyzeResource } = await import('../commands/analysis');
      const args = commandArgs(coordinator);
      vscode.workspace.fs.stat = async () => ({ type: vscode.FileType.File });
      try {
        const project = analyzeResource({
          ...args,
          uri: vscode.Uri.file(
            pendingStage === 'lookup' ? '/project/A.java' : '/outside/A.java',
          ) as any,
          kind: 'project',
        });
        await ready;
        await analyzeResource({
          ...args,
          uri: vscode.Uri.file('/project/B.java') as any,
          kind: 'source',
        });
        const newer = delegated[0];
        release(pendingStage === 'lookup' ? ['/project'] : { uri: vscode.Uri.file('/project') });
        await project;
        assert.strictEqual(delegated.length, 1);
        assert.strictEqual(newer.selection.kind, 'source');
        assert.strictEqual(newer.lease.isCurrent(), true);
      } finally {
        release(undefined);
        discovery.getProjectRootPaths = originalLookup;
        restore();
        coordinator.dispose();
      }
    });
  }

  for (const superseded of [false, true]) {
    it(`dismisses the project picker ${superseded ? 'without changing a newer analysis' : 'and clears the cancelled analysis loading state'}`, async () => {
      const discovery =
        require('../workspace/projectDiscovery') as typeof import('../workspace/projectDiscovery');
      const service =
        require('../services/analysisService') as typeof import('../services/analysisService');
      const { analyzeResource } = await import('../commands/analysis');
      const originalLookup = discovery.getProjectRootPaths;
      const originalAnalyze = service.analyzeFileDetailed;
      let dismiss!: () => void;
      let pickerEntered!: () => void;
      const pickerReady = new Promise<void>((resolve) => {
        pickerEntered = resolve;
      });
      const picker = new Promise<undefined>((resolve) => {
        dismiss = () => resolve(undefined);
      });
      let finishAnalysis!: (result: any) => void;
      const analysis = new Promise<any>((resolve) => {
        finishAnalysis = resolve;
      });
      const vscode = resetVscodeMock({
        window: {
          showQuickPick: async () => {
            pickerEntered();
            return picker;
          },
        } as any,
      });
      discovery.getProjectRootPaths = async () => ['/project'];
      service.analyzeFileDetailed = async () => analysis;
      const coordinator = new AnalysisRunCoordinator();
      let state = 'initial';
      const tree = {
        ...createNoopTree(),
        showLoading: () => {
          state = 'loading';
        },
        showAnalysisFailure: (_message: string, code: string) => {
          state = code;
        },
      };
      vscode.workspace.fs.stat = async () => ({ type: vscode.FileType.File });
      const run = (kind: 'source' | 'project') =>
        analyzeResource({
          ...commandArgs(coordinator),
          tree,
          uri: vscode.Uri.file('/outside/A.java') as any,
          kind,
        });
      let oldRun: Promise<void> | undefined;
      let projectRun: Promise<void> | undefined;
      let newRun: Promise<void> | undefined;
      try {
        oldRun = run('source');
        // The runner awaits tree focus before entering the analysis session.
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(state, 'loading');
        projectRun = run('project');
        await pickerReady;
        if (superseded) {
          newRun = run('source');
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        dismiss();
        await projectRun;
        assert.strictEqual(state, superseded ? 'loading' : 'ANALYSIS_CANCELLED');
        finishAnalysis({
          context: {},
          outcome: { findings: [], failure: { message: 'Finished', code: 'TEST_FINISHED' } },
        });
        await oldRun;
        await newRun;
        assert.strictEqual(state, superseded ? 'TEST_FINISHED' : 'ANALYSIS_CANCELLED');
      } finally {
        coordinator.dispose();
        dismiss();
        finishAnalysis({ outcome: {} });
        await Promise.allSettled([oldRun, projectRun, newRun]);
        discovery.getProjectRootPaths = originalLookup;
        service.analyzeFileDetailed = originalAnalyze;
      }
    });
  }

  it('reuses the project lease and cancellation token from lookup through execution', async () => {
    const discovery =
      require('../workspace/projectDiscovery') as typeof import('../workspace/projectDiscovery');
    const originalLookup = discovery.getProjectRootPaths;
    const vscode = resetVscodeMock();
    const token = { isCancellationRequested: false } as any;
    const lease = { token, isCurrent: () => true, cancel: () => undefined };
    let beginCount = 0;
    const coordinator = {
      begin: () => {
        beginCount++;
        return lease;
      },
    } as any;
    discovery.getProjectRootPaths = async (options) => {
      assert.strictEqual(beginCount, 1);
      assert.strictEqual(options?.token, token);
      return ['/project'];
    };
    const { delegated, restore } = captureFileAnalysisSessions();
    try {
      const { analyzeResource } = await import('../commands/analysis');
      await analyzeResource({
        ...commandArgs(coordinator),
        uri: vscode.Uri.file('/project/A.java') as any,
        kind: 'project',
      });
      assert.strictEqual(beginCount, 1);
      assert.strictEqual(delegated[0].lease, lease);
    } finally {
      discovery.getProjectRootPaths = originalLookup;
      restore();
    }
  });

  it('focuses the SpotBugs tree and delegates explicit file analysis', async () => {
    const earliestStart = Date.now();
    const commandCalls: unknown[][] = [];
    const vscode = resetVscodeMock({
      commands: {
        getCommands: async () => ['java.workspace.compile'],
        executeCommand: async (...args: unknown[]) => {
          commandCalls.push(args);
          if (args[0] === 'java.workspace.compile') return JavaCompileWorkspaceStatus.cancelled;
        },
      } as any,
    });
    const { delegated, restore } = captureFileAnalysisSessions();

    try {
      const runner =
        require('../orchestration/analysisRunner') as typeof import('../orchestration/analysisRunner');
      const uri = vscode.Uri.file('/workspace/src/Foo.java') as any;
      const config = { getAnalysisSettings: () => ({}) } as any;
      const tree = createNoopTree();
      const diagnostics = createNoopDiagnostics();
      const coordinator = {
        begin: () => {
          commandCalls.push(['coordinator.begin']);
          return { isCurrent: () => true };
        },
      } as AnalysisRunCoordinator;
      const notifier = {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      };

      const selection = { kind: 'source' as const, resource: uri };
      await runner.runResourceAnalysis({
        config,
        tree,
        diagnostics,
        lease: coordinator.begin(),
        selection,
        notifier,
      });

      assert.deepStrictEqual(commandCalls, [['coordinator.begin'], ['spotbugs-view.focus']]);
      assert.strictEqual(delegated.length, 1);
      const args = delegated[0];
      assert.strictEqual(args.config, config);
      assert.strictEqual(args.tree, tree);
      assert.strictEqual(args.diagnostics, diagnostics);
      assert.strictEqual(args.notifier, notifier);
      assert.strictEqual(args.selection, selection);
      assert.ok(args.startedAtMs >= earliestStart && args.startedAtMs <= Date.now());
      const now = args.dependencies.now();
      assert.ok(now >= args.startedAtMs && now <= Date.now());
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose: () => undefined }),
      };
      assert.strictEqual(
        await args.dependencies.buildJavaAuto('workspace', token),
        JavaCompileWorkspaceStatus.cancelled,
      );
      const builds = commandCalls.filter(([command]) => command === 'java.workspace.compile');
      assert.deepStrictEqual(builds, [['java.workspace.compile', false, token]]);
      assert.strictEqual(builds[0][2], token);
      await runner.runResourceAnalysis({
        config,
        tree,
        diagnostics,
        lease: coordinator.begin(),
        selection,
      });
      assert.strictEqual(delegated.length, 2);
      assert.strictEqual(delegated[1].notifier, require('../core/notifier').defaultNotifier);
    } finally {
      restore();
    }
  });

  it('uses an explicit URI ahead of the editor and accepts supported files and folders', async () => {
    const { analyzeResource } = await import('../commands/analysis');
    const args = commandArgs(new AnalysisRunCoordinator());
    const active = mock.Uri.file('/workspace/Active.java');
    mock.window.activeTextEditor = { document: { uri: active } };
    mock.workspace.fs.stat = async (uri) => ({
      type: uri.fsPath.endsWith('build.v2') ? mock.FileType.Directory : mock.FileType.File,
    });
    const { delegated, restore } = captureFileAnalysisSessions();
    try {
      await analyzeResource({ ...args, kind: 'source' });
      const inputs = [
        ['source', 'Other.JAVA'],
        ['source', 'build.v2'],
        ['artifact', 'build.v2'],
        ['artifact', 'Test.class'],
        ['artifact', 'lib.JAR'],
        ['artifact', 'lib.zip'],
      ] as const;
      for (const [kind, name] of inputs) {
        await analyzeResource({ ...args, kind, uri: mock.Uri.file('/workspace/' + name) as any });
      }
      assert.strictEqual(delegated[0].selection.resource, active);
      assert.deepStrictEqual(
        delegated.slice(1).map((s) => [s.selection.kind, s.selection.resource.fsPath]),
        inputs.map(([kind, name]) => [kind, '/workspace/' + name]),
      );
    } finally {
      restore();
      args.coordinator.dispose();
    }
  });

  it('rejects invalid inputs without cancelling the active run, clearing the inspector or focusing the tree', async () => {
    const { analyzeResource } = await import('../commands/analysis');
    const args = commandArgs(new AnalysisRunCoordinator());
    const active = args.coordinator.begin();
    let clears = 0;
    const calls: unknown[] = [];
    let messageCount = 0;
    mock.commands.executeCommand = async (command) => calls.push(command);
    mock.window.showWarningMessage = mock.window.showErrorMessage = async () => {
      messageCount++;
      return undefined;
    };
    mock.workspace.fs.stat = async (uri) => {
      if (uri.fsPath.endsWith('missing.java')) throw new Error('Not found');
      if (uri.fsPath.startsWith('/project/sources.')) return { type: mock.FileType.Directory };
      return { type: mock.FileType.File };
    };
    const inspector = { clear: () => clears++ };
    const { delegated, restore } = captureFileAnalysisSessions();
    const assertRejected = async (kind: 'source' | 'artifact', uri?: Uri) => {
      const input = uri ?? mock.window.activeTextEditor?.document.uri;
      const before = messageCount;
      await analyzeResource({ ...args, inspector, kind, uri });
      assert.strictEqual(messageCount, before + 1, `${kind}: ${input?.toString() ?? 'no editor'}`);
    };
    try {
      await assertRejected('source');
      for (const kind of ['source', 'artifact'] as const) {
        for (const uri of [
          mock.Uri.file('/project/README.md'),
          mock.Uri.parse('untitled:Untitled-1'),
          mock.Uri.parse('spotbugs-environment:/project/report.txt'),
        ]) {
          mock.window.activeTextEditor = { document: { uri } };
          await assertRejected(kind);
        }
      }
      mock.window.activeTextEditor = { document: { uri: mock.Uri.file('/project/Good.java') } };
      for (const name of [
        'missing.java',
        'lib.jar',
        'sources.JAR',
        'sources.zip',
        'sources.class',
      ]) {
        await assertRejected('source', mock.Uri.file('/project/' + name) as unknown as Uri);
      }
      await assertRejected('artifact');
      assert.strictEqual(active.isCurrent(), true);
      assert.strictEqual(clears, 0);
      assert.deepStrictEqual(calls, []);
      assert.deepStrictEqual(delegated, []);
    } finally {
      restore();
      args.coordinator.dispose();
    }
  });

  it('ignores late input checks after a newer analysis or reset', async () => {
    const { analyzeResource } = await import('../commands/analysis');
    const { resetResults } = await import('../commands/reset');
    const args = commandArgs(new AnalysisRunCoordinator());
    let clears = 0;
    const inspector = { clear: () => clears++ };
    const run = (name: string) =>
      analyzeResource({ ...args, inspector, kind: 'source', uri: mock.Uri.file(name) as any });
    let finish!: (stat: unknown) => void;
    mock.workspace.fs.stat = (uri) =>
      uri.fsPath === '/slow.java'
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve({ type: mock.FileType.File });
    const { delegated, restore } = captureFileAnalysisSessions();
    try {
      const older = run('/slow.java');
      await run('/new.java');
      finish({ type: mock.FileType.File });
      await older;
      const valid = run('/slow.java');
      await run('/README.md');
      finish({ type: mock.FileType.File });
      await valid;

      const pending = run('/slow.java');
      await resetResults(
        { ...args.tree, showInitialMessage: () => undefined },
        { ...args.diagnostics, clearAll: () => undefined },
        args.coordinator,
      );
      finish({ type: mock.FileType.File });
      await pending;
      assert.strictEqual(clears, 2);
      assert.deepStrictEqual(
        delegated.map((args) => args.selection.resource.fsPath),
        ['/new.java', '/slow.java'],
      );
    } finally {
      restore();
      args.coordinator.dispose();
    }
  });

  it('opens workspace progress with the current options and forwards token/progress', async () => {
    const vscode = installVscodeMock();
    const workspaceUri = vscode.Uri.file('/workspace');
    const otherUri = vscode.Uri.file('/other');
    const progress = { report: () => undefined };
    let cancellationRegistrationDisposed = false;
    let cancelProgress: () => void = () => undefined;
    const token = {
      isCancellationRequested: false,
      onCancellationRequested: (listener: () => void) => {
        cancelProgress = listener;
        return {
          dispose: () => {
            cancellationRegistrationDisposed = true;
          },
        };
      },
    };
    const leaseToken = { isCancellationRequested: false } as any;
    let leaseCancelCalls = 0;
    const optionsSeen: unknown[] = [];
    const progressTokens: unknown[] = [];
    const commandCalls: unknown[][] = [];
    resetVscodeMock({
      commands: {
        executeCommand: async (...args: unknown[]) => {
          commandCalls.push(args);
        },
      } as any,
      window: {
        withProgress: async (options: unknown, task: Function) => {
          optionsSeen.push(options);
          return task(progress, token);
        },
      } as any,
      workspace: {
        workspaceFolders: [
          { name: 'workspace', uri: workspaceUri },
          { name: 'other', uri: otherUri },
        ],
      } as any,
    });
    const session =
      require('../orchestration/analysisRunSession') as typeof import('../orchestration/analysisRunSession');
    const notifierModule = require('../core/notifier') as typeof import('../core/notifier');
    const originalRunWorkspaceAnalysisSession = session.runWorkspaceAnalysisSession;
    const delegated: RunWorkspaceAnalysisSessionArgs[] = [];
    const discovery =
      require('../workspace/projectDiscovery') as typeof import('../workspace/projectDiscovery');
    const analysis =
      require('../services/analysisService') as typeof import('../services/analysisService');
    const originalDiscovery = discovery.getWorkspaceProjectDiscovery;
    const originalAnalysis = analysis.analyzeWorkspaceFromProjectsDetailed;
    const discovered = {
      projectUris: ['file:///workspace/project'],
      linkedRoots: new Map(),
      issues: [],
    };
    const analyzed = {
      results: [{ projectUri: discovered.projectUris[0], findings: [] }],
      context: { resolutionIssues: [] },
    };
    const serviceCalls: unknown[][] = [];
    const notify = { onStart: () => undefined };

    session.runWorkspaceAnalysisSession = async (args) => {
      delegated.push(args);
      await args.runWithProgress(async (progressArg, tokenArg) => {
        progressTokens.push(progressArg, tokenArg);
        const deps = args.dependencies;
        const folderUris = deps.getWorkspaceFolderUris();
        assert.deepStrictEqual(folderUris, [workspaceUri, otherUri]);
        assert.deepStrictEqual(
          await deps.getWorkspaceProjectDiscovery(folderUris, tokenArg),
          discovered,
        );
        assert.deepStrictEqual(
          await deps.analyzeWorkspaceFromProjectsDetailed(
            args.config,
            folderUris[0],
            discovered.projectUris,
            notify,
            tokenArg,
          ),
          analyzed,
        );
        cancelProgress();
      });
    };

    try {
      discovery.getWorkspaceProjectDiscovery = async (...args) => {
        serviceCalls.push(['discover', ...args]);
        return discovered;
      };
      analysis.analyzeWorkspaceFromProjectsDetailed = async (...args) => {
        serviceCalls.push(['analyze', ...args]);
        return analyzed;
      };
      const runner =
        require('../orchestration/analysisRunner') as typeof import('../orchestration/analysisRunner');
      const config = { getAnalysisSettings: () => ({}) } as any;
      const tree = createNoopTree();
      const diagnostics = createNoopDiagnostics();
      const coordinator = new AnalysisRunCoordinator(() => ({
        token: leaseToken,
        cancel: () => {
          leaseCancelCalls += 1;
          leaseToken.isCancellationRequested = true;
        },
        dispose: () => undefined,
      }));

      await runner.runWorkspaceAnalysis({
        config,
        tree,
        diagnostics,
        coordinator,
      });

      assert.deepStrictEqual(commandCalls, [['spotbugs-view.focus']]);
      assert.deepStrictEqual(optionsSeen, [
        {
          location: vscode.ProgressLocation.Notification,
          title: 'SpotBugs: Analyzing workspace',
          cancellable: true,
        },
      ]);
      assert.strictEqual(delegated.length, 1);
      const delegatedArgs = delegated[0];
      assert.strictEqual(delegatedArgs.config, config);
      assert.strictEqual(delegatedArgs.tree, tree);
      assert.strictEqual(delegatedArgs.diagnostics, diagnostics);
      assert.strictEqual(delegatedArgs.notifier, notifierModule.defaultNotifier);
      assert.deepStrictEqual(progressTokens, [progress, leaseToken]);
      assert.strictEqual(leaseCancelCalls, 1);
      assert.strictEqual(cancellationRegistrationDisposed, true);
      assert.deepStrictEqual(serviceCalls, [
        ['discover', [workspaceUri, otherUri], leaseToken],
        ['analyze', config, workspaceUri, discovered.projectUris, notify, leaseToken],
      ]);
      for (const call of serviceCalls) assert.strictEqual(call.at(-1), leaseToken);
    } finally {
      discovery.getWorkspaceProjectDiscovery = originalDiscovery;
      analysis.analyzeWorkspaceFromProjectsDetailed = originalAnalysis;
      session.runWorkspaceAnalysisSession = originalRunWorkspaceAnalysisSession;
    }
  });
});
