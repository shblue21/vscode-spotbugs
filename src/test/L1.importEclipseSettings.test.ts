import * as assert from 'assert';
import * as path from 'path';
import type { QuickPickItem } from 'vscode';
import { JavaLanguageServerCommands, SpotBugsLSCommands } from '../constants/commands';
import { settingKeys } from '../constants/settings';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const { Logger: logger } = require('../core/logger') as typeof import('../core/logger');
const { importEclipseSettings } =
  require('../commands/importEclipseSettings') as typeof import('../commands/importEclipseSettings');

const root = path.resolve('/workspace');
const core = path.join(root, '.settings', 'edu.umd.cs.findbugs.core.prefs');
const first = { name: 'workspace', uri: vscode.Uri.file(root) };

describe('Eclipse settings import', () => {
  let settings: Record<string, unknown>;
  let existing: Record<string, unknown>;
  let user: Record<string, unknown>;
  let errors: string[];
  let warnings: string[];
  let writes: unknown[][];
  let picks: QuickPickItem[];
  let requests: unknown[][];
  let projectPath: string | undefined;
  let selectChanges: (items: QuickPickItem[]) => QuickPickItem[] | undefined;

  beforeEach(() => {
    resetVscodeMock();
    settings = { sourcePath: core, skipped: [], effort: 'max' };
    existing = {};
    user = {};
    errors = [];
    warnings = [];
    writes = [];
    picks = [];
    requests = [];
    vscode.workspace.workspaceFolders = [first];
    vscode.workspace.findFiles = async () => [
      vscode.Uri.file(core),
      vscode.Uri.file(path.join(root, '.fbprefs')),
    ];
    vscode.commands.executeCommand = async (...args) => {
      requests.push(args);
      return JSON.stringify({ results: [settings], errors: [] });
    };
    vscode.workspace.getConfiguration = () => {
      const snapshot = { ...existing };
      return {
        get: <T>(key: string) => {
          const fallback = key === settingKeys.analysisPriorityThreshold ? 9 : 'default';
          return (snapshot[key] ?? user[key] ?? (key.startsWith('filters.') ? [] : fallback)) as T;
        },
        inspect: (key: string) => ({ workspaceValue: snapshot[key], globalValue: user[key] }),
        update: async (...args: unknown[]) => {
          writes.push(args);
        },
      };
    };
    projectPath = undefined;
    selectChanges = (items) => items.filter((item) => item.picked);
    vscode.window.showQuickPick = (async (
      items: QuickPickItem[],
      options: { canPickMany?: boolean },
    ) => {
      if (!options.canPickMany) return items.find((item) => item.description === projectPath);
      picks = items;
      return selectChanges(items);
    }) as never;
    vscode.window.showErrorMessage = async (message) => {
      errors.push(message);
      return undefined;
    };
    vscode.window.showWarningMessage = async (message) => {
      warnings.push(message);
      return undefined;
    };
  });

  it('previews changes once per project and preserves explicit values and existing filter entries', async () => {
    existing[settingKeys.analysisEffort] = 'min';
    user[settingKeys.filtersIncludePaths] = ['user.xml'];
    existing[settingKeys.filtersIncludePaths] = ['config/old.xml', ' manual.txt '];
    selectChanges = (items) => {
      user[settingKeys.filtersIncludePaths] = ['changed.xml'];
      return items.filter((item) => item.picked);
    };
    settings.minimumConfidence = 'high';
    settings.priorityThreshold = 13;
    settings.includeFilterPaths = ['old.xml', '한 글.xml'].map((name) =>
      path.join(root, 'config', name),
    );
    settings.excludeFilterPaths = [path.join(root, 'exclude.xml')];
    settings.excludeBaselineBugsPaths = [path.join(root, 'baseline.xml')];
    settings.plugins = ['ignored.jar'];
    await importEclipseSettings();
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(requests.length, 1);
    assert.deepStrictEqual(requests[0].slice(0, 3), [
      JavaLanguageServerCommands.EXECUTE_WORKSPACE_COMMAND,
      SpotBugsLSCommands.READ_ECLIPSE_SETTINGS,
      root,
    ]);
    const effort = picks.find((item) => item.label === 'spotbugs.analysis.effort');
    assert.strictEqual(effort?.picked, false);
    assert.strictEqual(effort.description, 'min → max');
    assert.deepStrictEqual(
      new Set(writes),
      new Set([
        [settingKeys.analysisMinimumConfidence, 'high', false],
        [settingKeys.analysisPriorityThreshold, 13, false],
        [
          settingKeys.filtersIncludePaths,
          ['config/old.xml', ' manual.txt ', 'config/한 글.xml'],
          false,
        ],
        [settingKeys.filtersExcludePaths, ['exclude.xml'], false],
        [settingKeys.filtersExcludeBaselineBugsPaths, ['baseline.xml'], false],
      ]),
    );
  });

  it('requires an explicit choice to copy inherited filters to the workspace', async () => {
    const key = settingKeys.filtersExcludePaths;
    const personal = path.resolve('/personal/global.xml');
    user[settingKeys.analysisEffort] = 'min';
    user[key] = [personal];
    settings.excludeFilterPaths = [path.join(root, 'new.xml')];
    await importEclipseSettings();
    assert.deepStrictEqual(writes, []);
    const filters = picks.find((item) => item.label === 'spotbugs.filters.excludePaths');
    assert.strictEqual(filters?.picked, false);
    assert.ok(filters.description?.includes(personal));
    assert.ok(filters.detail?.includes('new.xml'));

    selectChanges = (items) => items.filter((item) => item.label === filters.label);
    await importEclipseSettings();
    assert.deepStrictEqual(writes, [[key, [personal, 'new.xml'], false]]);
    assert.deepStrictEqual(errors, []);
  });

  it('does not copy user filters when the identical workspace list is removed during preview', async () => {
    const key = settingKeys.filtersExcludePaths;
    user[key] = ['personal.xml'];
    existing[key] = ['personal.xml'];
    settings.excludeFilterPaths = [path.join(root, 'new.xml')];
    selectChanges = (items) => {
      delete existing[key];
      return items.filter((item) => item.picked);
    };
    await importEclipseSettings();
    assert.strictEqual(warnings.length, 1);
    assert.deepStrictEqual(writes, []);
    assert.deepStrictEqual(errors, []);
  });

  it('preserves an explicit workspace rank set to the default during preview', async () => {
    settings.priorityThreshold = 17;
    selectChanges = (items) => {
      existing[settingKeys.analysisPriorityThreshold] = 9;
      return items;
    };
    await importEclipseSettings();
    assert.strictEqual(warnings.length, 1);
    assert.deepStrictEqual(writes, []);
    assert.deepStrictEqual(errors, []);
  });

  it('preserves a baseline added while earlier settings are being written', async () => {
    const key = settingKeys.filtersExcludeBaselineBugsPaths;
    settings.excludeBaselineBugsPaths = [path.join(root, 'imported.xml')];
    const getConfiguration = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = () => ({
      ...getConfiguration(),
      update: async (...args: unknown[]) => {
        writes.push(args);
        existing[key] = ['manual.xml'];
      },
    });
    await importEclipseSettings();
    assert.deepStrictEqual(writes, [[settingKeys.analysisEffort, 'max', false]]);
    assert.match(errors[0], /after updating 1/);
  });

  it('imports only the chosen project and selected change with absolute paths in multi-root workspaces', async () => {
    const other = path.resolve('/other');
    const legacy = path.join(other, '.fbprefs');
    const file = path.join(other, 'filter.xml');
    vscode.workspace.workspaceFolders.push({ name: 'other', uri: vscode.Uri.file(other) });
    vscode.workspace.findFiles = async () => [vscode.Uri.file(core), vscode.Uri.file(legacy)];
    settings.sourcePath = legacy;
    settings.excludeFilterPaths = [file];
    projectPath = other;
    selectChanges = (items) =>
      items.filter((item) => item.label === 'spotbugs.filters.excludePaths');
    await importEclipseSettings();
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(requests[0][2], other);
    assert.deepStrictEqual(writes, [[settingKeys.filtersExcludePaths, [file], false]]);
  });

  it('discards a Java response that arrives after cancellation', async () => {
    const token = { isCancellationRequested: false };
    vscode.window.withProgress = async (_, task) => task({ report() {} }, token);
    vscode.commands.executeCommand = async (...args) => {
      requests.push(args);
      token.isCancellationRequested = true;
      return JSON.stringify({ results: [settings] });
    };
    await importEclipseSettings();
    assert.strictEqual(requests[0][3], token);
    assert.deepStrictEqual(picks, []);
    assert.deepStrictEqual(writes, []);
    assert.deepStrictEqual(errors, []);
  });

  it('does not write after cancellation or when a previewed setting has changed', async () => {
    let previews = 0;
    selectChanges = () => {
      previews++;
      return undefined;
    };
    await importEclipseSettings();
    assert.strictEqual(previews, 1);
    assert.deepStrictEqual(writes, []);
    settings.priorityThreshold = 6;
    existing[settingKeys.analysisPriorityThreshold] = 7;
    selectChanges = (items) => {
      existing[settingKeys.analysisPriorityThreshold] = 8;
      return items;
    };
    await importEclipseSettings();
    assert.strictEqual(warnings.length, 1);
    assert.deepStrictEqual(writes, []);
    assert.deepStrictEqual(errors, []);
  });

  it('reports skipped entries when no settings need updating', async () => {
    settings = {
      sourcePath: core,
      skipped: [{ key: 'plugin0', reason: 'unsupported' }],
      excludeFilterPaths: [path.join(root, 'skip.xml')],
    };
    existing[settingKeys.filtersExcludePaths] = ['skip.xml'];
    const log = logger.log;
    let output = '';
    try {
      logger.log = (message) => {
        output += message;
      };
      await importEclipseSettings();
    } finally {
      logger.log = log;
    }
    assert.match(output, /plugin0.*unsupported/);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(picks, []);
    assert.deepStrictEqual(writes, []);
  });

  it('rejects malformed Eclipse settings before showing a preview', async () => {
    settings.includeFilterPaths = ['relative.xml'];
    await importEclipseSettings();
    assert.strictEqual(errors.length, 1);
    assert.deepStrictEqual(picks, []);
    assert.deepStrictEqual(writes, []);
  });
});
