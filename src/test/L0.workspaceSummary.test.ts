import * as assert from 'assert';
import { NO_CLASS_TARGETS_CODE } from '../workspace/analysisTargetCodes';
import type { ProjectResult } from '../services/projectResult';
import { installVscodeMock } from './helpers/mockVscode';

installVscodeMock();
const { buildWorkspaceCompletionNotices } =
  require('../orchestration/workspaceSummary') as typeof import('../orchestration/workspaceSummary');

const retainedDiagnosticsMessage =
  'Earlier diagnostics remain in Problems. Reanalyze the original files, folders, or artifacts to refresh them.';

function makeProjectResult(overrides: Partial<ProjectResult> = {}): ProjectResult {
  return {
    projectUri: 'file:///workspace/project',
    findings: [],
    ...overrides,
  };
}

describe('workspaceSummary', () => {
  it('reports missing compiled classes when all projects are skipped', () => {
    const notices = buildWorkspaceCompletionNotices(
      [
        makeProjectResult({ error: 'no compiled classes', errorCode: NO_CLASS_TARGETS_CODE }),
        makeProjectResult({ error: 'no compiled classes', errorCode: NO_CLASS_TARGETS_CODE }),
      ],
      0,
    );

    assert.deepStrictEqual(notices, [
      {
        level: 'warn',
        message:
          'SpotBugs could not find compiled classes to analyze. Run a manual build, then try again.',
      },
    ]);
  });

  it('explains test-only skips without suggesting a build or reporting a clean workspace', () => {
    const testOnly = makeProjectResult({
      errorCode: NO_CLASS_TARGETS_CODE,
      skipReason: 'test-only',
    });
    assert.deepStrictEqual(buildWorkspaceCompletionNotices([testOnly, testOnly], 0), [
      {
        level: 'warn',
        message: 'Skipped 2 of 2 projects because only test sources are registered.',
      },
    ]);
    assert.deepStrictEqual(buildWorkspaceCompletionNotices([makeProjectResult(), testOnly], 0), [
      {
        level: 'warn',
        message: 'Skipped 1 of 2 projects because only test sources are registered.',
      },
      {
        level: 'info',
        message: 'SpotBugs: Workspace analysis completed - No issues found in analyzed projects.',
      },
    ]);
  });

  it('counts mixed skip reasons with and without failed projects', () => {
    const testOnly = makeProjectResult({
      errorCode: NO_CLASS_TARGETS_CODE,
      skipReason: 'test-only',
    });
    const missing = makeProjectResult({
      errorCode: NO_CLASS_TARGETS_CODE,
      skipReason: 'no-usable-output',
    });
    const noTargets = makeProjectResult({ errorCode: NO_CLASS_TARGETS_CODE });
    const projectWarnings = [
      {
        projectUri: noTargets.projectUri,
        warning: { code: 'ANALYSIS_INCOMPLETE', message: 'Missing class' },
      },
    ];
    assert.deepStrictEqual(
      buildWorkspaceCompletionNotices([noTargets, testOnly], 0, { projectWarnings }),
      [
        {
          level: 'warn',
          message:
            'Skipped 2 of 2 projects. Test sources only: 1. No classes to analyze: 1.' +
            ' Projects with warnings: 1. See the SpotBugs output for details.',
        },
      ],
    );

    const skipped = [testOnly, missing, noTargets];
    const message = 'Skipped 3 of 4 projects. Test sources only: 1. No classes to analyze: 2.';
    const [warning, success] = buildWorkspaceCompletionNotices(
      [...skipped, makeProjectResult()],
      0,
    );
    assert.deepStrictEqual(warning, { level: 'warn', message });
    assert.strictEqual(success.level, 'info');

    const failed = makeProjectResult({ error: 'analysis failed' });
    assert.deepStrictEqual(buildWorkspaceCompletionNotices([failed, ...skipped], 0), [
      {
        level: 'error',
        message: `SpotBugs: Workspace analysis failed. Failed projects: 1. ${message} See the SpotBugs view for project errors.`,
      },
    ]);
  });

  it('keeps skip warnings plus success summary when only skipped and successful projects exist', () => {
    const projects = [
      makeProjectResult({ findings: [{ patternId: 'X', location: {} }] }),
      makeProjectResult({ error: 'no compiled classes', errorCode: NO_CLASS_TARGETS_CODE }),
    ];
    const notices = buildWorkspaceCompletionNotices(projects, 1);

    assert.deepStrictEqual(notices, [
      {
        level: 'warn',
        message:
          'Skipped 1 of 2 projects because no compiled classes were found. Run a manual build, then try again.',
      },
      {
        level: 'info',
        message: 'SpotBugs: Workspace analysis completed. Findings: 1.',
      },
    ]);

    assert.deepStrictEqual(
      buildWorkspaceCompletionNotices(projects, 1, { retainedDiagnostics: 'standalone' }),
      [
        notices[0],
        { level: 'info', message: `${notices[1].message} ${retainedDiagnosticsMessage}` },
      ],
    );
  });

  it('limits the zero-finding summary to analyzed projects when another project was skipped', () => {
    const projects = [
      makeProjectResult(),
      makeProjectResult({ error: 'no compiled classes', errorCode: NO_CLASS_TARGETS_CODE }),
    ];

    const notices = buildWorkspaceCompletionNotices(projects, 0);
    assert.deepStrictEqual(notices, [
      {
        level: 'warn',
        message:
          'Skipped 1 of 2 projects because no compiled classes were found. Run a manual build, then try again.',
      },
      {
        level: 'info',
        message: 'SpotBugs: Workspace analysis completed - No issues found in analyzed projects.',
      },
    ]);

    assert.deepStrictEqual(
      buildWorkspaceCompletionNotices(projects, 0, { retainedDiagnostics: 'standalone' }),
      [
        notices[0],
        { level: 'info', message: `${notices[1].message} ${retainedDiagnosticsMessage}` },
      ],
    );
  });

  it('keeps partial-success summaries with and without Java LS notices', () => {
    const makeProjects = () => [
      makeProjectResult({ findings: [{ patternId: 'X', location: {} }] }),
      makeProjectResult({ error: 'bad aux classpath', errorCode: 'CFG_AUX_CLASSPATH_NOT_FOUND' }),
    ];
    const expectedSummary = [
      {
        level: 'warn',
        message:
          'SpotBugs: Analysis completed. Failed projects: 1. Findings in successful projects: 1.',
      },
    ];
    assert.deepStrictEqual(buildWorkspaceCompletionNotices(makeProjects(), 1), expectedSummary);
    assert.deepStrictEqual(
      buildWorkspaceCompletionNotices(makeProjects(), 1, {
        resolutionIssues: [
          {
            code: 'JAVA_LS_REQUEST_FAILED',
            level: 'warn',
            source: 'java-ls',
            phase: 'get-classpaths',
            message: 'Java LS classpath lookup failed.',
          },
        ],
      }),
      [
        ...expectedSummary,
        {
          level: 'warn',
          code: 'JAVA_LS_REQUEST_FAILED',
          message:
            'SpotBugs: Java project metadata lookup failed; analysis continued with fallback behavior.',
        },
      ],
    );
  });

  it('counts successful projects in the total when failures and skips occur together', () => {
    const projects = [
      makeProjectResult(),
      makeProjectResult({ error: 'analysis failed' }),
      makeProjectResult({ error: 'another analysis failed' }),
      makeProjectResult({ errorCode: NO_CLASS_TARGETS_CODE }),
      makeProjectResult({ errorCode: NO_CLASS_TARGETS_CODE }),
    ];

    assert.deepStrictEqual(buildWorkspaceCompletionNotices(projects, 0), [
      {
        level: 'warn',
        message:
          'SpotBugs: Analysis completed. Failed projects: 2. Skipped 2 of 5 projects because no compiled classes were found. Successful projects produced no findings.',
      },
    ]);
  });

  it('keeps terminal failure summaries and suppresses Java LS notices', () => {
    const makeProjects = () => [
      makeProjectResult({ error: 'bad aux classpath', errorCode: 'CFG_AUX_CLASSPATH_NOT_FOUND' }),
      makeProjectResult({ error: 'no compiled classes', errorCode: NO_CLASS_TARGETS_CODE }),
    ];
    const expectedSummary = [
      {
        level: 'error',
        message:
          'SpotBugs: Workspace analysis failed. Failed projects: 1. Skipped 1 of 2 projects because no compiled classes were found. See the SpotBugs view for project errors.',
      },
    ];
    assert.deepStrictEqual(buildWorkspaceCompletionNotices(makeProjects(), 0), expectedSummary);
    assert.deepStrictEqual(
      buildWorkspaceCompletionNotices(makeProjects(), 0, {
        resolutionIssues: [
          {
            code: 'JAVA_LS_REQUEST_FAILED',
            level: 'warn',
            source: 'java-ls',
            phase: 'get-classpaths',
            message: 'Java LS classpath lookup failed.',
          },
          {
            code: 'JAVA_LS_NO_RESULT',
            level: 'warn',
            source: 'java-ls',
            phase: 'get-classpaths',
            message: 'Java LS classpath lookup returned no usable result.',
          },
        ],
      }),
      expectedSummary,
    );
  });

  it('returns the clean success summary when nothing failed and no findings were produced', () => {
    const notices = buildWorkspaceCompletionNotices([makeProjectResult()], 0);

    assert.deepStrictEqual(notices, [
      {
        level: 'info',
        message: 'SpotBugs: Workspace analysis completed - No issues found.',
      },
    ]);
  });

  it('counts only current findings and explains retained project diagnostics in the same notice', () => {
    const retained =
      'Problems still shows earlier diagnostics for projects that were not analyzed.';
    const options = { retainedDiagnostics: 'project' as const };
    const project = makeProjectResult();
    assert.deepStrictEqual(buildWorkspaceCompletionNotices([project], 0, options), [
      {
        level: 'info',
        message: `SpotBugs: Workspace analysis completed - No issues found in analyzed projects. ${retained}`,
      },
    ]);
    assert.deepStrictEqual(buildWorkspaceCompletionNotices([project], 2, options), [
      {
        level: 'info',
        message: `SpotBugs: Workspace analysis completed. Findings: 2. ${retained}`,
      },
    ]);
  });

  it('does not report a clean workspace when analysis is incomplete', () => {
    const project = makeProjectResult({ analysisIncomplete: true });
    const [summary] = buildWorkspaceCompletionNotices([project], 0);
    assert.strictEqual(
      summary.message,
      'SpotBugs: Workspace analysis completed - No findings reported.',
    );

    const projectWarnings = [
      {
        projectUri: project.projectUri,
        warning: {
          code: 'ANALYSIS_INCOMPLETE',
          message: 'Some checks may have been skipped.',
        },
      },
    ];
    const notices = buildWorkspaceCompletionNotices([project], 0, { projectWarnings });

    assert.deepStrictEqual(notices, [
      {
        level: 'warn',
        message:
          'SpotBugs: Workspace analysis completed - No findings reported. Projects with warnings: 1. See the SpotBugs output for details.',
      },
    ]);

    const complete = makeProjectResult({ projectUri: 'file:///workspace/other' });
    assert.deepStrictEqual(
      buildWorkspaceCompletionNotices([complete, project], 0, {
        projectWarnings,
        retainedDiagnostics: 'standalone',
      }),
      [{ level: 'warn', message: `${notices[0].message} ${retainedDiagnosticsMessage}` }],
    );
  });

  it('appends translated resolution notices while suppressing generic workspace fallback notices', () => {
    const notices = buildWorkspaceCompletionNotices([makeProjectResult()], 0, {
      resolutionIssues: [
        {
          code: 'JAVA_LS_EMPTY_PROJECT_LIST',
          level: 'info',
          source: 'project-discovery',
          phase: 'get-all-projects',
          message: 'Java LS reported no Java projects.',
        },
        {
          code: 'WORKSPACE_FALLBACK_USED',
          level: 'info',
          source: 'project-discovery',
          phase: 'workspace-fallback',
          message: 'Workspace-folder fallback was used for project discovery.',
        },
      ],
    });

    assert.deepStrictEqual(notices, [
      {
        level: 'info',
        message: 'SpotBugs: Workspace analysis completed - No issues found.',
      },
      {
        level: 'info',
        code: 'JAVA_LS_EMPTY_PROJECT_LIST',
        message:
          'SpotBugs: No Java projects were reported by the Java Language Server; workspace-folder analysis was used.',
      },
    ]);
  });

  it('dedupes repeated translated resolution notices in the final workspace summary', () => {
    const notices = buildWorkspaceCompletionNotices([makeProjectResult()], 0, {
      resolutionIssues: [
        {
          code: 'OUTPUT_FALLBACK_USED',
          level: 'info',
          source: 'target-resolution',
          phase: 'output-fallback',
          message:
            'Output folder fallback was used because Java build output metadata was unavailable or unusable for the selected target.',
        },
        {
          code: 'OUTPUT_FALLBACK_USED',
          level: 'info',
          source: 'target-resolution',
          phase: 'output-fallback',
          message:
            'Output folder fallback was used because Java build output metadata was unavailable or unusable for the selected target.',
        },
      ],
    });

    assert.deepStrictEqual(notices, [
      {
        level: 'info',
        message: 'SpotBugs: Workspace analysis completed - No issues found.',
      },
      {
        level: 'info',
        code: 'OUTPUT_FALLBACK_USED',
        message:
          'SpotBugs: Java build output metadata was unavailable or unusable for the selected target; output folder fallback was used.',
      },
    ]);
  });
});
