import * as assert from 'assert';
import * as path from 'path';
import type { Uri } from 'vscode';
import type { FilterConfigurationDeps } from '../commands/filterFiles';
import type { FilterKind } from '../model/filterFiles';
import type { PathSettingState } from '../services/pathSetting';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const { addFilterFiles, removeFilterFile } =
  require('../commands/filterFiles') as typeof import('../commands/filterFiles');
const filterTreeModule =
  require('../ui/filterTreeDataProvider') as typeof import('../ui/filterTreeDataProvider');

type Write = [FilterKind, string[], string];
type Validation = [FilterKind, string[]];

describe('filter file commands', () => {
  beforeEach(() => resetVscodeMock());

  it('validates and adds selected filter files', async () => {
    const writes: Write[] = [];
    const validations: Validation[] = [];

    await addFilterFiles(
      { filterKind: 'exclude' },
      deps(state([], ['/workspace']), uris('/workspace/filters/new.xml'), writes, validations),
    );

    assert.deepStrictEqual(validations[0], ['exclude', ['/workspace/filters/new.xml']]);
    assert.deepStrictEqual(writes[0], ['exclude', ['filters/new.xml'], 'workspace']);
  });

  it('does not write non-XML or invalid selections', async () => {
    const writes: Write[] = [];
    const configuration = state([], ['/workspace']);

    await addFilterFiles(
      { filterKind: 'include' },
      deps(configuration, uris('/workspace/filter.txt'), writes),
    );
    const invalid = deps(configuration, uris('/workspace/filter.xml'), writes);
    invalid.validateFilterFiles = async () => ({
      code: 'CFG_FILTER_NOT_FOUND',
      message: 'missing',
    });
    await addFilterFiles({ filterKind: 'include' }, invalid);

    assert.deepStrictEqual(writes, []);
  });

  it('removes only the matching path and ignores stale rows', async () => {
    const writes: Write[] = [];
    const commandDeps = deps(
      state(['filters/a.xml', '/outside/b.xml'], ['/workspace']),
      [],
      writes,
    );

    await removeFilterFile({ filterKind: 'include', filterPath: 'filters/a.xml' }, commandDeps);
    await removeFilterFile(
      { filterKind: 'include', filterPath: '/workspace/filters/missing.xml' },
      commandDeps,
    );

    assert.deepStrictEqual(writes, [['include', ['/outside/b.xml'], 'workspace']]);
  });
});

describe('filterTreeDataProvider', () => {
  beforeEach(() => resetVscodeMock());

  it('renders the three groups and configured files', async () => {
    const provider = new filterTreeModule.FilterTreeDataProvider({
      include: ['filters/include.xml'],
      exclude: ['/workspace/filters/exclude.xml'],
      baseline: [],
      projectBaseline: [],
    });
    const groups = await provider.getChildren();

    assert.deepStrictEqual(
      groups.map((item) => item.label),
      ['Include', 'Exclude', 'Baseline bugs'],
    );
    assert.deepStrictEqual(
      groups.map((item) => item.description),
      ['1', '1', '0'],
    );
    assert.deepStrictEqual(
      groups.map((item) => item.filterKind),
      ['include', 'exclude', 'baseline'],
    );
    assert.ok(groups.every((item) => item.contextValue === 'spotbugs.filter.group'));

    const [file] = await provider.getChildren(groups[0]);
    assert.deepStrictEqual(
      [file.label, file.tooltip, file.contextValue, file.filterKind, file.filterPath],
      [
        'include.xml',
        'filters/include.xml',
        'spotbugs.filter.file',
        'include',
        'filters/include.xml',
      ],
    );
  });

  it('removes only the project registration, even after a workspace folder is removed', async () => {
    const a = path.resolve('/a/baseline.xml');
    const b = path.resolve('/b/baseline.xml');
    const provider = new filterTreeModule.FilterTreeDataProvider({
      include: [],
      exclude: [],
      baseline: [a],
      projectBaseline: [a, b],
    });
    const group = provider.getChildren()[3];
    assert.deepStrictEqual(
      [group.label, group.description, group.contextValue],
      ['Project baselines', '2', undefined],
    );
    const [row] = provider.getChildren(group);
    assert.deepStrictEqual([row.filterPath, row.contextValue], [a, 'spotbugs.filter.file']);
    const writes: unknown[] = [];
    let registrations = [a, b, 'baseline.xml'];
    vscode.workspace.workspaceFolders = [{ name: 'a', uri: vscode.Uri.file(path.dirname(a)) }];
    vscode.workspace.getConfiguration = () =>
      ({
        inspect: () => ({ workspaceValue: registrations, globalValue: [a] }),
        update: async (key: string, paths: string[], target: boolean) => {
          await Promise.resolve();
          registrations = paths;
          writes.push([key, paths, target]);
        },
      }) as never;
    const manual = deps(state([], []), uris(a), []);
    manual.selectFilterFiles = () => assert.fail('Project baselines are created from results');
    await addFilterFiles(group, manual);
    await Promise.all([removeFilterFile(row), removeFilterFile(row)]);
    assert.deepStrictEqual(writes, [['filters.projectBaselinePaths', [b, 'baseline.xml'], false]]);
  });
});

function state(paths: string[], workspaceRoots: string[]): PathSettingState {
  return { target: 'workspace', paths, workspaceRoots };
}

function uris(...paths: string[]): Uri[] {
  return paths.map((filePath) => vscode.Uri.file(filePath) as unknown as Uri);
}

function deps(
  configuration: PathSettingState,
  selected: readonly Uri[],
  writes: Write[],
  validations: Validation[] = [],
  selectedKind: FilterKind = 'include',
): FilterConfigurationDeps {
  return {
    selectFilterKind: async () => selectedKind,
    selectFilterFiles: async () => selected,
    readConfiguration: () => configuration,
    writeConfiguration: async (kind, paths, target) => {
      writes.push([kind, paths, target]);
    },
    validateFilterFiles: async (kind, paths) => {
      validations.push([kind, paths]);
      return undefined;
    },
  };
}
