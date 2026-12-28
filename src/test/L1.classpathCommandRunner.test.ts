/* eslint-disable @typescript-eslint/naming-convention */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

function loadService() {
  const gateway = require('../lsp/javaLsGateway') as typeof import('../lsp/javaLsGateway');
  const service =
    require('../workspace/classpathService') as typeof import('../workspace/classpathService');
  return { gateway, service };
}

function snapshot(
  settings: Record<string, unknown>,
  declaredSourceOutputs: Record<string, string> = {},
) {
  return { settings, declaredSourceOutputs };
}

describe('Java classpath contract', () => {
  let restoreGateway: () => void;

  beforeEach(() => {
    installVscodeMock();
    resetVscodeMock();
    const gateway = require('../lsp/javaLsGateway') as typeof import('../lsp/javaLsGateway');
    const original = { ...gateway };
    restoreGateway = () => {
      Object.assign(gateway, original);
    };
  });

  afterEach(() => restoreGateway());

  it('adds only registered production roots sharing a selected internal output to project analysis', async () => {
    const { gateway, service } = loadService();
    const project = 'file:///workspace/app';
    const local = '/workspace/app/src/main/java';
    const output = '/workspace/app/target/classes';
    const shared = '/workspace/shared/src/test/java';
    const checks = shared + '/checks';
    const differentOutputRoot = shared + '/other';
    const sharedOutputChild = checks + '/library';
    const entries = [
      { kind: 3, path: local, output },
      { kind: 3, path: shared }, // Uses the project default and has no JDT test flag.
      { kind: 3, path: checks, output, attributes: { test: 'true' } },
      { kind: 3, path: differentOutputRoot, output: '/workspace/other-bin' },
      { kind: 3, path: differentOutputRoot + '/checks', output, attributes: { test: 'true' } },
      { kind: 3, path: sharedOutputChild, output },
      // Neither a parent nor a child of the test output is safe for runtime-only recovery.
      { kind: 3, path: '/workspace/tools', output: '/workspace/app/target' },
      { kind: 3, path: '/workspace/generated', output: output + '/generated' },
    ];
    gateway.requestJavaProjectSettings = async () =>
      snapshot(
        {
          'org.eclipse.jdt.ls.core.classpathEntries': entries,
          'org.eclipse.jdt.ls.core.sourcePaths': entries.map((entry) => entry.path),
          'org.eclipse.jdt.ls.core.outputPath': output,
        },
        { [local]: output },
      );
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: project,
      classpaths: [output],
      modulepaths: [],
    });
    for (const projectAnalysis of [false, true]) {
      const result = await service.getClasspathsOutcome(project, {
        scope: 'runtime',
        projectAnalysis,
      });
      assert.strictEqual(result.status, 'resolved');
      assert.deepStrictEqual(result.classpath.targetResolutionRoots, [output]);
      assert.deepStrictEqual(result.classpath.sourcepaths, [local]);
      if (!projectAnalysis) {
        assert.strictEqual(Object.hasOwn(result.classpath, 'sharedSources'), false);
        continue;
      }
      assert.deepStrictEqual(result.classpath.projectSourceInfo?.testOnlyOutputs, []);
      assert.deepStrictEqual(result.classpath.projectSourceInfo?.runtimeOnlyOutputs, [
        '/workspace/other-bin',
      ]);
      assert.deepStrictEqual(result.classpath.projectSourceInfo?.externalRuntimeSources, [
        {
          path: differentOutputRoot,
          output: '/workspace/other-bin',
          nestedSourceRoots: [differentOutputRoot + '/checks'],
        },
      ]);
      assert.deepStrictEqual(result.classpath.sharedSources, [
        {
          path: shared,
          output,
          nestedSourceRoots: [
            checks,
            differentOutputRoot,
            differentOutputRoot + '/checks',
            sharedOutputChild,
          ],
        },
        { path: sharedOutputChild, output, nestedSourceRoots: [] },
      ]);
    }
  });

  it('uses the exact cancellable workspace-command arguments', async () => {
    const calls: unknown[][] = [];
    const token = { isCancellationRequested: false } as any;
    resetVscodeMock({
      commands: {
        executeCommand: async (...args: unknown[]) => {
          calls.push(args);
          return undefined;
        },
        getCommands: async () => [],
      },
    });
    const gateway = require('../lsp/javaLsGateway') as typeof import('../lsp/javaLsGateway');

    await gateway.requestJavaClasspaths('file:///workspace/project', 'test', token);
    await gateway.requestJavaIsTestFile('file:///workspace/Test.java', token);
    await gateway.requestAllJavaProjects(token);

    assert.deepStrictEqual(calls, [
      [
        'java.execute.workspaceCommand',
        'java.project.getClasspaths',
        'file:///workspace/project',
        '{"scope":"test"}',
        token,
      ],
      [
        'java.execute.workspaceCommand',
        'java.project.isTestFile',
        'file:///workspace/Test.java',
        token,
      ],
      ['java.execute.workspaceCommand', 'java.project.getAll', token],
    ]);
  });

  it('maps source-specific outputs and keeps classpath/modulepath aux-only', async () => {
    const { gateway, service } = loadService();
    const scopes: string[] = [];
    gateway.requestJavaIsTestFile = async (uri) => uri.includes('/integration/');
    gateway.requestJavaClasspaths = async (_uri, scope) => {
      scopes.push(scope);
      return {
        projectRoot: 'file:///workspace/project',
        classpaths: ['/deps/classes', '/shared'],
        modulepaths: ['/modules/classes', '/shared'],
      };
    };
    const settings = {
      'org.eclipse.jdt.ls.core.sourcePaths': [
        '/workspace/project/src/main/java',
        '/workspace/project/src/integration/java',
      ],
      'org.eclipse.jdt.ls.core.outputPath': '/workspace/project/target/classes',
      'org.eclipse.jdt.ls.core.classpathEntries': [
        {
          kind: 1,
          path: '/workspace/project/src/main/java',
          output: null,
          attributes: {},
        },
        {
          kind: 1,
          path: '/workspace/project/src/integration/java',
          output: '/workspace/project/target/integration-classes',
          attributes: { gradle_scope: 'integrationTest' },
        },
      ],
    };
    gateway.requestJavaProjectSettings = async (uri) =>
      uri.endsWith('.class')
        ? snapshot({
            'org.eclipse.jdt.ls.core.sourcePaths': ['/wrong/source'],
            'org.eclipse.jdt.ls.core.outputPath': '/wrong/output',
            'org.eclipse.jdt.ls.core.classpathEntries': [],
          })
        : snapshot(settings);

    const main = await service.getClasspathsOutcome(
      'file:///workspace/project/src/main/java/demo/Main.java',
    );
    const test = await service.getClasspathsOutcome('file:///workspace/project', {
      expectedProjectRoot: 'file:///workspace/project',
      analysisResource: 'file:///workspace/project/src/integration/java',
    });
    const classFile = await service.getClasspathsOutcome(
      'file:///workspace/project/target/classes/demo/Main.class',
    );

    assert.strictEqual(main.status, 'resolved');
    assert.strictEqual(test.status, 'resolved');
    assert.strictEqual(classFile.status, 'resolved');
    if (
      main.status === 'resolved' &&
      test.status === 'resolved' &&
      classFile.status === 'resolved'
    ) {
      assert.deepStrictEqual(main.classpath.runtimeClasspaths, [
        '/deps/classes',
        '/shared',
        '/modules/classes',
      ]);
      assert.deepStrictEqual(main.classpath.targetResolutionRoots, [
        '/workspace/project/target/classes',
      ]);
      assert.deepStrictEqual(test.classpath.targetResolutionRoots, [
        '/workspace/project/target/integration-classes',
      ]);
      assert.deepStrictEqual(test.classpath.sourcepaths, [
        '/workspace/project/src/integration/java',
      ]);
      assert.deepStrictEqual(classFile.classpath.sourceOutputs, {
        '/workspace/project/src/main/java': '/workspace/project/target/classes',
      });
    }
    assert.deepStrictEqual(scopes, ['runtime', 'test', 'runtime']);
  });

  it('changes only output mappings for sources selected from captured JDT settings', async () => {
    const { gateway, service } = loadService();
    // Captured from JDT LS 1.61.0 on 2026-09-13; project prefix normalized only.
    const settings = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../src/test/fixtures/jdt-project-settings.json'),
        'utf8',
      ),
    );
    gateway.requestJavaProjectSettings = async () =>
      snapshot(settings, {
        '/workspace/project/src/main/java/nested': '/workspace/project/custom/nested',
        '/workspace/project/src/test/java': '/workspace/project/custom/test',
        '/workspace/project/generated/java': '/workspace/project/custom/generated',
      });
    gateway.requestJavaIsTestFile = async (uri) => uri.includes('/src/test/');
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: 'file:///workspace/project',
      classpaths: ['/deps/library.jar'],
      modulepaths: [],
    });
    for (const [source, output] of [
      ['src/main/java', 'custom/main'],
      ['src/main/java/nested', 'custom/nested'],
      ['src/test/java', 'custom/test'],
      ['generated/java', 'custom/generated'],
    ]) {
      const result = await service.getClasspathsOutcome(
        `file:///workspace/project/${source}/demo/A.java`,
      );
      assert.strictEqual(result.status, 'resolved');
      assert.deepStrictEqual(result.classpath.sourcepaths, [`/workspace/project/${source}`]);
      assert.deepStrictEqual(result.classpath.sourceOutputs, {
        [`/workspace/project/${source}`]: `/workspace/project/${output}`,
      });
      assert.deepStrictEqual(result.classpath.targetResolutionRoots, [
        `/workspace/project/${output}`,
      ]);
      assert.deepStrictEqual(result.classpath.runtimeClasspaths, ['/deps/library.jar']);
    }
  });

  it('uses JDT test flags over path conventions only for project analysis', async () => {
    const { gateway, service } = loadService();
    gateway.requestJavaProjectSettings = async () =>
      snapshot(
        {
          'org.eclipse.jdt.ls.core.outputPath': '/workspace/project/bin',
          'org.eclipse.jdt.ls.core.sourcePaths': [
            '/workspace/project/src/test/java',
            '/workspace/project/custom-source',
          ],
          'org.eclipse.jdt.ls.core.classpathEntries': [
            {
              kind: 3,
              path: '/workspace/project/src/test/java',
              output: '/workspace/project/test-out',
              attributes: {},
            },
            {
              kind: 3,
              path: '/workspace/project/custom-source',
              output: '/workspace/project/custom-out',
              attributes: { test: 'true' },
            },
          ],
        },
        {
          '/workspace/project/src/test/java': '/workspace/project/test-out',
          '/workspace/project/custom-source': '/workspace/project/custom-out',
        },
      );
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: 'file:///workspace/project',
      classpaths: [],
      modulepaths: [],
    });
    const result = await service.getClasspathsOutcome('file:///workspace/project', {
      scope: 'runtime',
    });
    assert.strictEqual(result.status, 'resolved');
    assert.deepStrictEqual(result.classpath.sourcepaths, ['/workspace/project/custom-source']);
    assert.deepStrictEqual(result.classpath.sourceOutputs, {
      '/workspace/project/custom-source': '/workspace/project/custom-out',
    });

    const project = await service.getClasspathsOutcome('file:///workspace/project', {
      scope: 'runtime',
      projectAnalysis: true,
    });
    assert.strictEqual(project.status, 'resolved');
    assert.deepStrictEqual(project.classpath.sourcepaths, ['/workspace/project/src/test/java']);
    assert.deepStrictEqual(project.classpath.targetResolutionRoots, [
      '/workspace/project/test-out',
    ]);
    assert.deepStrictEqual(project.classpath.projectSourceInfo?.testOnlyOutputs, [
      '/workspace/project/custom-out',
    ]);
  });

  it('keeps Gradle libraries and integration tests out of project sources without changing direct lookups', async () => {
    const { gateway, service } = loadService();
    gateway.requestJavaProjectSettings = async () =>
      snapshot(
        JSON.parse(
          fs.readFileSync(
            path.resolve(__dirname, '../../src/test/fixtures/jdt-gradle-project-settings.json'),
            'utf8',
          ),
        ),
        {
          '/workspace/project/src/main/java': '/workspace/project/bin/main',
          '/workspace/project/generated/java': '/workspace/project/bin/main',
          '/workspace/project/src/test/java': '/workspace/project/bin/test',
          '/workspace/project/src/integrationTest/java': '/workspace/project/bin/integrationTest',
        },
      );
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: 'file:///workspace/project',
      classpaths: [],
      modulepaths: [],
    });
    const result = await service.getClasspathsOutcome('file:///workspace/project', {
      scope: 'runtime',
    });
    assert.strictEqual(result.status, 'resolved');
    assert.deepStrictEqual(result.classpath.sourcepaths, [
      '/workspace/project/libs/compile-only.jar',
      '/workspace/project/src/main/java',
      '/workspace/project/generated/java',
      '/workspace/project/src/integrationTest/java',
    ]);
    assert.strictEqual(result.classpath.projectSourceInfo, undefined);
    assert.strictEqual(result.classpath.sharedSources, undefined);
    const owner = 'file:///workspace/project';
    const unrelated = await service.getClasspathsOutcome(owner, {
      expectedProjectRoot: owner,
      analysisResource: owner + '/side/src/main/java',
      includeFolderSources: true,
    });
    assert.strictEqual(unrelated.status, 'resolved');
    assert.strictEqual(unrelated.classpath.sourceSelection, 'unknown');
    assert.deepStrictEqual(unrelated.classpath.sourcepaths, []);
    assert.deepStrictEqual(unrelated.folderSources, [
      { root: '/workspace/project/src/main/java', output: '/workspace/project/bin/main' },
      { root: '/workspace/project/generated/java', output: '/workspace/project/bin/main' },
      { root: '/workspace/project/src/test/java', output: '/workspace/project/bin/test' },
      {
        root: '/workspace/project/src/integrationTest/java',
        output: '/workspace/project/bin/integrationTest',
      },
    ]);
    assert.strictEqual(
      result.classpath.sourceOutputs?.['/workspace/project/src/main/java'],
      '/workspace/project/bin/main',
    );
    assert.strictEqual(
      result.classpath.sourceOutputs?.['/workspace/project/generated/java'],
      '/workspace/project/bin/main',
    );
    assert.strictEqual(
      result.classpath.sourceOutputs?.['/workspace/project/src/integrationTest/java'],
      '/workspace/project/bin/integrationTest',
    );

    const project = await service.getClasspathsOutcome('file:///workspace/project', {
      scope: 'runtime',
      projectAnalysis: true,
    });
    assert.strictEqual(project.status, 'resolved');
    assert.deepStrictEqual(project.classpath.sourcepaths, [
      '/workspace/project/src/main/java',
      '/workspace/project/generated/java',
    ]);
    assert.deepStrictEqual(project.classpath.targetResolutionRoots, [
      '/workspace/project/bin/main',
    ]);
    assert.deepStrictEqual(project.classpath.projectSourceInfo, {
      hasRuntimeSources: true,
      runtimeOnlyOutputs: ['/workspace/project/bin/main'],
      externalRuntimeSources: [],
      testOnlyOutputs: ['/workspace/project/bin/test', '/workspace/project/bin/integrationTest'],
    });
  });

  it('keeps local registrations from the same settings snapshot when classpath lookup fails', async () => {
    const { gateway, service } = loadService();
    const owner = 'file:///workspace/b';
    const main = '/workspace/b/src/main/java';
    const custom = '/workspace/b/custom/java';
    const entries = [
      { kind: 3, path: main },
      { kind: 3, path: custom },
      { kind: 3, path: '/shared' },
    ];
    const paths = entries.map((entry) => entry.path);
    let reads = 0;
    gateway.requestJavaProjectSettings = async () => {
      reads++;
      return snapshot(
        {
          'org.eclipse.jdt.ls.core.classpathEntries': entries,
          'org.eclipse.jdt.ls.core.sourcePaths': paths,
          'org.eclipse.jdt.ls.core.outputPath': '/workspace/b/bin',
        },
        { [custom]: '/workspace/b/other' },
      );
    };
    const options = {
      expectedProjectRoot: owner,
      analysisResource: owner + '/src/main/java/demo',
      includeFolderSources: true,
    };
    for (const reason of ['JAVA_LS_REQUEST_FAILED', 'JAVA_LS_NO_RESULT']) {
      reads = 0;
      gateway.requestJavaClasspaths = async () => {
        if (reason === 'JAVA_LS_REQUEST_FAILED') throw new Error('unavailable');
        return undefined;
      };
      const result = await service.getClasspathsOutcome(owner, options);
      assert.strictEqual(reads, 1);
      assert.strictEqual(result.status, 'unavailable');
      assert.strictEqual(result.issues[0].code, reason);
      assert.ok(!('classpath' in result));
      assert.deepStrictEqual(result.folderSources, [
        { root: main, output: '/workspace/b/bin' },
        { root: custom, output: '/workspace/b/other' },
      ]);
    }

    const other = 'file:///workspace/a';
    gateway.requestJavaClasspaths = async () => undefined;
    const wrongQuery = await service.getClasspathsOutcome(other, options);
    const outside = await service.getClasspathsOutcome(owner, {
      ...options,
      analysisResource: other + '/src/main/java/demo',
    });
    assert.strictEqual(wrongQuery.folderSources, undefined);
    assert.strictEqual(outside.folderSources, undefined);

    gateway.requestJavaClasspaths = async () => ({
      projectRoot: other,
      classpaths: [],
      modulepaths: [],
    });
    const mismatch = await service.getClasspathsOutcome(owner, options);
    assert.strictEqual(mismatch.issues[0].code, 'JAVA_PROJECT_METADATA_MISMATCH');
    assert.strictEqual(mismatch.folderSources, undefined);
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: owner,
      classpaths: [],
      modulepaths: [],
    });
    assert.strictEqual(
      (await service.getClasspathsOutcome(owner, options)).folderSources,
      undefined,
    );
    paths.push('/workspace/b/unverified');
    gateway.requestJavaClasspaths = async () => undefined;
    assert.strictEqual(
      (await service.getClasspathsOutcome(owner, options)).folderSources,
      undefined,
    );
  });

  it('uses the visible folder for project ownership and reads linked settings once', async () => {
    const { gateway, service } = loadService();
    const root = 'file:///workspace/app';
    const internal = 'file:///jdt/app_123';
    const output = '/jdt/app_123/bin';
    const source = '/workspace/app/src';
    const calls: string[] = [];
    gateway.requestJavaClasspaths = async (uri, scope) => {
      assert.strictEqual(uri, root);
      assert.strictEqual(scope, 'runtime');
      calls.push('classpath');
      return { projectRoot: internal, classpaths: [output], modulepaths: [] };
    };
    gateway.requestJavaProjectSettings = async (uri, _token, includeLinkedProject) => {
      assert.strictEqual(uri, root);
      assert.strictEqual(includeLinkedProject, true);
      calls.push('settings');
      return {
        ...snapshot({
          'org.eclipse.jdt.ls.core.sourcePaths': [source],
          'org.eclipse.jdt.ls.core.outputPath': output,
          'org.eclipse.jdt.ls.core.classpathEntries': [{ kind: 3, path: source }],
        }),
        linkedProjectUri: internal + '/',
      };
    };

    const result = await service.getClasspathsOutcome(root, {
      expectedProjectRoot: root,
      projectAnalysis: true,
      scope: 'runtime',
      analysisResource: root,
    });
    assert.strictEqual(result.status, 'resolved');
    assert.deepStrictEqual(calls, ['classpath', 'settings']);
    assert.strictEqual(result.classpath.projectRoot, root);
    assert.strictEqual(result.classpath.hasVerifiedProjectLink, true);
    assert.deepStrictEqual(result.classpath.sourceOutputs, { [source]: output });
    assert.deepStrictEqual(result.classpath.targetResolutionRoots, [output]);
    assert.deepStrictEqual(result.classpath.runtimeClasspaths, [output]);
    assert.deepStrictEqual(result.classpath.projectSourceInfo?.externalRuntimeSources, []);

    calls.length = 0;
    const folder = await service.getClasspathsOutcome(root, {
      expectedProjectRoot: root,
      includeFolderSources: true,
      analysisResource: root + '/src/demo',
    });
    assert.deepStrictEqual(calls, ['settings', 'classpath']);
    assert.deepStrictEqual(folder, {
      status: 'unavailable',
      issues: [],
      folderSources: [{ root: source, output }],
    });
  });

  it('skips link lookup for matching project scans and ordinary scope inference', async () => {
    const { gateway, service } = loadService();
    const root = 'file:///workspace/app';
    const internal = 'file:///jdt/app_123';
    const requests: boolean[] = [];
    gateway.requestJavaProjectSettings = async (_uri, _token, includeLinkedProject) => {
      requests.push(!!includeLinkedProject);
      return { ...snapshot({}), linkedProjectUri: internal };
    };
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: root,
      classpaths: ['/workspace/app/bin'],
      modulepaths: [],
    });
    const matched = await service.getClasspathsOutcome(root, {
      expectedProjectRoot: root,
      projectAnalysis: true,
      scope: 'runtime',
    });
    assert.strictEqual(matched.status, 'resolved');
    assert.strictEqual(matched.classpath.hasVerifiedProjectLink, undefined);
    assert.deepStrictEqual(requests, [false]);

    gateway.requestJavaClasspaths = async () => ({
      projectRoot: internal,
      classpaths: ['/jdt/app_123/bin'],
      modulepaths: [],
    });
    for (const resource of ['src/demo', 'app.jar']) {
      const result = await service.getClasspathsOutcome(root, {
        expectedProjectRoot: root,
        analysisResource: root + '/' + resource,
      });
      assert.strictEqual(result.status, 'unavailable');
      assert.strictEqual(result.issues[0].code, 'JAVA_PROJECT_METADATA_MISMATCH');
    }
    assert.deepStrictEqual(requests, [false, false, false]);
  });

  it('requires link evidence for the exact query and rejects unrelated classpaths', async () => {
    const { gateway, service } = loadService();
    const expected = 'file:///app';
    const internal = 'file:///jdt/app';
    let reads = 0;
    let linkedProjectUri: string | undefined;
    gateway.requestJavaProjectSettings = async () => {
      reads++;
      return { ...snapshot({}), linkedProjectUri };
    };
    gateway.requestJavaClasspaths = async () => ({
      projectRoot: internal,
      classpaths: ['/other/bin'],
      modulepaths: [],
    });
    const options = {
      expectedProjectRoot: expected,
      projectAnalysis: true,
      scope: 'runtime' as const,
    };
    for (const link of [undefined, 'file:///jdt/other']) {
      linkedProjectUri = link;
      reads = 0;
      const result = await service.getClasspathsOutcome(expected, options);
      assert.strictEqual(result.status, 'unavailable');
      assert.strictEqual(result.issues[0].code, 'JAVA_PROJECT_METADATA_MISMATCH');
      assert.strictEqual(reads, 1);

      const folder = await service.getClasspathsOutcome(expected, {
        expectedProjectRoot: expected,
        includeFolderSources: true,
        analysisResource: expected + '/custom/java/demo',
      });
      assert.strictEqual(folder.issues[0].code, 'JAVA_PROJECT_METADATA_MISMATCH');
      assert.strictEqual(folder.folderSources, undefined);
      assert.strictEqual(reads, 2);
    }

    linkedProjectUri = internal;
    reads = 0;
    const wrongQuery = await service.getClasspathsOutcome('file:///other', options);
    const artifact = await service.getClasspathsOutcome(expected, {
      ...options,
      projectAnalysis: false,
    });
    assert.strictEqual(wrongQuery.status, 'unavailable');
    assert.strictEqual(artifact.status, 'unavailable');
    assert.strictEqual(reads, 0);
  });

  it('rejects mismatched provenance and preserves aux when settings degrade', async () => {
    const { gateway, service } = loadService();
    gateway.requestJavaClasspaths = async (uri) => ({
      projectRoot: uri.includes('wrong')
        ? 'file:///workspace/project-a'
        : 'file:///workspace/project-b/',
      classpaths: ['/deps/classes'],
      modulepaths: ['/modules/classes'],
    });
    gateway.requestJavaProjectSettings = async () => undefined;

    const mismatch = await service.getClasspathsOutcome('file:///workspace/wrong', {
      scope: 'runtime',
      expectedProjectRoot: 'file:///workspace/project-b',
    });
    const degraded = await service.getClasspathsOutcome('file:///workspace/project-b', {
      scope: 'runtime',
    });

    assert.strictEqual(mismatch.status, 'unavailable');
    assert.ok(!('classpath' in mismatch));
    assert.deepStrictEqual(
      mismatch.issues.map((issue) => issue.code),
      ['JAVA_PROJECT_METADATA_MISMATCH'],
    );
    assert.strictEqual(degraded.status, 'resolved');
    if (degraded.status === 'resolved') {
      assert.deepStrictEqual(degraded.classpath.runtimeClasspaths, [
        '/deps/classes',
        '/modules/classes',
      ]);
      assert.deepStrictEqual(degraded.classpath.targetResolutionRoots, []);
      assert.deepStrictEqual(
        degraded.issues.map((issue) => issue.code),
        ['JAVA_LS_PROJECT_SETTINGS_FAILED'],
      );
    }

    gateway.requestJavaProjectSettings = async () =>
      snapshot({
        'org.eclipse.jdt.ls.core.outputPath': '/workspace/project-b/test-output',
        'org.eclipse.jdt.ls.core.classpathEntries': [
          {
            kind: 1,
            path: '/workspace/project-b/test-source',
            output: '/workspace/project-b/test-output',
            attributes: { test: 'true' },
          },
        ],
      });
    const runtimeOnly = await service.getClasspathsOutcome('file:///workspace/project-b', {
      scope: 'runtime',
      expectedProjectRoot: 'file:///workspace/project-b',
    });
    assert.deepStrictEqual(
      runtimeOnly.status === 'resolved' ? runtimeOnly.classpath.targetResolutionRoots : undefined,
      [],
    );

    gateway.requestJavaClasspaths = async () => ({
      projectRoot: 'c:\\work\\project\\',
      classpaths: [],
      modulepaths: [],
    });
    const windows = await service.getClasspathsOutcome('C:\\Work\\Project', {
      scope: 'runtime',
      expectedProjectRoot: 'C:\\Work\\Project',
    });
    assert.strictEqual(windows.status, 'resolved');
  });
});
