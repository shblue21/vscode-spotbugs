import * as path from 'path';
import { Uri, type CancellationToken } from 'vscode';
import { Logger } from '../core/logger';
import {
  requestJavaClasspaths,
  requestJavaIsTestFile,
  requestJavaProjectSettings,
  type JavaLsClasspathResponse,
} from '../lsp/javaLsGateway';
import type { AnalysisResolutionIssue, ClasspathLookupOutcome } from '../lsp/javaLsOutcome';
import type {
  ClasspathResult,
  ClasspathScope,
  MappedSourceRoot,
  ProjectRef,
  ProjectSourceInfo,
} from './classpathTypes';
import {
  isPathInsideOrEqual,
  isWindowsPath,
  pathComparisonKey,
  pathsOverlap,
  samePath,
  uniquePaths,
} from './pathIdentity';

const SOURCE_PATHS = 'org.eclipse.jdt.ls.core.sourcePaths';
const OUTPUT_PATH = 'org.eclipse.jdt.ls.core.outputPath';
const CLASSPATH_ENTRIES = 'org.eclipse.jdt.ls.core.classpathEntries';
const CPE_LIBRARY = 1;
const CPE_SOURCE = 3;

type SourceOutput = {
  sourcepath: string;
  output?: string;
  declaredOutput?: string;
  test: boolean;
};

type ProjectSettings = {
  registeredSources?: SourceOutput[];
  defaultOutput?: string;
  sourceOutputs: SourceOutput[];
  sourceInventory: 'unknown' | 'source-less' | 'known';
};

type SettingsLookup = {
  settings: ProjectSettings;
  issue?: AnalysisResolutionIssue;
  linkedProjectUri?: string;
};

export interface ClasspathLookupOptions {
  projectAnalysis?: boolean;
  includeFolderSources?: boolean;
  logFailures?: boolean;
  scope?: ClasspathScope;
  expectedProjectRoot?: ProjectRef;
  analysisResource?: ProjectRef;
  token?: CancellationToken;
}

export async function lookupJavaProjectClasspath(
  project?: ProjectRef,
  options: ClasspathLookupOptions = {},
): Promise<ClasspathLookupOutcome> {
  const queryUri = uriOf(project);
  if (!queryUri) {
    return unavailable(
      'JAVA_LS_NO_RESULT',
      'Java project metadata lookup requires a file or project URI.',
    );
  }

  const token = options.token;
  const owner =
    options.includeFolderSources && !options.projectAnalysis
      ? pathOf(options.expectedProjectRoot)
      : undefined;
  const resource = owner && pathOf(options.analysisResource);
  const includeFolderSources =
    !!owner &&
    !!resource &&
    sameProjectRoot(queryUri, options.expectedProjectRoot) &&
    isPathInsideOrEqual(owner, resource);
  let loaded: SettingsLookup | undefined;

  // The settings request can succeed even when the runtime classpath request fails.
  function withFolderSources(outcome: ClasspathLookupOutcome): ClasspathLookupOutcome {
    if (!includeFolderSources) return outcome;
    if (outcome.status === 'resolved' && outcome.classpath.sourcepaths.length) return outcome;

    const sources = loaded?.settings.registeredSources;
    if (!sources?.length) return outcome;

    const folderSources = sources
      .filter(({ sourcepath }) => isPathInsideOrEqual(owner, sourcepath))
      .map((source) => ({ root: source.sourcepath, output: sourceOutputPath(source) }));
    return { ...outcome, folderSources };
  }

  try {
    throwIfCancelled(token);
    const resourcePath = pathOf(options.analysisResource ?? project);
    const issues: AnalysisResolutionIssue[] = [];
    const expectedRoot = options.expectedProjectRoot;
    let scope = options.scope;

    if (!scope && resourcePath?.toLowerCase().endsWith('.java')) {
      try {
        const testFile = await requestJavaIsTestFile(queryUri, token);
        throwIfCancelled(token);
        if (typeof testFile === 'boolean') scope = testFile ? 'test' : 'runtime';
      } catch (error) {
        throwIfCancelled(token);
        logFailure(options, 'isTestFile', error);
      }
    }

    if (!scope) {
      loaded = await loadSettings(queryUri, token, options, includeFolderSources);
      scope = inferScope(resourcePath, loaded.settings.sourceOutputs);
    }

    const response = normalizeClasspathResponse(
      await requestJavaClasspaths(queryUri, scope, token),
    );
    throwIfCancelled(token);
    if (!response) {
      return withFolderSources(
        unavailable(
          'JAVA_LS_NO_RESULT',
          'Java Language Server returned invalid project classpath metadata.',
        ),
      );
    }

    let projectUri = response.projectRoot;
    let hasVerifiedProjectLink = false;
    if (expectedRoot && !sameProjectRoot(expectedRoot, response.projectRoot)) {
      let linkedSettings = includeFolderSources ? loaded : undefined;
      if (options.projectAnalysis && !loaded && sameProjectRoot(queryUri, expectedRoot)) {
        linkedSettings = await loadSettings(queryUri, token, options, true);
      }
      if (
        !linkedSettings ||
        !sameProjectRoot(linkedSettings.linkedProjectUri, response.projectRoot)
      ) {
        return unavailable(
          'JAVA_PROJECT_METADATA_MISMATCH',
          'Java Language Server returned metadata for a different project.',
        );
      }
      // Folder analysis keeps its filesystem output and uses the link only for source lookup.
      if (includeFolderSources) {
        return withFolderSources({
          status: 'unavailable',
          issues: linkedSettings.issue ? [linkedSettings.issue] : [],
        });
      }
      loaded = linkedSettings;
      projectUri = uriOf(expectedRoot);
      hasVerifiedProjectLink = true;
    } else if (!loaded || !expectedRoot) {
      loaded = await loadSettings(response.projectRoot, token, options);
    }
    if (loaded.issue) issues.push(loaded.issue);
    const projectSettings = loaded.settings;
    const projectRoot = pathOf(projectUri);
    const selectedSources = selectSources(
      projectSettings.sourceOutputs,
      resourcePath,
      projectRoot,
      scope,
    );
    const sourcepaths = uniquePaths(selectedSources.map((entry) => entry.sourcepath));
    const sourceOutputs = Object.fromEntries(
      selectedSources.flatMap((entry) => {
        const output = sourceOutputPath(entry);
        return output ? [[entry.sourcepath, output]] : [];
      }),
    );
    const targetResolutionRoots = uniquePaths(selectedSources.map(sourceOutputPath));
    if (
      targetResolutionRoots.length === 0 &&
      projectSettings.defaultOutput &&
      (projectSettings.sourceOutputs.length === 0 || selectedSources.length > 0)
    ) {
      targetResolutionRoots.push(projectSettings.defaultOutput);
    }
    const runtimeClasspaths = uniquePaths([...response.classpaths, ...response.modulepaths]);
    if (runtimeClasspaths.length === 0) {
      issues.push({
        code: 'JAVA_LS_EMPTY_RUNTIME_CLASSPATH',
        level: 'warn',
        source: 'java-ls',
        phase: 'get-classpaths',
        message: 'Java LS returned no classpath or modulepath entries.',
      });
    }

    const classpath: ClasspathResult = {
      projectRoot: projectUri,
      runtimeClasspaths,
      targetResolutionRoots,
      sourcepaths,
      sourceOutputs,
      sourceSelection:
        projectSettings.sourceInventory === 'known'
          ? selectedSources.length > 0
            ? 'selected'
            : 'empty'
          : projectSettings.sourceInventory,
    };
    if (hasVerifiedProjectLink) classpath.hasVerifiedProjectLink = true;
    const { registeredSources } = projectSettings;
    if (options.projectAnalysis && registeredSources) {
      if (projectSettings.sourceInventory === 'known') {
        classpath.projectSourceInfo = getProjectSourceInfo(registeredSources, projectRoot);
      }
      if (projectRoot) {
        const sharedSources = selectSharedOutputSources(
          registeredSources,
          selectedSources,
          projectRoot,
        );
        if (sharedSources) classpath.sharedSources = sharedSources;
      }
    }
    Logger.log(
      `getClasspaths(${scope}) succeeded: projectRoot=${response.projectRoot}, auxPaths=${runtimeClasspaths.length}, targetResolutionRoots=${targetResolutionRoots.length}, sourcepaths=${sourcepaths.length}`,
    );
    return withFolderSources({ status: 'resolved', classpath, issues });
  } catch (error) {
    throwIfCancelled(token);
    logFailure(options, 'getClasspaths', error);
    return withFolderSources(
      unavailable('JAVA_LS_REQUEST_FAILED', 'Java project metadata lookup failed.', error),
    );
  }
}

async function loadSettings(
  uri: string,
  token: CancellationToken | undefined,
  options: ClasspathLookupOptions,
  includeLinkedProject = false,
): Promise<SettingsLookup> {
  try {
    const snapshot = await requestJavaProjectSettings(uri, token, includeLinkedProject);
    throwIfCancelled(token);
    if (!snapshot || !record(snapshot.settings)) {
      return {
        settings: { sourceOutputs: [], sourceInventory: 'unknown' },
        issue: settingsIssue('Java project settings returned no usable result.'),
      };
    }
    const normalized = normalizeSettings(
      snapshot.settings,
      snapshot.declaredSourceOutputs,
      options.projectAnalysis,
    );
    return {
      settings: normalized.settings,
      linkedProjectUri: snapshot.linkedProjectUri,
      ...(normalized.complete
        ? {}
        : {
            issue: settingsIssue(
              'Source-specific outputs were unavailable; using the default project output.',
            ),
          }),
    };
  } catch (error) {
    throwIfCancelled(token);
    logFailure(options, 'getProjectSettings', error);
    return {
      settings: { sourceOutputs: [], sourceInventory: 'unknown' },
      issue: settingsIssue(message(error)),
    };
  }
}

function normalizeSettings(
  raw: Record<string, unknown>,
  declaredSourceOutputs: Record<string, string>,
  projectAnalysis = false,
): {
  settings: ProjectSettings;
  complete: boolean;
} {
  const defaultOutput = text(raw[OUTPUT_PATH]);
  const entries = raw[CLASSPATH_ENTRIES];
  const sourceOutputs: SourceOutput[] = [];
  const registeredSources: SourceOutput[] = [];
  const registeredPaths = new Set<string>();
  let validEntries = Array.isArray(entries);
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!record(entry) || typeof entry.kind !== 'number') {
        validEntries = false;
        continue;
      }
      const sourcepath = text(entry.path);
      if (!sourcepath) {
        if (entry.kind === CPE_SOURCE) validEntries = false;
        continue;
      }

      if (entry.kind === CPE_SOURCE) {
        const source = {
          sourcepath,
          output: defaultOutput,
          declaredOutput: text(declaredSourceOutputs[sourcepath]) ?? text(entry.output),
          test: record(entry.attributes) && entry.attributes.test === 'true',
        };
        registeredSources.push(source);
        registeredPaths.add(pathComparisonKey(sourcepath));
        if (projectAnalysis) sourceOutputs.push(source);
      } else if (!projectAnalysis && entry.kind === CPE_LIBRARY) {
        // Preserve the existing candidate and scope rules for direct resource lookups.
        sourceOutputs.push({
          sourcepath,
          output: text(entry.output) ?? defaultOutput,
          test: testEntry(sourcepath, entry.attributes),
        });
      }
    }
  }
  // Library candidates still affect direct analysis, but are not source registrations.
  const sourcePaths = strings(raw[SOURCE_PATHS]);
  let completeRegistration = validEntries && sourcePaths !== undefined;
  for (const sourcepath of sourcePaths ?? []) {
    if (!registeredPaths.has(pathComparisonKey(sourcepath))) completeRegistration = false;
    if (sourceOutputs.some((entry) => samePath(entry.sourcepath, sourcepath))) continue;
    sourceOutputs.push({
      sourcepath,
      output: defaultOutput,
      test: conventionalScope(sourcepath) === 'test',
    });
  }
  // Selection still uses the legacy output; Java's declared output is applied only afterwards.
  for (const [sourcepath, output] of Object.entries(declaredSourceOutputs)) {
    const source = sourceOutputs.find((candidate) => samePath(candidate.sourcepath, sourcepath));
    if (source) source.declaredOutput = output;
  }
  return {
    settings: {
      defaultOutput,
      registeredSources: projectAnalysis || completeRegistration ? registeredSources : undefined,
      sourceOutputs,
      sourceInventory: validEntries
        ? resolveSourceInventory(raw, declaredSourceOutputs, sourceOutputs, registeredPaths)
        : 'unknown',
    },
    complete: Array.isArray(entries),
  };
}

function resolveSourceInventory(
  raw: Record<string, unknown>,
  declaredSourceOutputs: Record<string, string>,
  sourceOutputs: readonly SourceOutput[],
  registeredPaths: ReadonlySet<string>,
): ProjectSettings['sourceInventory'] {
  const sourcePaths = raw[SOURCE_PATHS];
  if (
    Array.isArray(sourcePaths) &&
    sourcePaths.length === 0 &&
    registeredPaths.size === 0 &&
    Object.keys(declaredSourceOutputs).length === 0
  ) {
    return 'source-less';
  }

  if (sourceOutputs.length === 0) return 'unknown';
  const allRegistered = sourceOutputs.every((source) =>
    registeredPaths.has(pathComparisonKey(source.sourcepath)),
  );
  return allRegistered ? 'known' : 'unknown';
}

function sourceOutputPath(source: SourceOutput): string | undefined {
  return source.declaredOutput ?? source.output;
}

function getProjectSourceInfo(
  sources: readonly SourceOutput[],
  projectRoot: string | undefined,
): ProjectSourceInfo {
  const runtimeSources = sources.filter((source) => !source.test);
  const runtimeOutputs = uniquePaths(runtimeSources.map(sourceOutputPath));
  const runtimeOutputKeys = new Set(runtimeOutputs.map(pathComparisonKey));
  const testOutputs = uniquePaths(sources.filter((source) => source.test).map(sourceOutputPath));

  // An artifact input scans the entire directory, so recovery needs a separate runtime tree.
  const runtimeOnlyOutputs = runtimeOutputs.filter(
    (output) => !testOutputs.some((test) => pathsOverlap(output, test)),
  );
  const testOnlyOutputs = testOutputs.filter(
    (output) => !runtimeOutputKeys.has(pathComparisonKey(output)),
  );

  const externalRuntimeSources = projectRoot
    ? externalSourcesForOutputs(
        sources,
        projectRoot,
        new Set(runtimeOnlyOutputs.map(pathComparisonKey)),
      )
    : [];
  return {
    hasRuntimeSources: runtimeSources.length > 0,
    runtimeOnlyOutputs,
    testOnlyOutputs,
    externalRuntimeSources,
  };
}

function selectSharedOutputSources(
  registered: readonly SourceOutput[],
  selected: readonly SourceOutput[],
  projectRoot: string,
) {
  const selectedRootKeys = new Set(selected.map((source) => pathComparisonKey(source.sourcepath)));
  const internalOutputKeys = new Set<string>();
  for (const source of registered) {
    if (source.test || !isPathInsideOrEqual(projectRoot, source.sourcepath)) continue;
    const output = sourceOutputPath(source);
    if (output && selectedRootKeys.has(pathComparisonKey(source.sourcepath))) {
      internalOutputKeys.add(pathComparisonKey(output));
    }
  }
  const sharedSources = externalSourcesForOutputs(
    registered,
    projectRoot,
    internalOutputKeys,
    selectedRootKeys,
  );
  return sharedSources.length ? sharedSources : undefined;
}

function externalSourcesForOutputs(
  registered: readonly SourceOutput[],
  projectRoot: string,
  outputKeys: ReadonlySet<string>,
  excludedRootKeys?: ReadonlySet<string>,
): MappedSourceRoot[] {
  // Test and unmapped roots are still traversal boundaries.
  const roots = registered.map((source) => source.sourcepath);
  const externalSources: MappedSourceRoot[] = [];
  for (const source of registered) {
    if (source.test) continue;
    const root = source.sourcepath;
    const output = sourceOutputPath(source);
    if (
      !output ||
      !outputKeys.has(pathComparisonKey(output)) ||
      isPathInsideOrEqual(projectRoot, root) ||
      excludedRootKeys?.has(pathComparisonKey(root))
    ) {
      continue;
    }
    const nestedSourceRoots = roots.filter(
      (child) => !samePath(root, child) && isPathInsideOrEqual(root, child),
    );
    externalSources.push({ path: root, output, nestedSourceRoots });
  }
  return externalSources;
}

function selectSources(
  sources: readonly SourceOutput[],
  resourcePath: string | undefined,
  projectRoot: string | undefined,
  scope: ClasspathScope,
): SourceOutput[] {
  const related = resourcePath ? relatedSources(sources, resourcePath) : [];
  const allProjectSources = !!resourcePath && !!projectRoot && samePath(resourcePath, projectRoot);
  const selected = related.length > 0 ? related : allProjectSources ? [...sources] : [];
  return scope === 'runtime' ? selected.filter((entry) => !entry.test) : selected;
}

function relatedSources(sources: readonly SourceOutput[], resourcePath: string): SourceOutput[] {
  const direct = sources
    .map((entry) => ({ entry, length: ancestorLength(entry, resourcePath) }))
    .filter(({ length }) => length >= 0);
  if (direct.length > 0) {
    const longest = Math.max(...direct.map(({ length }) => length));
    return direct.filter(({ length }) => length === longest).map(({ entry }) => entry);
  }
  return sources.filter((entry) => isPathInsideOrEqual(resourcePath, entry.sourcepath));
}

function ancestorLength(entry: SourceOutput, resourcePath: string): number {
  return [entry.sourcepath, entry.output]
    .filter(
      (candidate): candidate is string =>
        !!candidate && isPathInsideOrEqual(candidate, resourcePath),
    )
    .reduce((longest, candidate) => Math.max(longest, pathComparisonKey(candidate).length), -1);
}

function inferScope(
  resourcePath: string | undefined,
  sources: readonly SourceOutput[],
): ClasspathScope {
  if (resourcePath) {
    const related = relatedSources(sources, resourcePath);
    if (related.length > 0) return related.some((entry) => entry.test) ? 'test' : 'runtime';
    return conventionalScope(resourcePath);
  }
  return 'runtime';
}

function testEntry(sourcepath: string, attributes: unknown): boolean {
  if (record(attributes)) {
    for (const [name, value] of Object.entries(attributes)) {
      if (typeof value !== 'string') continue;
      if (
        (name.toLowerCase() === 'test' && value.toLowerCase() === 'true') ||
        (name.toLowerCase().includes('scope') && value.toLowerCase().includes('test'))
      ) {
        return true;
      }
    }
  }
  return conventionalScope(sourcepath) === 'test';
}

function conventionalScope(value: string): ClasspathScope {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return /\/(src\/test|target\/test-classes|build\/classes\/java\/test|bin\/test)(\/|$)/.test(
    normalized,
  )
    ? 'test'
    : 'runtime';
}

function normalizeClasspathResponse(value: unknown): JavaLsClasspathResponse | undefined {
  if (!record(value)) return undefined;
  const projectRoot = text(value.projectRoot);
  const classpaths = strings(value.classpaths);
  const modulepaths = strings(value.modulepaths);
  return projectRoot && pathOf(projectRoot) && classpaths && modulepaths
    ? { projectRoot, classpaths, modulepaths }
    : undefined;
}

function sameProjectRoot(expected: ProjectRef, actual: ProjectRef): boolean {
  const left = pathOf(expected);
  const right = pathOf(actual);
  return !!left && !!right && samePath(left, right);
}

function uriOf(value: ProjectRef): string {
  if (!value) return '';
  if (typeof value !== 'string') return value.toString();
  return isWindowsPath(value) || path.isAbsolute(value) ? Uri.file(value).toString() : value;
}

function pathOf(value: ProjectRef): string | undefined {
  if (!value) return undefined;
  if (typeof value !== 'string') return value.scheme === 'file' ? value.fsPath : undefined;
  if (isWindowsPath(value) || path.isAbsolute(value)) return value;
  try {
    const uri = Uri.parse(value);
    return uri.scheme === 'file' ? uri.fsPath : undefined;
  } catch {
    return undefined;
  }
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? value.map((entry) => entry.trim()).filter(Boolean)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function settingsIssue(cause: string): AnalysisResolutionIssue {
  return {
    code: 'JAVA_LS_PROJECT_SETTINGS_FAILED',
    level: 'warn',
    source: 'java-ls',
    phase: 'get-classpaths',
    message: 'Java project source/output metadata lookup was incomplete.',
    cause,
  };
}

function unavailable(
  code: 'JAVA_LS_REQUEST_FAILED' | 'JAVA_LS_NO_RESULT' | 'JAVA_PROJECT_METADATA_MISMATCH',
  messageText: string,
  cause?: unknown,
): ClasspathLookupOutcome {
  return {
    status: 'unavailable',
    issues: [
      {
        code,
        level: 'warn',
        source: 'java-ls',
        phase: 'get-classpaths',
        message: messageText,
        ...(cause === undefined ? {} : { cause: message(cause) }),
      },
    ],
  };
}

function throwIfCancelled(token: CancellationToken | undefined): void {
  if (token?.isCancellationRequested) throw new Error('Operation cancelled');
}

function logFailure(options: ClasspathLookupOptions, operation: string, error: unknown): void {
  if (options.logFailures) Logger.log(`${operation} failed: ${message(error)}`);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
