import * as path from 'path';
import {
  type CancellationToken,
  EventEmitter,
  l10n,
  ProgressLocation,
  type TextEditor,
  Uri,
  window,
  workspace,
} from 'vscode';
import type { AnalysisSettings, Config } from '../core/config';
import { formatAnalysisErrors } from '../model/analysisErrors';
import type { AnalysisExecutionUnit } from '../model/analysisExecutionUnit';
import type { AnalysisError } from '../model/analysisProtocol';
import { validateFilterFiles, validatePluginJars } from '../services/filterFileValidation';
import { JavaLsClient } from '../services/javaLsClient';
import {
  resolveProjectAnalysisTargetDetailed,
  type TargetResolutionResult,
} from '../workspace/analysisTargetResolver';
import { isPathInsideOrEqual, isWindowsPath } from '../workspace/pathIdentity';
import { selectJavaProject } from './analysis';

export const ENVIRONMENT_SCHEME = 'spotbugs-environment';

export function createAnalysisEnvironmentInspector(config: Pick<Config, 'getAnalysisSettings'>) {
  const reportsByUri = new Map<string, string>();
  const reportChanges = new EventEmitter<Uri>();
  let inspectionGeneration = 0;

  function updateReport(project: Uri, content: string): Uri {
    const reportUri = Uri.joinPath(project, 'SpotBugs Environment.txt').with({
      scheme: ENVIRONMENT_SCHEME,
    });
    reportsByUri.set(reportUri.toString(), content);
    reportChanges.fire(reportUri);
    return reportUri;
  }

  async function inspect(): Promise<void> {
    const generation = ++inspectionGeneration;
    const initialEditor = window.activeTextEditor;
    await window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: l10n.t('Inspecting SpotBugs analysis environment…'),
        cancellable: true,
      },
      (_, token) => runInspection(generation, initialEditor, token),
    );
  }

  async function runInspection(
    generation: number,
    initialEditor: TextEditor | undefined,
    token: CancellationToken,
  ): Promise<void> {
    const isCurrent = () =>
      generation === inspectionGeneration &&
      !token.isCancellationRequested &&
      window.activeTextEditor === initialEditor;
    try {
      const discovery = await JavaLsClient.getAllProjectsOutcome(token);
      if (!isCurrent()) return;
      if (discovery.status !== 'resolved') {
        const message =
          discovery.status === 'empty'
            ? l10n.t('No Java projects were found. Open a Java project and wait for it to load.')
            : l10n.t('Could not list Java projects. Check the Java language server and try again.');
        void window.showWarningMessage(message);
        return;
      }

      const project = await selectJavaProject(
        discovery.projectUris.map((uri) => Uri.parse(uri).fsPath),
        initialEditor?.document.uri,
        l10n.t('Select a Java project to inspect'),
        token,
      );
      if (!project || !isCurrent()) return;
      const settings = config.getAnalysisSettings(project, 'project');
      const targetResult = await resolveProjectAnalysisTargetDetailed(project, project, token);
      if (!isCurrent()) return;
      const fileIssues = await inspectConfiguredFiles(settings);
      if (!isCurrent()) return;
      const content = formatAnalysisEnvironment(project.fsPath, settings, targetResult, fileIssues);
      const reportUri = updateReport(project, content);
      const document = await workspace.openTextDocument(reportUri);
      if (!isCurrent()) return;
      await window.showTextDocument(document, { preview: true });
    } catch (error) {
      if (!isCurrent()) return;
      void window.showErrorMessage(
        l10n.t(
          'Could not inspect the SpotBugs environment. {0}',
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  return {
    inspect,
    onDidChange: reportChanges.event,
    provideTextDocumentContent: (uri: Uri) =>
      reportsByUri.get(uri.toString()) ??
      l10n.t('Run Inspect Analysis Environment to refresh this report.'),
    close(uri: Uri) {
      if (uri.scheme === ENVIRONMENT_SCHEME) reportsByUri.delete(uri.toString());
    },
    dispose() {
      inspectionGeneration++;
      reportChanges.dispose();
      reportsByUri.clear();
    },
  };
}

async function inspectConfiguredFiles(settings: AnalysisSettings): Promise<AnalysisError[]> {
  const checks = await Promise.all([
    validateFilterFiles('include', settings.includeFilterPaths ?? []),
    validateFilterFiles('exclude', settings.excludeFilterPaths ?? []),
    validateFilterFiles('baseline', settings.excludeBaselineBugsPaths ?? []),
    validatePluginJars(settings.plugins?.map((plugin) => plugin.path) ?? []),
  ]);
  return checks.filter((issue) => issue !== undefined);
}

function formatSourceMappings(
  projectPath: string,
  inputs: AnalysisExecutionUnit['inputs'],
): string[] {
  const pathApi = isWindowsPath(projectPath) ? path.win32 : path.posix;
  const displayPath = (value: string) =>
    isPathInsideOrEqual(projectPath, value) ? pathApi.relative(projectPath, value) || '.' : value;
  return inputs.flatMap((input) =>
    Object.entries(input.sourceOutputs ?? {}).map(
      ([source, output]) => `${displayPath(source)} → ${displayPath(output)}`,
    ),
  );
}

export function formatAnalysisEnvironment(
  projectPath: string,
  settings: AnalysisSettings,
  { resolution, issues }: TargetResolutionResult,
  fileIssues: readonly AnalysisError[] = [],
): string {
  const lines = [
    l10n.t('SpotBugs analysis environment'),
    projectPath,
    '',
    l10n.t('This inspection did not build the project or run SpotBugs.'),
  ];
  const appendSection = (title: string, values: readonly string[] = []) => {
    if (values.length) lines.push('', title, ...values.map((value) => `  ${value}`));
  };

  if (resolution.status === 'no-class-targets') {
    if (resolution.reason === 'test-only') {
      lines.push(
        '',
        l10n.t('Only test sources are registered. Project analysis skips test sources.'),
      );
    } else if (resolution.reason === 'no-usable-output') {
      lines.push(
        '',
        l10n.t('No usable build output found. Check the output directories and build the project.'),
      );
    } else {
      lines.push('', resolution.message);
    }
    appendSection(l10n.t('Declared output directories'), resolution.declaredOutputPaths);
  } else {
    const { inputs, environment } = resolution.target.unit;
    appendSection(
      l10n.t('Analysis inputs'),
      inputs.map(({ kind, path }) =>
        kind === 'source' ? l10n.t('Java source · {0}', path) : l10n.t('Artifact · {0}', path),
      ),
    );
    appendSection(
      l10n.t('Resolved output directories'),
      inputs.flatMap((input) => input.resolutionRoots ?? []),
    );
    appendSection(l10n.t('Declared source mappings'), formatSourceMappings(projectPath, inputs));
    lines.push(
      '',
      environment.runtimeClasspaths
        ? l10n.t('Runtime classpath entries · {0}', environment.runtimeClasspaths.length)
        : l10n.t('Runtime classpath unavailable'),
    );
  }

  const reportIssues = [...issues, settings.configurationError, ...fileIssues]
    .filter((issue) => issue !== undefined)
    .map((issue) => formatAnalysisErrors([issue]));
  appendSection(l10n.t('Resolution and configuration issues'), reportIssues);
  appendSection(l10n.t('Analysis settings'), [
    l10n.t(
      'File checks show the first access problem for each filter type and for enabled plugins. XML contents and plugin compatibility are checked during analysis.',
    ),
    `effort = ${settings.effort}`,
    `minimumConfidence = ${settings.minimumConfidence ?? 'default'}`,
    `priorityThreshold = ${settings.priorityThreshold ?? 'default'}`,
  ]);
  appendSection(l10n.t('Additional classpath entries'), settings.extraAuxClasspaths);
  appendSection(l10n.t('Include filters'), settings.includeFilterPaths);
  appendSection(l10n.t('Exclude filters'), settings.excludeFilterPaths);
  appendSection(l10n.t('Baseline filters'), settings.excludeBaselineBugsPaths);
  appendSection(
    l10n.t('Enabled plugins'),
    settings.plugins?.map((plugin) => plugin.path),
  );
  lines.push('', l10n.t('Review local paths before sharing this report.'));
  return lines.join('\n');
}
