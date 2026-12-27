import * as assert from 'assert';
import { JavaLanguageServerCommands } from '../constants/commands';
import { NO_CLASS_TARGETS_CODE } from '../workspace/analysisTargetCodes';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const { formatAnalysisEnvironment, createAnalysisEnvironmentInspector } =
  require('../commands/analysisEnvironment') as typeof import('../commands/analysisEnvironment');

describe('Inspect Analysis Environment', () => {
  beforeEach(() => {
    resetVscodeMock();
  });

  it('separates source mappings, fallback outputs and lookup-only paths', () => {
    const report = formatAnalysisEnvironment(
      '/app',
      { effort: 'max' },
      {
        resolution: {
          status: 'ok',
          target: {
            unit: {
              inputs: [
                {
                  kind: 'source',
                  path: '/app',
                  resolutionRoots: ['/app/bin'],
                  sourceOutputs: { ['/app/src']: '/app/classes' },
                },
                {
                  kind: 'source',
                  path: '/shared',
                  sourceOutputs: { ['/shared']: '/app/classes' },
                },
              ],
              targetSourceRoots: ['/app/src'],
              environment: { runtimeClasspaths: ['/lib'] },
              sourceLookup: { roots: ['/app/src', '/shared', '/lookup-only'] },
            },
          },
        },
        issues: [
          {
            code: 'OUTPUT_FALLBACK_USED',
            level: 'info',
            source: 'target-resolution',
            phase: 'output-fallback',
            message: 'Using fallback',
          },
        ],
      },
    );
    assert.ok(report.includes('src → classes'));
    assert.ok(report.includes('Declared source mappings'));
    assert.ok(report.includes('/shared → classes'));
    assert.ok(report.includes('Resolved output directories\n  /app/bin'));
    assert.ok(report.includes('[OUTPUT_FALLBACK_USED] Using fallback'));
    assert.ok(!report.includes('/lookup-only'));
  });

  it('preserves Windows path casing in source mappings', () => {
    const project = 'C:\\Dev\\Orders';
    const output = 'C:\\Dev\\Orders\\target\\MyClasses';
    const sourceOutputs = {
      ['c:\\dev\\orders\\src\\MyPackage']: output,
      ['D:\\Shared\\OtherPackage']: output,
    };
    const report = formatAnalysisEnvironment(
      project,
      { effort: 'default' },
      {
        resolution: {
          status: 'ok',
          target: {
            unit: {
              inputs: [{ kind: 'source', path: project, sourceOutputs }],
              targetSourceRoots: Object.keys(sourceOutputs),
              environment: {},
              sourceLookup: {},
            },
          },
        },
        issues: [],
      },
    );
    assert.ok(report.includes('src\\MyPackage → target\\MyClasses'));
    assert.ok(report.includes('D:\\Shared\\OtherPackage → target\\MyClasses'));
  });

  it('explains why building a test-only project will not add analysis targets', () => {
    const report = formatAnalysisEnvironment(
      '/app',
      { effort: 'default' },
      {
        resolution: {
          status: 'no-class-targets',
          errorCode: NO_CLASS_TARGETS_CODE,
          reason: 'test-only',
          message: 'No classes',
        },
        issues: [],
      },
    );
    assert.match(report, /Only test sources are registered/);
    assert.doesNotMatch(report, /No usable build output/);
  });

  it('keeps configuration and file errors alongside declared outputs when no classes are available', () => {
    const report = formatAnalysisEnvironment(
      '/app',
      {
        effort: 'max',
        excludeFilterPaths: ['/app/filter.xml'],
        configurationError: { code: 'CFG_PLUGINS_INVALID', message: 'Invalid plugin' },
      },
      {
        resolution: {
          status: 'no-class-targets',
          errorCode: NO_CLASS_TARGETS_CODE,
          reason: 'no-usable-output',
          message: 'No classes',
          declaredOutputPaths: ['/app/classes'],
        },
        issues: [],
      },
      [
        { code: 'CFG_FILTER_NOT_FOUND', message: 'Missing filter' },
        { code: 'CFG_PLUGIN_NOT_FOUND', message: 'Missing plugin' },
      ],
    );
    assert.ok(report.includes('No usable build output found'));
    assert.ok(report.includes('Declared output directories\n  /app/classes'));
    assert.ok(report.includes('CFG_PLUGINS_INVALID'));
    assert.ok(report.includes('[CFG_FILTER_NOT_FOUND] Missing filter'));
    assert.ok(report.includes('[CFG_PLUGIN_NOT_FOUND] Missing plugin'));
    assert.ok(report.includes('/app/filter.xml'));
    assert.ok(!report.includes('Resolved output directories'));
  });

  it('distinguishes empty discovery from failure and exits silently on picker dismissal', async () => {
    const warnings: string[] = [];
    vscode.window.showWarningMessage = async (message) => {
      warnings.push(message);
      return undefined;
    };
    const errors: string[] = [];
    vscode.window.showErrorMessage = async (message) => {
      errors.push(message);
      return undefined;
    };
    const config = { getAnalysisSettings: () => assert.fail('No project selected') };
    const inspector = createAnalysisEnvironmentInspector(config);
    try {
      vscode.commands.executeCommand = async () => [];
      await inspector.inspect();
      vscode.commands.executeCommand = async () => undefined;
      await inspector.inspect();
      vscode.commands.executeCommand = async () => ['file:///app'];
      await inspector.inspect();
    } finally {
      inspector.dispose();
    }
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(warnings.length, 2);
    assert.match(warnings[0], /No Java projects/);
    assert.match(warnings[1], /Could not list/);
  });

  it('does not publish a report when cancelled during file validation', async () => {
    const validation =
      require('../services/filterFileValidation') as typeof import('../services/filterFileValidation');
    const original = validation.validateFilterFiles;
    const token = { isCancellationRequested: false };
    vscode.window.withProgress = async (_, task) => task({ report: () => undefined }, token);
    vscode.window.activeTextEditor = { document: { uri: vscode.Uri.file('/app/Main.java') } };
    vscode.commands.executeCommand = async (_, command) =>
      command === JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS ? ['file:///app'] : undefined;
    const inspector = createAnalysisEnvironmentInspector({
      getAnalysisSettings: (_, kind) => {
        assert.strictEqual(kind, 'project');
        return { effort: 'default', includeFilterPaths: ['/app/include.xml'] };
      },
    });
    const published: string[] = [];
    inspector.onDidChange((uri) => published.push(uri.toString()));
    try {
      validation.validateFilterFiles = async (kind) => {
        if (kind === 'include') token.isCancellationRequested = true;
        return undefined;
      };
      await inspector.inspect();
      assert.strictEqual(token.isCancellationRequested, true);
      assert.deepStrictEqual(published, []);
    } finally {
      validation.validateFilterFiles = original;
      inspector.dispose();
    }
  });

  it('ignores delayed discovery after a newer request or an editor switch', async () => {
    const warnings: string[] = [];
    vscode.window.showWarningMessage = async (message) => {
      warnings.push(message);
      return undefined;
    };
    const inspector = createAnalysisEnvironmentInspector({
      getAnalysisSettings: () => ({ effort: 'default' }),
    });
    try {
      for (const action of ['rerun', 'switch']) {
        let finish!: (uris: string[]) => void;
        const pending = new Promise<string[]>((resolve) => {
          finish = resolve;
        });
        vscode.commands.executeCommand = async () => pending;
        const first = inspector.inspect();
        if (action === 'rerun') {
          vscode.commands.executeCommand = async () => ['file:///app'];
          await inspector.inspect();
        } else {
          vscode.window.activeTextEditor = { document: { uri: vscode.Uri.file('/other.java') } };
        }
        finish([]);
        await first;
      }
      assert.deepStrictEqual(warnings, []);
    } finally {
      inspector.dispose();
    }
  });
});
