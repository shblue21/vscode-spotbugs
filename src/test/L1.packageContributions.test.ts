import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

type PackageJson = {
  contributes: {
    javaExtensions: string[];
    views: Record<string, Array<{ id: string; name: string; type?: string }>>;
    configuration: Array<{
      properties?: Record<
        string,
        {
          type?: string;
          default?: unknown;
          scope?: string;
        }
      >;
    }>;
    commands: Array<{ command: string; enablement?: string }>;
    menus: Record<
      string,
      Array<{ command?: string; submenu?: string; when?: string; group?: string }>
    >;
  };
};

describe('package contributions', () => {
  const manifest = readPackageJson();

  it('keeps Java bundle paths independent of public command names', () => {
    assert.deepStrictEqual(manifest.contributes.javaExtensions, [
      './server/spotbugs-runner-all.jar',
    ]);
  });

  it('contributes the results tree, inspector, filters, and plugin inventory views', () => {
    const views = manifest.contributes.views['spotbugs-container'];
    assert.ok(views.some((view) => view.id === 'spotbugs-view'));
    const inspector = views.find((view) => view.id === 'spotbugs-inspector-view');
    assert.ok(inspector);
    assert.ok(hasManifestNlsPlaceholder(inspector.name));
    assert.strictEqual(inspector.type, 'webview');
    const filtersIndex = views.findIndex((view) => view.id === 'spotbugs-filters-view');
    const pluginsIndex = views.findIndex((view) => view.id === 'spotbugs-plugins-view');
    assert.ok(filtersIndex >= 0);
    assert.ok(pluginsIndex >= 0);
    assert.ok(filtersIndex < pluginsIndex);
    assert.ok(hasManifestNlsPlaceholder(views[filtersIndex].name));
    const plugins = views.find((view) => view.id === 'spotbugs-plugins-view');
    assert.ok(plugins);
    assert.ok(hasManifestNlsPlaceholder(plugins.name));
  });

  it('has default NLS values for every manifest placeholder', () => {
    const defaultMessages = readPackageNlsJson();
    const koreanMessages = readPackageNlsKoJson();
    const placeholderKeys = collectManifestNlsPlaceholderKeys(manifest);

    assert.ok(placeholderKeys.size > 0, 'package.json should contain NLS placeholders');
    for (const key of placeholderKeys) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(defaultMessages, key),
        `package.nls.json is missing ${key}`,
      );
    }

    for (const key of Object.keys(koreanMessages)) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(defaultMessages, key),
        `package.nls.ko.json contains unknown key ${key}`,
      );
    }
  });

  it('contributes command ids used by result tree actions and removes openBugLocation', () => {
    const commands = manifest.contributes.commands.map((entry) => entry.command);

    for (const command of [
      'spotbugs.analyzeWorkspace',
      'spotbugs.importXmlReport',
      'spotbugs.analyzeSource',
      'spotbugs.analyzeArtifacts',
      'spotbugs.analyzeProject',
      'spotbugs.inspectAnalysisEnvironment',
      'spotbugs.revealFindingSource',
      'spotbugs.openFindingDetails',
      'spotbugs.suppressFindings',
      'spotbugs.createBaseline',
      'spotbugs.filterResults',
      'spotbugs.exportSarif',
      'spotbugs.exportHtml',
      'spotbugs.resetResults',
      'spotbugs.searchResults',
      'spotbugs.clearSearch',
      'spotbugs.groupResultsBy',
      'spotbugs.sortResultsBy',
      'spotbugs.openSettings',
      'spotbugs.importEclipseSettings',
      'spotbugs.refreshPluginInventory',
      'spotbugs.addPluginJars',
      'spotbugs.removePluginJar',
      'spotbugs.addFilterFiles',
      'spotbugs.removeFilterFile',
    ]) {
      assert.ok(commands.includes(command), `${command} missing from contributes.commands`);
    }
    assert.ok(!commands.includes('spotbugs.openBugLocation'));
    const restricted = manifest.contributes.commands
      .filter((entry) => entry.enablement === '!spotbugs.importedReport')
      .map((entry) => entry.command)
      .sort();
    assert.deepStrictEqual(restricted, [
      'spotbugs.createBaseline',
      'spotbugs.exportSarif',
      'spotbugs.suppressFindings',
    ]);
  });

  it('contributes configuration settings', () => {
    const properties = Object.assign(
      {},
      ...manifest.contributes.configuration.map((group) => group.properties ?? {}),
    ) as Record<string, { type?: string; default?: unknown; scope?: string }>;
    const setting = properties['spotbugs.results.revealSourceOnSelection'];

    assert.ok(setting);
    assert.strictEqual(setting.type, 'boolean');
    assert.strictEqual(setting.default, true);
    assert.strictEqual(setting.scope, 'window');
  });

  it('exposes the SpotBugs Explorer submenu for every supported artifact type', () => {
    const { menus } = manifest.contributes;
    const submenu = menus['explorer/context'].find((entry) => entry.submenu === 'spotbugs.context');
    const artifacts = menus['spotbugs.context'].find(
      (entry) => entry.command === 'spotbugs.analyzeArtifacts',
    );
    const artifactConditions = [
      'explorerResourceIsFolder',
      'resourceExtname == .class',
      'resourceExtname == .jar',
      'resourceExtname == .zip',
    ];

    assert.deepStrictEqual(
      new Set(submenu?.when?.split(' || ')),
      new Set(['resourceLangId == java', ...artifactConditions]),
    );
    assert.deepStrictEqual(new Set(artifacts?.when?.split(' || ')), new Set(artifactConditions));
  });

  it('adds finding leaf context fallbacks for source and details', () => {
    const itemMenus = manifest.contributes.menus['view/item/context'];

    assert.ok(
      itemMenus.some(
        (entry) =>
          entry.command === 'spotbugs.revealFindingSource' &&
          entry.when === 'view == spotbugs-view && viewItem == spotbugs.bug',
      ),
    );
    assert.ok(
      itemMenus.some(
        (entry) =>
          entry.command === 'spotbugs.openFindingDetails' &&
          entry.when === 'view == spotbugs-view && viewItem == spotbugs.bug',
      ),
    );
  });

  it('adds suppression to finding and group result items only', () => {
    const itemMenus = manifest.contributes.menus['view/item/context'];
    const suppressionMenu = itemMenus.find(
      (entry) => entry.command === 'spotbugs.suppressFindings',
    );

    assert.strictEqual(
      suppressionMenu?.when,
      'view == spotbugs-view && (viewItem == spotbugs.bug || viewItem == spotbugs.category || viewItem == spotbugs.pattern || viewItem == spotbugs.group)',
    );
    assert.ok(
      manifest.contributes.menus.commandPalette.some(
        (entry) => entry.command === 'spotbugs.suppressFindings' && entry.when === 'false',
      ),
    );
  });

  it('keeps category, pattern, and generic group scoped export', () => {
    const itemMenus = manifest.contributes.menus['view/item/context'];

    for (const command of ['spotbugs.exportSarif', 'spotbugs.exportHtml']) {
      assert.ok(
        itemMenus.some(
          (entry) =>
            entry.command === command &&
            entry.when ===
              'view == spotbugs-view && (viewItem == spotbugs.category || viewItem == spotbugs.pattern || viewItem == spotbugs.group)',
        ),
      );
    }
  });

  it('keeps result exploration actions on results and source navigation on inspector titles', () => {
    const titleMenus = manifest.contributes.menus['view/title'];

    assert.deepStrictEqual(
      commandIdsForView(titleMenus, 'spotbugs-view'),
      [
        'spotbugs.analyzeWorkspace',
        'spotbugs.importXmlReport',
        'spotbugs.searchResults',
        'spotbugs.openSettings',
        'spotbugs.exportSarif',
        'spotbugs.filterResults',
        'spotbugs.resetResults',
        'spotbugs.exportHtml',
        'spotbugs.createBaseline',
        'spotbugs.groupResultsBy',
        'spotbugs.sortResultsBy',
        'spotbugs.clearSearch',
      ].sort(),
    );
    assert.deepStrictEqual(
      commandIdsForView(titleMenus, 'spotbugs-inspector-view'),
      ['spotbugs.revealFindingSource'].sort(),
    );
    assert.deepStrictEqual(
      commandIdsForView(titleMenus, 'spotbugs-filters-view'),
      ['spotbugs.addFilterFiles'].sort(),
    );
    assert.deepStrictEqual(
      commandIdsForView(titleMenus, 'spotbugs-plugins-view'),
      ['spotbugs.addPluginJars', 'spotbugs.refreshPluginInventory'].sort(),
    );

    const removePluginMenu = manifest.contributes.menus['view/item/context'].find(
      (entry) => entry.command === 'spotbugs.removePluginJar',
    );
    assert.strictEqual(
      removePluginMenu?.when,
      'view == spotbugs-plugins-view && viewItem =~ /^spotbugs\\.plugin\\.(validated|duplicate-plugin-id|validation-failed|backend-error|uninspected|disabled)$/',
    );
    assert.ok(
      manifest.contributes.menus.commandPalette.some(
        (entry) => entry.command === 'spotbugs.removePluginJar' && entry.when === 'false',
      ),
    );
    const filterItemMenus = manifest.contributes.menus['view/item/context'];
    for (const [command, viewItem] of [
      ['spotbugs.addFilterFiles', 'spotbugs.filter.group'],
      ['spotbugs.removeFilterFile', 'spotbugs.filter.file'],
    ]) {
      assert.ok(
        filterItemMenus.some(
          (entry) =>
            entry.command === command &&
            entry.when === `view == spotbugs-filters-view && viewItem == ${viewItem}`,
        ),
      );
    }
    assert.ok(
      manifest.contributes.menus.commandPalette.some(
        (entry) => entry.command === 'spotbugs.removeFilterFile' && entry.when === 'false',
      ),
    );

    const resultMenus = titleMenus.filter((entry) => entry.when === 'view == spotbugs-view');
    assert.strictEqual(
      resultMenus.find((entry) => entry.command === 'spotbugs.analyzeWorkspace')?.group,
      'navigation@1',
    );
    assert.strictEqual(
      resultMenus.find((entry) => entry.command === 'spotbugs.searchResults')?.group,
      'navigation@2',
    );
    assert.strictEqual(
      resultMenus.find((entry) => entry.command === 'spotbugs.openSettings')?.group,
      'navigation@99',
    );
    assert.ok(
      resultMenus
        .filter(
          (entry) =>
            entry.command?.startsWith('spotbugs.group') ||
            entry.command?.startsWith('spotbugs.sort') ||
            entry.command === 'spotbugs.clearSearch',
        )
        .every((entry) => entry.group?.startsWith('3_results')),
    );
  });
});

function commandIdsForView(
  titleMenus: Array<{ command?: string; when?: string; group?: string }>,
  viewId: string,
): Array<string | undefined> {
  return titleMenus
    .filter((entry) => entry.when === `view == ${viewId}`)
    .map((entry) => entry.command)
    .sort();
}

function readPackageJson(): PackageJson {
  const manifestPath = path.resolve(__dirname, '../../package.json');
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PackageJson;
}

function readPackageNlsJson(): Record<string, string> {
  return readFlatStringMap('package.nls.json');
}

function readPackageNlsKoJson(): Record<string, string> {
  return readFlatStringMap('package.nls.ko.json');
}

function readFlatStringMap(fileName: string): Record<string, string> {
  const filePath = path.resolve(__dirname, '../..', fileName);
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;

  assert.ok(
    parsed && typeof parsed === 'object' && !Array.isArray(parsed),
    `${fileName} must be a flat object with string values`,
  );

  const messages: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    assert.strictEqual(typeof value, 'string', `${fileName}.${key} must be a string`);
    messages[key] = value as string;
  }
  return messages;
}

function hasManifestNlsPlaceholder(value: string): boolean {
  NLS_PLACEHOLDER_PATTERN.lastIndex = 0;
  return NLS_PLACEHOLDER_PATTERN.test(value);
}

function collectManifestNlsPlaceholderKeys(value: unknown): Set<string> {
  const keys = new Set<string>();
  collectManifestNlsPlaceholderKeysInto(value, keys);
  return keys;
}

function collectManifestNlsPlaceholderKeysInto(value: unknown, keys: Set<string>): void {
  if (typeof value === 'string') {
    NLS_PLACEHOLDER_PATTERN.lastIndex = 0;
    for (const match of value.matchAll(NLS_PLACEHOLDER_PATTERN)) {
      keys.add(match[1]);
    }
    return;
  }

  if (!value || typeof value !== 'object') {
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectManifestNlsPlaceholderKeysInto(item, keys);
    }
    return;
  }

  for (const item of Object.values(value)) {
    collectManifestNlsPlaceholderKeysInto(item, keys);
  }
}

const NLS_PLACEHOLDER_PATTERN = /%([^%]+)%/g;
