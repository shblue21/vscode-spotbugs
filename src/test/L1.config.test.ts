import * as assert from 'assert';
import * as path from 'path';
import { settingKeys } from '../constants/settings';
import type { AnalysisExecutionUnit } from '../model/analysisExecutionUnit';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();

describe('Config', () => {
  beforeEach(() => {
    resetVscodeMock();
  });

  it('enables source reveal on result selection by default', async () => {
    const configModule = await import('../core/config');
    const config = new configModule.Config({} as never);

    assert.strictEqual(config.revealSourceOnSelection, true);
  });

  it('reads disabled source reveal on result selection from configuration', async () => {
    resetVscodeMock({
      workspace: {
        getConfiguration: () => ({
          inspect: () => undefined,
          get: (key: string) => (key === 'results.revealSourceOnSelection' ? false : undefined),
        }),
      },
    } as never);
    const configModule = await import('../core/config');
    const config = new configModule.Config({} as never);

    assert.strictEqual(config.revealSourceOnSelection, false);
  });

  it('resolves relative settings against the only workspace folder even for external targets', async () => {
    const configModule = await import('../core/config');
    const root = path.resolve('/app');
    const absoluteFilter = path.resolve('/filters/global.xml');
    const settings: Record<string, string[] | undefined> = {
      [settingKeys.filtersIncludePaths]: ['include.xml'],
      [settingKeys.filtersExcludePaths]: ['spotbugs-suppressions.xml', absoluteFilter],
      [settingKeys.filtersExcludeBaselineBugsPaths]: ['baseline.xml'],
      [settingKeys.analysisExtraAuxClasspaths]: ['../lib/aux.jar'],
    };
    const plugin = { id: 'example', path: 'plugins/tool.jar', enabled: true };
    resetVscodeMock({
      workspace: {
        workspaceFolders: [{ name: 'app', uri: vscode.Uri.file(root) }],
        getConfiguration: () => ({
          get: (key: string) => settings[key],
          inspect: (key: string) =>
            key === settingKeys.pluginsRegistrations ? { workspaceValue: [plugin] } : undefined,
        }),
      },
    } as never);
    const config = new configModule.Config({} as never);
    for (const target of [
      '/app/src/Main.java',
      '/shared/src/demo/Broken.java',
      '/shared/src',
      '/shared/src.v2',
      '/lib/app.jar',
    ]) {
      const resolved = config.getAnalysisSettings(vscode.Uri.file(path.resolve(target)) as never);
      assert.deepStrictEqual(resolved.excludeFilterPaths, [
        path.resolve(root, 'spotbugs-suppressions.xml'),
        absoluteFilter,
      ]);
      assert.deepStrictEqual(resolved.includeFilterPaths, [path.resolve(root, 'include.xml')]);
      assert.deepStrictEqual(resolved.excludeBaselineBugsPaths, [
        path.resolve(root, 'baseline.xml'),
      ]);
      assert.deepStrictEqual(resolved.extraAuxClasspaths, [path.resolve(root, '../lib/aux.jar')]);
      assert.strictEqual(resolved.plugins?.[0].path, path.resolve(root, plugin.path));
    }
  });

  it('keeps the external file directory as the fallback with zero or multiple workspace folders', async () => {
    const configModule = await import('../core/config');
    const file = path.resolve('/shared/src/demo/Broken.java');
    for (const roots of [[], ['/app-a', '/app-b']]) {
      resetVscodeMock({
        workspace: {
          workspaceFolders: roots.map((name) => ({
            name,
            uri: vscode.Uri.file(path.resolve(name)),
          })),
          getConfiguration: () => ({
            get: (key: string) =>
              key === settingKeys.filtersExcludePaths ? ['rules.xml'] : undefined,
            inspect: () => undefined,
          }),
        },
      } as never);
      const config = new configModule.Config({} as never);
      const settings = config.getAnalysisSettings(vscode.Uri.file(file) as never);
      assert.deepStrictEqual(settings.excludeFilterPaths, [
        path.resolve(path.dirname(file), 'rules.xml'),
      ]);
    }
  });

  it('projects active registrations into the request using resource-relative paths without merging duplicates', async () => {
    const { buildAnalysisRequestPayload } = await import('../lsp/analysisRequestBuilder');
    const workspaceA = vscode.Uri.file('/workspace-a');
    const workspaceB = vscode.Uri.file('/workspace-b');
    const registrations = [
      {
        id: 'security',
        path: 'plugins/findsecbugs.jar',
        enabled: true,
        detectors: { ['example.Check']: false },
      },
      {
        id: 'disabled',
        path: '/missing.jar',
        enabled: false,
        detectors: { ['missing.Check']: true },
      },
      { id: 'second', path: 'plugins/findsecbugs.jar', enabled: true, detectors: {} },
    ];
    const original = structuredClone(registrations);
    resetVscodeMock({
      workspace: {
        workspaceFolders: [
          { name: 'workspace-a', uri: workspaceA },
          { name: 'workspace-b', uri: workspaceB },
        ],
        getConfiguration: () => ({
          get: () => undefined,
          inspect: (key: string) =>
            key === 'plugins.registrations' ? { workspaceValue: registrations } : undefined,
        }),
        getWorkspaceFolder: (uri: typeof workspaceA) =>
          uri.fsPath.startsWith(workspaceB.fsPath)
            ? { name: 'workspace-b', uri: workspaceB }
            : undefined,
      },
    } as never);
    const configModule = await import('../core/config');
    const config = new configModule.Config({} as never);

    const resource = vscode.Uri.file('/workspace-b/src/main/java/App.java') as never;
    const unit: AnalysisExecutionUnit = {
      inputs: [{ kind: 'source', path: '/workspace-b/src/main/java/App.java' }],
      environment: {},
      targetSourceRoots: undefined,
      sourceLookup: {},
    };
    const payload = buildAnalysisRequestPayload(config.getAnalysisSettings(resource), unit);

    assert.deepStrictEqual(
      config.getConfiguredPlugins().map((plugin) => plugin.enabled),
      [true, false, true],
    );
    assert.deepStrictEqual(payload.plugins, [
      {
        path: path.resolve('/workspace-b', 'plugins/findsecbugs.jar'),
        detectors: { ['example.Check']: false },
      },
      { path: path.resolve('/workspace-b', 'plugins/findsecbugs.jar'), detectors: {} },
    ]);
    assert.deepStrictEqual(registrations, original);

    registrations.forEach((registration) => {
      registration.enabled = false;
    });
    config.init();
    assert.strictEqual(
      buildAnalysisRequestPayload(config.getAnalysisSettings(resource), unit).plugins,
      undefined,
    );
  });

  it('classifies invalid core overrides without replacing an existing registration error', async () => {
    const configModule = await import('../core/config');
    for (const invalidPlugin of [false, true]) {
      resetVscodeMock({
        workspace: {
          getConfiguration: () => ({
            get: () => undefined,
            inspect: (key: string) =>
              key === 'analysis.detectors'
                ? { workspaceValue: { ['example.Check']: 'false' } }
                : key === 'plugins.registrations' && invalidPlugin
                  ? { workspaceValue: 'invalid' }
                  : undefined,
          }),
        },
      } as never);
      const settings = new configModule.Config({} as never).getAnalysisSettings();
      assert.strictEqual(
        settings.configurationError?.code,
        invalidPlugin ? 'CFG_PLUGINS_INVALID' : 'CFG_DETECTORS_INVALID',
      );
    }
  });

  it('blocks analysis when a disabled registration has an invalid ID', async () => {
    const configModule = await import('../core/config');
    const { createAnalysisExecutor } = await import('../services/analysisExecution');
    resetVscodeMock({
      workspace: {
        getConfiguration: () => ({
          get: () => undefined,
          inspect: (key: string) =>
            key === 'plugins.registrations'
              ? {
                  workspaceValue: [{ id: '', path: '/missing.jar', enabled: false, detectors: {} }],
                }
              : undefined,
        }),
      },
    } as never);
    const config = new configModule.Config({} as never);
    let backendCalls = 0;
    const executor = createAnalysisExecutor({
      logger: { log: () => undefined, error: () => undefined },
      runSpotBugsAnalysis: async () => {
        backendCalls++;
        return JSON.stringify({ results: [] });
      },
    });
    const outcome = await executor.run(config.getAnalysisSettings(), {
      inputs: [{ kind: 'artifact', path: '/workspace/Example.class' }],
      environment: {},
      targetSourceRoots: undefined,
      sourceLookup: {},
    });
    assert.strictEqual(outcome.failure?.code, 'CFG_PLUGINS_INVALID');
    assert.strictEqual(backendCalls, 0);
  });
});
