import * as path from 'path';
import { commands, type CancellationToken, type Uri } from 'vscode';
import { JavaLanguageServerCommands, SpotBugsLSCommands } from '../constants/commands';
import type { ProjectSourceScope } from '../model/analysisExecutionUnit';
import type { JarMethodChecks } from '../model/analysisMetadata';
import { decodeCommandResponseEnvelope, isRecord } from './commandResponseEnvelope';

export interface JavaLsClasspathResponse {
  projectRoot: string;
  classpaths: string[];
  modulepaths: string[];
}

type JavaLsProjectSettingsResponse = {
  settings: Record<string, unknown>;
  declaredSourceOutputs: Record<string, string>;
  linkedProjectUri?: string;
};

export async function executeWorkspaceCommand<T>(
  command: string,
  ...args: unknown[]
): Promise<T | undefined> {
  return commands.executeCommand<T>(
    JavaLanguageServerCommands.EXECUTE_WORKSPACE_COMMAND,
    command,
    ...args,
  );
}

export async function requestJavaClasspaths(
  uri: string,
  scope: 'runtime' | 'test',
  token?: CancellationToken,
): Promise<JavaLsClasspathResponse | undefined> {
  return executeWorkspaceCommand<JavaLsClasspathResponse>(
    JavaLanguageServerCommands.GET_CLASSPATHS,
    uri,
    JSON.stringify({ scope }),
    ...(token ? [token] : []),
  );
}

function decodeSingleResult(
  response: unknown,
  invalidResponse: string,
  invalidResult = invalidResponse,
): Record<string, unknown> {
  const decoded = decodeCommandResponseEnvelope(
    typeof response === 'string' ? JSON.parse(response) : response,
  );
  if (!decoded) throw new Error(invalidResponse);
  if (decoded.errors?.length) {
    throw new Error(decoded.errors.map((error) => error.message ?? error.code).join('; '));
  }
  if (decoded.results?.length !== 1 || !isRecord(decoded.results[0])) {
    throw new Error(invalidResult);
  }
  return decoded.results[0];
}

export type EclipseSettings = {
  sourcePath: string;
  effort?: 'min' | 'default' | 'max';
  minimumConfidence?: 'high' | 'medium' | 'low';
  priorityThreshold?: number;
  includeFilterPaths?: string[];
  excludeFilterPaths?: string[];
  excludeBaselineBugsPaths?: string[];
  skipped: { key: string; reason: string }[];
};

function isXmlPath(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value) && /\.xml$/i.test(value);
}

function isEclipseSettings(value: Record<string, unknown>): value is EclipseSettings {
  const { sourcePath, effort, minimumConfidence, priorityThreshold, skipped } = value;
  const filters = [
    value.includeFilterPaths,
    value.excludeFilterPaths,
    value.excludeBaselineBugsPaths,
  ];
  return (
    typeof sourcePath === 'string' &&
    path.isAbsolute(sourcePath) &&
    (effort === undefined || effort === 'min' || effort === 'default' || effort === 'max') &&
    (minimumConfidence === undefined ||
      minimumConfidence === 'high' ||
      minimumConfidence === 'medium' ||
      minimumConfidence === 'low') &&
    (priorityThreshold === undefined ||
      (typeof priorityThreshold === 'number' &&
        Number.isInteger(priorityThreshold) &&
        priorityThreshold >= 1 &&
        priorityThreshold <= 20)) &&
    filters.every(
      (paths) => paths === undefined || (Array.isArray(paths) && paths.every(isXmlPath)),
    ) &&
    Array.isArray(skipped) &&
    skipped.every(
      (entry) =>
        isRecord(entry) && typeof entry.key === 'string' && typeof entry.reason === 'string',
    )
  );
}

export async function readEclipseSettings(
  projectRoot: string,
  token: CancellationToken,
): Promise<EclipseSettings | undefined> {
  const response = await executeWorkspaceCommand<unknown>(
    SpotBugsLSCommands.READ_ECLIPSE_SETTINGS,
    projectRoot,
    token,
  );
  if (token.isCancellationRequested) return undefined;
  const invalid = 'Invalid Eclipse settings response.';
  const settings = decodeSingleResult(response, invalid);
  if (!isEclipseSettings(settings)) throw new Error(invalid);
  return settings;
}

function isProjectSettingsResponse(
  value: Record<string, unknown>,
): value is JavaLsProjectSettingsResponse {
  return (
    isRecord(value.settings) &&
    (value.linkedProjectUri === undefined ||
      (typeof value.linkedProjectUri === 'string' && /^file:\/+/i.test(value.linkedProjectUri))) &&
    isRecord(value.declaredSourceOutputs) &&
    Object.values(value.declaredSourceOutputs).every(
      (output) => typeof output === 'string' && output.trim().length > 0,
    )
  );
}

export async function requestJavaProjectSettings(
  uri: string,
  token?: CancellationToken,
  includeLinkedProject = false,
): Promise<JavaLsProjectSettingsResponse | undefined> {
  const response = await executeWorkspaceCommand<unknown>(
    SpotBugsLSCommands.PROJECT_SETTINGS,
    uri,
    ...(includeLinkedProject ? [true] : []),
    ...(token ? [token] : []),
  );
  if (response === undefined || response === null) return undefined;
  const invalidSnapshot = 'Invalid Java project settings snapshot.';
  const value = decodeSingleResult(
    response,
    'Invalid Java project settings response.',
    invalidSnapshot,
  );
  if (!isProjectSettingsResponse(value)) throw new Error(invalidSnapshot);
  return value;
}

interface WorkspaceSourceLookup {
  projectUris: readonly string[];
  fallbackRootUris: readonly string[];
  /** Break ties between aliases of the same file without excluding other candidates. */
  preferredRootUris?: readonly string[];
  methodChecks?: JarMethodChecks;
}

export async function requestProjectSourcePaths(
  target: string | WorkspaceSourceLookup,
  sourcePaths: readonly string[],
  scope: ProjectSourceScope,
  token?: CancellationToken,
): Promise<ReadonlyMap<string, string>> {
  const singleProject = typeof target === 'string';
  const methodChecks = singleProject ? undefined : target.methodChecks;
  const requested = methodChecks?.size
    ? sourcePaths.map((path) => {
        const checks = methodChecks.get(path);
        return checks ? { path, checks } : path;
      })
    : sourcePaths;
  const response = await executeWorkspaceCommand<unknown>(
    SpotBugsLSCommands.RESOLVE_PROJECT_SOURCES,
    singleProject ? target : target.projectUris,
    JSON.stringify(requested),
    scope,
    ...(singleProject ? [] : [target.fallbackRootUris]),
    ...(!singleProject && target.preferredRootUris?.length ? [target.preferredRootUris] : []),
    ...(token ? [token] : []),
  );
  const paths = decodeSingleResult(response, 'Invalid project source paths response.');
  const resolved = new Map<string, string>();
  for (const [relative, absolute] of Object.entries(paths)) {
    if (typeof absolute !== 'string' || !path.isAbsolute(absolute)) {
      throw new Error('Expected an absolute project source path.');
    }
    resolved.set(relative, absolute);
  }
  return resolved;
}

export async function requestJavaIsTestFile(
  uri: string,
  token?: CancellationToken,
): Promise<boolean | undefined> {
  return executeWorkspaceCommand<boolean>(
    JavaLanguageServerCommands.IS_TEST_FILE,
    uri,
    ...(token ? [token] : []),
  );
}

export async function requestAllJavaProjects(
  token?: CancellationToken,
): Promise<string[] | undefined> {
  return executeWorkspaceCommand<string[]>(
    JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS,
    ...(token ? [token] : []),
  );
}

export async function requestProjectBuild(
  project: Uri,
  full: boolean,
  token?: CancellationToken,
): Promise<number | undefined> {
  return commands.executeCommand<number>(
    JavaLanguageServerCommands.BUILD_PROJECT,
    project,
    full,
    ...(token ? [token] : []),
  );
}

export async function requestWorkspaceBuild(
  full: boolean,
  token?: CancellationToken,
): Promise<number | undefined> {
  return commands.executeCommand<number>(
    JavaLanguageServerCommands.COMPILE_WORKSPACE,
    full,
    ...(token ? [token] : []),
  );
}
