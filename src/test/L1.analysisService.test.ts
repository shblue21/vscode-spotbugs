import * as assert from 'assert';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { Uri } from 'vscode';
import { JavaLanguageServerCommands } from '../constants/commands';
import { buildAnalysisRequestPayload } from '../lsp/analysisRequestBuilder';
import type { AnalysisInputKind } from '../model/analysisExecutionUnit';
import type { DiagnosticUpdateScope, ProjectDiagnosticScope } from '../model/diagnosticScope';
import { projectReportRun } from '../services/projectResult';
import { NO_CLASS_TARGETS_CODE, NO_CLASS_TARGETS_MESSAGE } from '../workspace/analysisTargetCodes';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

function analysisTarget(
  path: string,
  resource: any,
  options: {
    kind?: AnalysisInputKind;
    resolutionRoots?: string[];
    runtimeClasspaths?: string[];
    sourcepaths?: string[];
    sourceOutputs?: Record<string, string>;
    diagnosticScope?: DiagnosticUpdateScope;
  } = {},
) {
  return {
    unit: {
      inputs: [
        {
          kind: options.kind ?? 'source',
          path,
          resolutionRoots: options.resolutionRoots,
          sourceOutputs: options.sourceOutputs,
        },
      ],
      environment: { runtimeClasspaths: options.runtimeClasspaths },
      targetSourceRoots: options.sourcepaths,
      sourceLookup: {
        preferredResource: resource,
        roots: options.sourcepaths,
      },
    },
    diagnosticScope: options.diagnosticScope,
  };
}

describe('analysisService', () => {
  let vscode: ReturnType<typeof installVscodeMock>;
  let resolverModule: typeof import('../workspace/analysisTargetResolver');
  let spotbugsClient: typeof import('../lsp/spotbugsClient');
  let service: typeof import('../services/analysisService');
  let planAnalysis: typeof import('../services/analysisPlanner').planAnalysis;
  let restoreMocks: () => void;

  beforeEach(() => {
    vscode = installVscodeMock();
    resetVscodeMock();
    resolverModule = require('../workspace/analysisTargetResolver');
    spotbugsClient = require('../lsp/spotbugsClient');
    const originalResolver = { ...resolverModule };
    const originalClient = { ...spotbugsClient };
    const originalTranslate = vscode.l10n.t;
    restoreMocks = () => {
      Object.assign(resolverModule, originalResolver);
      Object.assign(spotbugsClient, originalClient);
      vscode.l10n.t = originalTranslate;
    };
    service = require('../services/analysisService');
    planAnalysis = require('../services/analysisPlanner').planAnalysis;
  });

  afterEach(() => restoreMocks());

  it('preserves every source input for a project instead of inferring artifacts from paths', async () => {
    const resource = vscode.Uri.file('/workspace') as any;
    const inputs = [
      { kind: 'source' as const, path: '/workspace/src/A.java' },
      { kind: 'source' as const, path: '/workspace/src/B.java' },
    ];
    resolverModule.resolveProjectAnalysisTargetDetailed = async () => ({
      resolution: {
        status: 'ok',
        target: {
          unit: { inputs, environment: {}, targetSourceRoots: undefined, sourceLookup: {} },
        },
      },
      issues: [],
    });
    const requests: unknown[] = [];
    spotbugsClient.runSpotBugsAnalysis = async (request) => {
      requests.push(request.payload.inputs);
      return undefined;
    };
    await service.analyzeWorkspaceFromProjectsDetailed(
      { getAnalysisSettings: () => ({ effort: 'default' }) } as any,
      resource,
      [resource.toString()],
    );
    assert.deepStrictEqual(requests, [
      inputs.map((input) => ({ ...input, checkMissingOutputs: true })),
    ]);
  });

  it('plans project diagnostics independently of baseline XML output', async () => {
    const project = vscode.Uri.file('/workspace') as any;
    const config = { getAnalysisSettings: () => ({ effort: 'default' }) };
    const sourceRoot = vscode.Uri.file('/workspace/src');
    const target = analysisTarget(project.fsPath, project, { sourcepaths: [sourceRoot.fsPath] });
    const resolveTarget = async () => ({
      resolution: { status: 'ok' as const, target },
      issues: [],
    });
    resolverModule.resolveProjectAnalysisTargetDetailed = resolveTarget;
    resolverModule.resolveFileAnalysisTargetDetailed = resolveTarget;

    const folder = await planAnalysis(config, { kind: 'source', resource: project });
    const folderPayload = buildAnalysisRequestPayload(folder.units[0].settings, folder.units[0]);
    assert.deepStrictEqual(folderPayload.inputs, [{ kind: 'source', path: project.fsPath }]);
    const calls: unknown[][] = [];
    vscode.commands.executeCommand = async (...args) => {
      calls.push(args);
      return [project.toString()];
    };

    for (const includeBaselineXml of [false, true]) {
      const options = { includeBaselineXml };
      const single = await planAnalysis(config, { kind: 'project', resource: project, options });
      assert.deepStrictEqual(calls, [
        [
          JavaLanguageServerCommands.EXECUTE_WORKSPACE_COMMAND,
          JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS,
        ],
      ]);
      assert.deepStrictEqual(single.units[0].diagnosticScope, {
        kind: 'source-roots',
        projectUri: project,
        uris: [sourceRoot],
        externalRoots: [],
        excludedUris: [],
      });

      calls.length = 0;
      const workspace = await planAnalysis(config, {
        kind: 'workspace',
        workspaceFolder: project,
        projects: [project],
        options,
      });
      assert.deepStrictEqual(calls, []);
      assert.strictEqual(workspace.units[0].diagnosticScope, undefined);
      for (const unit of [single.units[0], workspace.units[0]]) {
        const payload = buildAnalysisRequestPayload(unit.settings, unit);
        assert.deepStrictEqual(payload.inputs, [
          { kind: 'source', path: project.fsPath, checkMissingOutputs: true },
        ]);
        assert.strictEqual(payload.includeBaselineXml, includeBaselineXml ? true : undefined);
        assert.strictEqual(payload.includeAnalyzedClassNames, undefined);
      }
    }
  });

  it('keeps mapped output diagnostics local to a known single project and out of the analysis request', async () => {
    const projectUri = vscode.Uri.file('/workspace/app') as unknown as Uri;
    const output = '/workspace/app/bin/production';
    const config = { getAnalysisSettings: () => ({ effort: 'default' }) };
    const scope = {
      kind: 'project-output',
      projectUri,
      externalRoots: [{ path: '/shared' }],
    } satisfies ProjectDiagnosticScope;
    const target = analysisTarget(output, projectUri, {
      kind: 'artifact',
      sourcepaths: [],
      diagnosticScope: scope,
    });
    resolverModule.resolveProjectAnalysisTargetDetailed = async () => ({
      resolution: { status: 'ok', target },
      issues: [],
    });
    vscode.commands.executeCommand = async () => [projectUri.toString()];
    const single = await planAnalysis(config, { kind: 'project', resource: projectUri });
    const workspace = await planAnalysis(config, {
      kind: 'workspace',
      workspaceFolder: projectUri,
      projects: [projectUri],
    });
    assert.deepStrictEqual(single.units[0].diagnosticScope, scope);
    assert.strictEqual(workspace.units[0].diagnosticScope, undefined);
    const expected = buildAnalysisRequestPayload(single.units[0].settings, target.unit);
    for (const unit of [single.units[0], workspace.units[0]]) {
      assert.deepStrictEqual(buildAnalysisRequestPayload(unit.settings, unit), expected);
    }

    vscode.commands.executeCommand = async () => [];
    const unknown = await planAnalysis(config, { kind: 'project', resource: projectUri });
    const unknownScope = unknown.units[0].diagnosticScope;
    assert.strictEqual(unknownScope?.kind, 'source-roots');
    assert.strictEqual(unknownScope.externalRoots, undefined);
  });

  it('limits project diagnostic replacement to the selected source roots', async () => {
    const project = vscode.Uri.file('/workspace/project') as any;
    const selected = '/workspace/project/src';
    const external = '/workspace/other/src';
    const shared = '/workspace/shared/src';
    const lookupOnly = '/workspace/attached';
    const target = analysisTarget(project.fsPath, project, { sourcepaths: [selected, external] });
    const primaryInput = target.unit.inputs[0];
    const sharedInput = { ...primaryInput, path: shared };
    target.unit.inputs = [primaryInput, sharedInput];
    target.unit.sourceLookup.roots = [selected, external, shared, lookupOnly];
    resolverModule.resolveProjectAnalysisTargetDetailed = async () => ({
      resolution: { status: 'ok', target },
      issues: [],
    });
    vscode.commands.executeCommand = async () => [project.toString()];
    spotbugsClient.runSpotBugsAnalysis = async () => JSON.stringify({ results: [] });

    const getProjectScope = async () => {
      const result = await service.analyzeFileDetailed(
        { getAnalysisSettings: () => ({ effort: 'default' }) } as any,
        { kind: 'project', resource: project },
      );
      const scope = result.context.diagnosticScope;
      assert.ok(scope?.kind === 'source-roots');
      return scope;
    };
    const scope = await getProjectScope();
    assert.strictEqual(scope.projectUri.fsPath, project.fsPath);
    assert.deepStrictEqual(
      scope.externalRoots?.map((root) => root.path),
      [external, shared],
    );
    assert.deepStrictEqual(
      scope.uris.map((uri) => uri.fsPath),
      [selected],
    );

    target.unit.inputs = [primaryInput];
    target.unit.targetSourceRoots = [selected];
    assert.deepStrictEqual((await getProjectScope()).externalRoots, []);
    vscode.commands.executeCommand = async () => [];
    assert.strictEqual((await getProjectScope()).externalRoots, undefined);
  });

  it('returns resolution issues through analyzeFileDetailed', async () => {
    resolverModule.resolveFileAnalysisTargetDetailed = (async () => ({
      resolution: {
        status: 'no-class-targets',
        errorCode: 'NO_CLASS_TARGETS',
        message: 'No class targets',
      },
      issues: [
        {
          code: 'OUTPUT_FALLBACK_USED',
          level: 'info',
          source: 'target-resolution',
          phase: 'output-fallback',
          message:
            'Output folder fallback was used because Java build output metadata was unavailable or unusable for the selected target.',
        },
      ],
    })) as typeof resolverModule.resolveFileAnalysisTargetDetailed;

    const detailed = await service.analyzeFileDetailed(
      { getAnalysisSettings: () => ({ effort: 'default' }) } as any,
      { kind: 'source', resource: vscode.Uri.file('/workspace/src/Foo.java') as any },
    );
    assert.deepStrictEqual(
      detailed.context.resolutionIssues.map((issue) => issue.code),
      ['OUTPUT_FALLBACK_USED'],
    );
    assert.strictEqual(detailed.outcome.failure?.code, 'NO_CLASS_TARGETS');
  });

  it('preserves file and folder diagnostic scopes and returns native SARIF for the selected file', async () => {
    const fileUri = vscode.Uri.file('/workspace/src/Foo.java') as any;
    const folderUri = vscode.Uri.file('/workspace/src') as any;
    const config = { getAnalysisSettings: () => ({ effort: 'default' }) } as any;
    const ruleId = 'NP_ALWAYS_NULL';
    const nativeSarif = JSON.stringify({ version: '2.1.0', runs: [{ results: [{ ruleId }] }] });
    const token = { isCancellationRequested: false } as any;
    let receivedToken: unknown;

    resolverModule.resolveFileAnalysisTargetDetailed = (async (uri, actualToken) => {
      assert.strictEqual(actualToken, token);
      return {
        resolution: {
          status: 'ok',
          target: analysisTarget(uri.fsPath, uri, {
            resolutionRoots: ['/workspace/build/classes'],
            runtimeClasspaths: ['/workspace/build/classes'],
            sourcepaths: ['/workspace/src'],
            diagnosticScope: { kind: uri.fsPath === folderUri.fsPath ? 'folder' : 'file', uri },
          }),
        },
        issues: [],
      };
    }) as typeof resolverModule.resolveFileAnalysisTargetDetailed;
    spotbugsClient.runSpotBugsAnalysis = (async (request, actualToken) => {
      receivedToken = actualToken;
      assert.strictEqual(request.payload.includeBaselineXml, undefined);
      assert.strictEqual(request.payload.includeAnalyzedClassNames, undefined);
      return JSON.stringify({
        results: [{ type: ruleId, fullPath: fileUri.fsPath }],
        nativeSarif,
        warnings:
          request.targetPath === folderUri.fsPath
            ? [{ code: 'PLUGIN_CLEANUP_FAILED', message: 'Could not delete plugin jar' }]
            : [{ code: 'ANALYSIS_INCOMPLETE', message: 'Missing class' }],
      });
    }) as typeof spotbugsClient.runSpotBugsAnalysis;

    const result = await service.analyzeFileDetailed(
      config,
      { kind: 'source', resource: fileUri },
      token,
    );

    assert.strictEqual(receivedToken, token);
    assert.strictEqual(result.context.diagnosticScope?.kind, 'file');
    assert.strictEqual(result.context.diagnosticScope?.uri.fsPath, fileUri.fsPath);
    assert.strictEqual(result.reportRuns.length, 1);
    const [run] = result.reportRuns;
    assert.strictEqual(run.projectUri, fileUri.toString());
    assert.strictEqual(run.analysisIncomplete, true);
    assert.strictEqual(run.analysisStatus, undefined);
    assert.strictEqual(run.nativeSarif, nativeSarif);
    assert.strictEqual(run.findings.length, 1);
    assert.strictEqual(run.findings[0].type, ruleId);
    assert.strictEqual(run.findings[0], result.outcome.findings[0]);

    const folderResult = await service.analyzeFileDetailed(
      config,
      { kind: 'source', resource: folderUri },
      token,
    );
    assert.strictEqual(folderResult.reportRuns[0].analysisIncomplete, undefined);
    assert.strictEqual(folderResult.context.diagnosticScope?.kind, 'folder');
    assert.strictEqual(folderResult.context.diagnosticScope?.uri.fsPath, folderUri.fsPath);
  });

  it('reports projects without class targets as skipped and preserves their resolution issues', async () => {
    const config = { getAnalysisSettings: () => ({ effort: 'default' }) } as any;
    vscode.l10n.t = (message) => `translated: ${message}`;
    resolverModule.resolveProjectAnalysisTargetDetailed = async (projectUri) => {
      const isProjectA = projectUri.toString().includes('project-a');
      return {
        resolution: {
          status: 'no-class-targets',
          errorCode: NO_CLASS_TARGETS_CODE,
          reason: isProjectA ? 'test-only' : 'no-usable-output',
          message: `No classes for ${projectUri.toString()}`,
        },
        issues: [
          {
            code: isProjectA ? 'JAVA_LS_REQUEST_FAILED' : 'JAVA_LS_EMPTY_RUNTIME_CLASSPATH',
            level: 'warn',
            source: 'java-ls',
            phase: 'get-classpaths',
            message: 'Resolution issue',
          },
        ],
      };
    };

    const detailed = await service.analyzeWorkspaceFromProjectsDetailed(
      config,
      vscode.Uri.file('/workspace') as any,
      ['file:///workspace/project-a', 'file:///workspace/project-b'],
    );
    assert.deepStrictEqual(
      detailed.context.resolutionIssues.map((issue) => issue.code),
      ['JAVA_LS_REQUEST_FAILED', 'JAVA_LS_EMPTY_RUNTIME_CLASSPATH'],
    );
    assert.deepStrictEqual(
      detailed.results.map((project) => projectReportRun(project).analysisStatus),
      ['skipped', 'skipped'],
    );
    const [testOnly, missing] = detailed.results;
    assert.strictEqual(testOnly.skipReason, 'test-only');
    assert.strictEqual(
      testOnly.error,
      'translated: Only test sources are registered. Project analysis skips test sources.',
    );
    assert.strictEqual(missing.skipReason, 'no-usable-output');
    assert.strictEqual(missing.error, `translated: No classes for ${missing.projectUri}`);

    const single = await service.analyzeFileDetailed(config, {
      kind: 'project',
      resource: vscode.Uri.parse(testOnly.projectUri) as unknown as Uri,
    });
    assert.strictEqual(single.outcome.failure?.message, testOnly.error);
  });

  it('keeps class coverage after a source lookup failure in a complete run', async () => {
    const config = { getAnalysisSettings: () => ({ effort: 'default' }) } as any;
    const resource = vscode.Uri.file('/app/src/test/java') as unknown as Uri;
    const folderOwner = {
      folder: resource,
      realFolder: '/app/src/main/java',
      outputRoot: '/app/bin',
      roots: [{ root: resource.fsPath, canLink: true }],
    };
    const scope = { kind: 'folder' as const, uri: resource, folderOwner };
    const target = analysisTarget(resource.fsPath, resource, { diagnosticScope: scope });
    resolverModule.resolveFileAnalysisTargetDetailed = async () => ({
      resolution: {
        status: 'ok',
        target: {
          ...target,
          unit: { ...target.unit, sourceLookup: { project: { fallback: 'unavailable' } } },
          isJavaSourceDirectory: true,
        },
      },
      issues: [],
    });
    const analyzedClassNames = ['demo.Different', 'demo.Stable'];
    const run = (response = {}) => {
      spotbugsClient.runSpotBugsAnalysis = async (request) => {
        assert.strictEqual(request.payload.includeAnalyzedClassNames, true);
        return JSON.stringify({
          results: [],
          stats: { targetCount: 2 },
          reportSummary: { analyzedClassCount: 2, analyzedClassNames },
          ...response,
        });
      };
      return service.analyzeFileDetailed(config, { kind: 'source', resource });
    };
    const complete = await run();
    const checkedScope = { ...scope, analyzedClassNames: new Set(analyzedClassNames) };
    assert.deepStrictEqual(complete.context.diagnosticScope, checkedScope);
    assert.deepStrictEqual(complete.reportRuns[0].summary, { analyzedClassCount: 2 });
    const legacy = await run({ reportSummary: { analyzedClassCount: 2 } });
    assert.deepStrictEqual(legacy.context.diagnosticScope, scope);
    const noCount = await run({ stats: {} });
    assert.deepStrictEqual(noCount.context.diagnosticScope, scope);
    const partialScope = { ...scope, preserveUnreported: true };
    const incomplete = await run({
      warnings: [{ code: 'ANALYSIS_INCOMPLETE', message: 'Missing class' }],
    });
    assert.deepStrictEqual(incomplete.context.diagnosticScope, partialScope);
    const partial = await run({
      results: [{ type: 'NP_ALWAYS_NULL', fullPath: '/app/src/test/java/demo/Stable.java' }],
      errors: [{ code: 'ANALYSIS_FAILED', message: 'Partial results' }],
    });
    assert.strictEqual(partial.outcome.failure, undefined);
    assert.deepStrictEqual(partial.context.diagnosticScope, partialScope);
    const mixed = await run({
      results: [
        { type: 'NP_ALWAYS_NULL', realSourcePath: 'demo/Missing.java' },
        { type: 'NP_ALWAYS_NULL', fullPath: '/app/src/test/java/demo/Stable.java' },
      ],
    });
    assert.strictEqual(mixed.outcome.findings[0].location.sourceResolution, 'unresolved');
    assert.ok(mixed.outcome.findings[1].location.fullPath);
    assert.deepStrictEqual(mixed.context.diagnosticScope, checkedScope);
  });

  it('skips projects, Java source folders and deferred files when the runner resolves no targets', async () => {
    const config = { getAnalysisSettings: () => ({ effort: 'default' }) } as any;
    const project = vscode.Uri.file('/workspace/app') as any;
    const resolve = (kind: 'source' | 'artifact') => ({
      resolution: {
        status: 'ok' as const,
        target: analysisTarget(project.fsPath, project, {
          kind,
          diagnosticScope: { kind: 'folder', uri: project },
        }),
      },
      issues: [],
    });
    resolverModule.resolveProjectAnalysisTargetDetailed = async () => resolve('source');
    resolverModule.resolveFileAnalysisTargetDetailed = async (_uri, _token, kind) =>
      resolve(kind ?? 'source');
    vscode.commands.executeCommand = async () => [project.toString()];
    spotbugsClient.runSpotBugsAnalysis = async () =>
      JSON.stringify({ results: [], stats: { targetCount: 0 } });

    const single = await service.analyzeFileDetailed(config, {
      kind: 'project',
      resource: project,
    });
    assert.strictEqual(single.outcome.failure?.code, NO_CLASS_TARGETS_CODE);
    assert.strictEqual(single.outcome.failure?.message, NO_CLASS_TARGETS_MESSAGE);
    assert.strictEqual(single.outcome.stats?.targetCount, 0);
    assert.strictEqual(single.reportRuns[0].analysisStatus, 'skipped');

    resolverModule.resolveProjectAnalysisTargetDetailed = async () => resolve('artifact');
    const workspace = await service.analyzeWorkspaceFromProjectsDetailed(config, project, [
      project.toString(),
    ]);
    assert.strictEqual(projectReportRun(workspace.results[0]).analysisStatus, 'skipped');

    for (const kind of ['source', 'artifact'] as const) {
      const direct = await service.analyzeFileDetailed(config, { kind, resource: project });
      assert.strictEqual(direct.outcome.failure, undefined);
    }

    const file = vscode.Uri.file('/workspace/app/src/demo/Definitions.java') as unknown as Uri;
    const folder = vscode.Uri.file('/workspace/app/src/demo') as unknown as Uri;
    const deferredFile = analysisTarget(file.fsPath, file, { kind: 'compilation-unit' });
    const sourceFolder = {
      ...analysisTarget(folder.fsPath, folder, {
        diagnosticScope: { kind: 'folder', uri: folder },
      }),
      isJavaSourceDirectory: true,
    };
    resolverModule.resolveFileAnalysisTargetDetailed = async (uri) => ({
      resolution: {
        status: 'ok',
        target: uri.fsPath === folder.fsPath ? sourceFolder : deferredFile,
      },
      issues: [],
    });
    const deferred = await service.analyzeFileDetailed(config, { kind: 'source', resource: file });
    assert.strictEqual(deferred.outcome.failure?.code, NO_CLASS_TARGETS_CODE);
    assert.match(
      deferred.outcome.failure?.message ?? '',
      /rebuild the project with the Java extension/,
    );
    assert.strictEqual(deferred.reportRuns[0].analysisStatus, 'skipped');

    const empty = await service.analyzeFileDetailed(config, { kind: 'source', resource: folder });
    assert.strictEqual(empty.outcome.failure?.code, NO_CLASS_TARGETS_CODE);
    assert.strictEqual(empty.outcome.failure?.message, NO_CLASS_TARGETS_MESSAGE);
    assert.strictEqual(empty.reportRuns[0].analysisStatus, 'skipped');

    for (const stats of [{ targetCount: 1 }, {}]) {
      spotbugsClient.runSpotBugsAnalysis = async () => JSON.stringify({ results: [], stats });
      for (const resource of [file, folder]) {
        const clean = await service.analyzeFileDetailed(config, { kind: 'source', resource });
        assert.strictEqual(clean.outcome.failure, undefined);
      }
    }

    // A zero-target result is skipped even if the backend also reported an incomplete analysis.
    spotbugsClient.runSpotBugsAnalysis = async () =>
      JSON.stringify({
        results: [],
        stats: { targetCount: 0 },
        warnings: [{ code: 'ANALYSIS_INCOMPLETE', message: 'Missing class' }],
      });
    const skipped = await service.analyzeWorkspaceFromProjectsDetailed(config, project, [
      project.toString(),
    ]);
    assert.strictEqual(skipped.results[0].analysisIncomplete, true);
    assert.strictEqual(skipped.results[0].skipReason, undefined);
    const report = projectReportRun(skipped.results[0]);
    assert.strictEqual(report.analysisStatus, 'skipped');
    assert.strictEqual(report.analysisIncomplete, undefined);
  });

  it('keeps workspace warnings and marks only incomplete projects in reports', async () => {
    resolverModule.resolveProjectAnalysisTargetDetailed = (async (projectUri) => ({
      resolution: {
        status: 'ok',
        target: analysisTarget(
          `/workspace/${projectUri.toString().split('/').pop()}/target/classes`,
          projectUri,
          {
            resolutionRoots: ['/workspace/project/target/classes'],
            runtimeClasspaths: ['/workspace/project/target/classes'],
            sourcepaths: ['/workspace/project/src/main/java'],
          },
        ),
      },
      issues: [],
    })) as typeof resolverModule.resolveProjectAnalysisTargetDetailed;
    const warnings = [
      { code: 'PLUGIN_CLEANUP_FAILED', message: 'Could not delete plugin jar' },
      { code: 'ANALYSIS_INCOMPLETE', message: 'Missing class' },
    ];
    spotbugsClient.runSpotBugsAnalysis = (async (request) =>
      JSON.stringify({
        results: [],
        warnings: request.targetPath.includes('project-a') ? warnings : [warnings[0]],
        stats: {
          target: request.targetPath,
          durationMs: 4,
        },
      })) as typeof spotbugsClient.runSpotBugsAnalysis;

    const result = await service.analyzeWorkspaceFromProjectsDetailed(
      { getAnalysisSettings: () => ({ effort: 'default' }) } as any,
      vscode.Uri.file('/workspace') as any,
      ['file:///workspace/project-a', 'file:///workspace/project-b'],
    );

    assert.deepStrictEqual(result.context.projectWarnings, [
      ...warnings.map((warning) => ({ projectUri: 'file:///workspace/project-a', warning })),
      { projectUri: 'file:///workspace/project-b', warning: warnings[0] },
    ]);
    assert.deepStrictEqual(result.results, [
      {
        projectUri: 'file:///workspace/project-a',
        findings: [],
        analysisIncomplete: true,
      },
      { projectUri: 'file:///workspace/project-b', findings: [] },
    ]);
    const [partial, complete] = result.results.map(projectReportRun);
    assert.strictEqual(partial.analysisIncomplete, true);
    assert.strictEqual(partial.analysisStatus, undefined);
    assert.strictEqual(complete.analysisIncomplete, undefined);
  });

  it('snapshots analysis settings for every project before a workspace run', async () => {
    const receivedEfforts: string[] = [];
    const settingsResources: string[] = [];
    const events: string[] = [];
    let configuredEffort = 'min';
    const detectors = { ['example.Core']: false };
    const directory = await mkdtemp(path.join(os.tmpdir(), 'spotbugs-snapshot-'));
    const pluginPath = path.join(directory, 'plugin.jar');
    await writeFile(pluginPath, '');
    const plugins = [{ path: pluginPath, detectors: { ['example.Custom']: true } }];
    const baselineXml = '<BugCollection/>';

    resolverModule.resolveProjectAnalysisTargetDetailed = (async (projectUri) => {
      const project = projectUri.toString().split('/').pop();
      events.push(`resolve:${project}`);
      detectors['example.Core'] = true;
      plugins[0].detectors['example.Custom'] = false;
      return {
        resolution: {
          status: 'ok',
          target: analysisTarget(`/workspace/${project}/classes`, projectUri),
        },
        issues: [],
      };
    }) as typeof resolverModule.resolveProjectAnalysisTargetDetailed;
    spotbugsClient.runSpotBugsAnalysis = (async (request) => {
      events.push(`execute:${request.targetPath}`);
      receivedEfforts.push(request.payload.effort);
      assert.deepStrictEqual(request.payload.detectors, { ['example.Core']: false });
      assert.deepStrictEqual(request.payload.plugins?.[0].detectors, { ['example.Custom']: true });
      assert.strictEqual(request.payload.includeBaselineXml, true);
      configuredEffort = 'max';
      return JSON.stringify({ results: [], baselineXml });
    }) as typeof spotbugsClient.runSpotBugsAnalysis;

    const result = await service
      .analyzeWorkspaceFromProjectsDetailed(
        {
          getAnalysisSettings: (resource: { toString(): string }, kind: string) => {
            assert.strictEqual(kind, 'project');
            const resourceString = resource?.toString() ?? '';
            settingsResources.push(resourceString);
            events.push(`settings:${resourceString.split('/').pop()}`);
            return { effort: configuredEffort, detectors, plugins };
          },
        } as any,
        vscode.Uri.file('/workspace') as any,
        ['file:///workspace/project-a', 'file:///workspace/project-b'],
        {
          onStart: (_, { uri }) => events.push(`start:${uri.split('/').pop()}`),
          onResult: (_, { projectUri }) => events.push(`result:${projectUri.split('/').pop()}`),
        },
      )
      .finally(() => rm(directory, { recursive: true, force: true }));

    assert.deepStrictEqual(settingsResources, [
      'file:///workspace/project-a',
      'file:///workspace/project-b',
    ]);
    assert.deepStrictEqual(receivedEfforts, ['min', 'min']);
    assert.ok(result.results.every((project) => project.baselineXml === baselineXml));
    assert.deepStrictEqual(events, [
      'settings:project-a',
      'settings:project-b',
      'resolve:project-a',
      'resolve:project-b',
      'start:project-a',
      'execute:/workspace/project-a/classes',
      'result:project-a',
      'start:project-b',
      'execute:/workspace/project-b/classes',
      'result:project-b',
    ]);
  });

  it('preserves file resolution issues when analysis execution throws after target resolution', async () => {
    resolverModule.resolveFileAnalysisTargetDetailed = (async () => ({
      resolution: {
        status: 'ok',
        target: analysisTarget(
          '/workspace/build/classes',
          vscode.Uri.file('/workspace/src/Foo.java') as any,
          {
            resolutionRoots: ['/workspace/build/classes'],
            runtimeClasspaths: ['/workspace/build/classes'],
            sourcepaths: ['/workspace/src/main/java'],
          },
        ),
      },
      issues: [
        {
          code: 'JAVA_LS_REQUEST_FAILED',
          level: 'warn',
          source: 'java-ls',
          phase: 'get-classpaths',
          message: 'Java LS classpath lookup failed.',
        },
      ],
    })) as typeof resolverModule.resolveFileAnalysisTargetDetailed;
    spotbugsClient.runSpotBugsAnalysis = (async () => {
      throw new Error('analysis boom');
    }) as typeof spotbugsClient.runSpotBugsAnalysis;

    const result = await service.analyzeFileDetailed(
      { getAnalysisSettings: () => ({ effort: 'default' }) } as any,
      { kind: 'source', resource: vscode.Uri.file('/workspace/src/Foo.java') as any },
    );

    assert.deepStrictEqual(
      result.context.resolutionIssues.map((issue) => issue.code),
      ['JAVA_LS_REQUEST_FAILED'],
    );
    assert.deepStrictEqual(result.outcome.findings, []);
    assert.strictEqual(result.outcome.failure?.kind, 'analysis-error');
    assert.strictEqual(result.outcome.failure?.level, 'error');
    assert.strictEqual(result.outcome.failure?.code, 'ANALYSIS_FAILED');
    assert.strictEqual(result.outcome.failure?.message, 'SpotBugs analysis failed: analysis boom');
    assert.strictEqual(result.outcome.targetPath, '/workspace/build/classes');
  });

  it('preserves workspace/project resolution issues when analysis execution throws after target resolution', async () => {
    resolverModule.resolveProjectAnalysisTargetDetailed = (async (projectUri) => ({
      resolution: {
        status: 'ok',
        target: analysisTarget(
          `/workspace/out/${projectUri.toString().split('/').pop()}`,
          projectUri,
          {
            resolutionRoots: ['/workspace/out'],
            runtimeClasspaths: ['/workspace/out'],
            sourcepaths: ['/workspace/src'],
          },
        ),
      },
      issues: [
        {
          code: projectUri.toString().includes('project-a')
            ? 'JAVA_LS_REQUEST_FAILED'
            : 'OUTPUT_FALLBACK_USED',
          level: projectUri.toString().includes('project-a') ? 'warn' : 'info',
          source: projectUri.toString().includes('project-a') ? 'java-ls' : 'target-resolution',
          phase: projectUri.toString().includes('project-a') ? 'get-classpaths' : 'output-fallback',
          message: 'Resolution issue',
        },
      ],
    })) as typeof resolverModule.resolveProjectAnalysisTargetDetailed;
    spotbugsClient.runSpotBugsAnalysis = (async () => {
      throw new Error('analysis boom');
    }) as typeof spotbugsClient.runSpotBugsAnalysis;

    const result = await service.analyzeWorkspaceFromProjectsDetailed(
      { getAnalysisSettings: () => ({ effort: 'default' }) } as any,
      vscode.Uri.file('/workspace') as any,
      ['file:///workspace/project-a', 'file:///workspace/project-b'],
    );

    assert.deepStrictEqual(
      result.context.resolutionIssues.map((issue) => issue.code),
      ['JAVA_LS_REQUEST_FAILED', 'OUTPUT_FALLBACK_USED'],
    );
    assert.deepStrictEqual(
      result.results.map((project) => project.error),
      ['SpotBugs analysis failed: analysis boom', 'SpotBugs analysis failed: analysis boom'],
    );
  });

  it('stops workspace analysis when backend returns ANALYSIS_CANCELLED envelopes', async () => {
    const analyzedTargets: string[] = [];

    resolverModule.resolveProjectAnalysisTargetDetailed = (async (projectUri) => ({
      resolution: {
        status: 'ok',
        target: analysisTarget(
          `/workspace/${projectUri.toString().split('/').pop()}/target/classes`,
          projectUri,
          {
            resolutionRoots: ['/workspace/project/target/classes'],
            runtimeClasspaths: ['/workspace/project/target/classes'],
            sourcepaths: ['/workspace/project/src/main/java'],
          },
        ),
      },
      issues: [],
    })) as typeof resolverModule.resolveProjectAnalysisTargetDetailed;
    spotbugsClient.runSpotBugsAnalysis = (async (request) => {
      analyzedTargets.push(request.targetPath);
      return JSON.stringify({
        results: [],
        errors: [
          {
            code: 'ANALYSIS_CANCELLED',
            message: 'Command cancelled',
          },
        ],
        stats: {
          target: '/workspace/project-a/target/classes',
          targetCount: 0,
          durationMs: 4,
          spotbugsVersion: '4.8.3',
        },
      });
    }) as typeof spotbugsClient.runSpotBugsAnalysis;

    const result = await service.analyzeWorkspaceFromProjectsDetailed(
      { getAnalysisSettings: () => ({ effort: 'default' }) } as any,
      vscode.Uri.file('/workspace') as any,
      ['file:///workspace/project-a', 'file:///workspace/project-b'],
    );

    assert.strictEqual(result.cancelled, true);
    assert.strictEqual(result.results.length, 1);
    assert.strictEqual(result.results[0].projectUri, 'file:///workspace/project-a');
    assert.strictEqual(result.results[0].errorCode, 'ANALYSIS_CANCELLED');
    assert.deepStrictEqual(analyzedTargets, ['/workspace/project-a/target/classes']);
  });

  it('treats a rejected backend request as cancellation when the token is cancelled', async () => {
    const token = { isCancellationRequested: false } as any;
    const analyzedTargets: string[] = [];
    const reportedProjects: string[] = [];

    resolverModule.resolveProjectAnalysisTargetDetailed = (async (projectUri) => ({
      resolution: {
        status: 'ok',
        target: analysisTarget(
          `/workspace/${projectUri.toString().split('/').pop()}/target/classes`,
          projectUri,
        ),
      },
      issues: [],
    })) as typeof resolverModule.resolveProjectAnalysisTargetDetailed;
    spotbugsClient.runSpotBugsAnalysis = (async (request, receivedToken) => {
      analyzedTargets.push(request.targetPath);
      assert.strictEqual(receivedToken, token);
      token.isCancellationRequested = true;
      throw new Error('request cancelled');
    }) as typeof spotbugsClient.runSpotBugsAnalysis;

    const result = await service.analyzeWorkspaceFromProjectsDetailed(
      { getAnalysisSettings: () => ({ effort: 'default' }) } as any,
      vscode.Uri.file('/workspace') as any,
      ['file:///workspace/project-a', 'file:///workspace/project-b'],
      { onResult: (_, { projectUri }) => reportedProjects.push(projectUri) },
      token,
    );

    assert.strictEqual(result.cancelled, true);
    assert.strictEqual(result.results.length, 1);
    assert.deepStrictEqual(reportedProjects, []);
    assert.deepStrictEqual(analyzedTargets, ['/workspace/project-a/target/classes']);
  });

  it('stops after project resolution when the token becomes cancelled', async () => {
    const token = { isCancellationRequested: false } as any;
    const events: string[] = [];

    resolverModule.resolveProjectAnalysisTargetDetailed = (async (projectUri) => {
      events.push(`resolve:${projectUri.toString().split('/').pop()}`);
      token.isCancellationRequested = true;
      return {
        resolution: {
          status: 'ok',
          target: analysisTarget('/workspace/project-a/classes', projectUri),
        },
        issues: [],
      };
    }) as typeof resolverModule.resolveProjectAnalysisTargetDetailed;
    spotbugsClient.runSpotBugsAnalysis = (async () => {
      events.push('execute');
      return undefined;
    }) as typeof spotbugsClient.runSpotBugsAnalysis;

    const result = await service.analyzeWorkspaceFromProjectsDetailed(
      {
        getAnalysisSettings: (resource?: { toString(): string }) => {
          events.push(`settings:${resource?.toString().split('/').pop()}`);
          return { effort: 'default' };
        },
      } as any,
      vscode.Uri.file('/workspace') as any,
      ['file:///workspace/project-a', 'file:///workspace/project-b'],
      {
        onStart: (_, { uri }) => events.push(`start:${uri.split('/').pop()}`),
        onResult: () => events.push('result'),
      },
      token,
    );

    assert.strictEqual(result.cancelled, true);
    assert.deepStrictEqual(
      result.results.map((project) => project.errorCode),
      ['ANALYSIS_CANCELLED'],
    );
    assert.deepStrictEqual(events, [
      'settings:project-a',
      'settings:project-b',
      'resolve:project-a',
    ]);
  });
});
