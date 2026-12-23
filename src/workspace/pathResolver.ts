import { FileType, Uri, workspace, type CancellationToken, type FileStat } from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';
import { requestProjectSourcePaths } from '../lsp/javaLsGateway';
import type {
  ProjectLookupPolicy,
  SourceFolderLookup,
  SourceLookupContext,
} from '../model/analysisExecutionUnit';
import type { Finding } from '../model/finding';
import { getClasspaths } from './classpathService';
import { isPathInsideOrEqual, samePath } from './pathIdentity';
import { getProjectRootPaths } from './projectDiscovery';
import { getPrimaryWorkspaceFolder } from './workspaceRoots';

const SOURCE_ROOTS = [['src', 'main', 'java'], ['src', 'test', 'java'], ['src'], []] as const;

type LoggerLike = Pick<typeof Logger, 'log'>;

export interface PathResolverDeps {
  requestProjectSourcePaths: typeof requestProjectSourcePaths;
  getClasspaths: typeof getClasspaths;
  getProjectRootPaths: typeof getProjectRootPaths;
  getPrimaryWorkspaceFolder: typeof getPrimaryWorkspaceFolder;
  statPath(candidate: string): Promise<Pick<FileStat, 'type'>>;
  realpath(candidate: string): Promise<string>;
  logger: LoggerLike;
}

const defaultDeps: PathResolverDeps = {
  requestProjectSourcePaths,
  getClasspaths,
  getProjectRootPaths,
  getPrimaryWorkspaceFolder,
  statPath: async (candidate) => workspace.fs.stat(Uri.file(candidate)),
  realpath: (candidate) => fs.promises.realpath(candidate),
  logger: Logger,
};

function buildWorkspaceSourceLookup(
  projectRoots: readonly string[],
  workspaceFolders: readonly string[],
) {
  // With JDT projects, only recover direct paths outside those projects.
  const fallbackRoots =
    projectRoots.length > 0
      ? workspaceFolders.filter((folder) => !projectRoots.some((root) => samePath(root, folder)))
      : workspaceFolders.flatMap((folder) =>
          SOURCE_ROOTS.map((segments) => path.join(folder, ...segments)),
        );
  return {
    projectUris: projectRoots.map((root) => Uri.file(root).toString()),
    fallbackRootUris: fallbackRoots.map((root) => Uri.file(root).toString()),
  };
}

export function createPathResolver(overrides: Partial<PathResolverDeps> = {}) {
  const deps: PathResolverDeps = { ...defaultDeps, ...overrides };

  async function loadSourcepaths(preferredProject?: Uri): Promise<readonly string[] | undefined> {
    try {
      const workspaceFolder = deps.getPrimaryWorkspaceFolder();
      const classpaths = await deps.getClasspaths(preferredProject ?? workspaceFolder?.uri);
      return Array.isArray(classpaths?.sourcepaths) ? classpaths.sourcepaths.slice() : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger.log(`Sourcepath lookup failed; falling back to workspace scan: ${message}`);
      return undefined;
    }
  }

  async function isSourceFile(candidate: string): Promise<boolean> {
    try {
      const { type } = await deps.statPath(candidate);
      return (type & FileType.File) !== 0;
    } catch {
      return false;
    }
  }

  async function resolveWithSourcepaths(
    realSourcePath: string,
    sourcepaths: readonly string[] | undefined,
    loadFallbackRoots: () => Promise<readonly string[]>,
  ): Promise<string | null> {
    for (const root of sourcepaths ?? []) {
      const candidate = path.join(root, realSourcePath);
      if (await isSourceFile(candidate)) return candidate;
    }

    const rootCandidates = await loadFallbackRoots();
    for (const root of rootCandidates) {
      for (const segments of SOURCE_ROOTS) {
        const candidate = path.join(root, ...segments, realSourcePath);
        if (await isSourceFile(candidate)) return candidate;
      }
    }

    // Preserve the primary folder's direct-path fallback. Other folders could shadow registered sources.
    const primary = deps.getPrimaryWorkspaceFolder()?.uri;
    if (!primary || primary.scheme !== 'file') return null;
    if (rootCandidates.some((root) => samePath(root, primary.fsPath))) return null;

    const candidate = path.join(primary.fsPath, realSourcePath);
    if (!isPathInsideOrEqual(primary.fsPath, candidate)) return null;
    return (await isSourceFile(candidate)) ? candidate : null;
  }

  async function resolveSourceFullPath(
    realSourcePath: string,
    preferredProject?: Uri,
  ): Promise<string | null> {
    if (!realSourcePath) {
      return null;
    }

    const sourcepaths = await loadSourcepaths(preferredProject);
    return resolveWithSourcepaths(realSourcePath, sourcepaths, deps.getProjectRootPaths);
  }

  async function resolveFolderSources(
    { folder, roots }: SourceFolderLookup,
    paths: readonly string[],
    token?: CancellationToken,
  ): Promise<ReadonlyMap<string, string>> {
    if (!roots.some(({ canLink }) => canLink)) return new Map();

    const fallbackRootUris = roots.map(({ root }) => Uri.file(root).toString());
    const matches = await deps.requestProjectSourcePaths(
      { projectUris: [], fallbackRootUris },
      paths,
      'all',
      token,
    );
    const resolved = new Map<string, string>();
    if (!matches.size || token?.isCancellationRequested) return resolved;

    const realFolder = await deps.realpath(folder.fsPath);
    for (const [relative, file] of matches) {
      if (token?.isCancellationRequested) break;
      const owner = roots.find(({ root }) => samePath(path.join(root, relative), file));
      if (!owner) continue;

      const realFile = await deps.realpath(file).catch(() => undefined);
      if (!realFile || !isPathInsideOrEqual(realFolder, realFile)) continue;

      // Express the real file under the selected folder so a linked workspace keeps its URI.
      const localFile = path.join(folder.fsPath, path.relative(realFolder, realFile));
      if (
        !samePath(file, localFile) &&
        isPathInsideOrEqual(folder.fsPath, localFile) &&
        roots.some(({ root, canLink }) => canLink && samePath(path.join(root, relative), localFile))
      ) {
        resolved.set(relative, localFile);
        continue;
      }
      if (owner.canLink && isPathInsideOrEqual(folder.fsPath, file)) {
        resolved.set(relative, file);
        continue;
      }

      // Java may return a peer's alias. Reveal the same file through a compatible selected root.
      for (const { root, canLink } of roots) {
        if (token?.isCancellationRequested) break;
        if (!canLink) continue;

        const candidate = path.join(root, relative);
        if (!isPathInsideOrEqual(folder.fsPath, candidate)) continue;
        const realCandidate = await deps.realpath(candidate).catch(() => undefined);
        if (realCandidate && samePath(realCandidate, realFile)) {
          resolved.set(relative, candidate);
          break;
        }
      }
    }
    if (token?.isCancellationRequested) resolved.clear();
    return resolved;
  }

  async function resolveProjectFindings(
    findings: Finding[],
    lookup: ProjectLookupPolicy,
    token?: CancellationToken,
  ): Promise<Finding[]> {
    const fallbackOnly = typeof lookup === 'object' && 'fallback' in lookup;
    const target = fallbackOnly ? lookup.fallback : lookup;
    const shouldKeepFullPath = (finding: Finding) =>
      fallbackOnly && path.isAbsolute(finding.location.fullPath ?? '');

    const paths = new Set<string>();
    for (const finding of findings) {
      if (shouldKeepFullPath(finding)) continue;
      const { realSourcePath } = finding.location;
      if (realSourcePath) paths.add(realSourcePath);
    }
    let resolved: ReadonlyMap<string, string> = new Map();
    if (target !== 'unavailable' && paths.size > 0 && !token?.isCancellationRequested) {
      try {
        if ('folder' in target) {
          resolved = await resolveFolderSources(target, [...paths], token);
        } else {
          const workspaceLookup = 'projectRoots' in target;
          resolved = await deps.requestProjectSourcePaths(
            workspaceLookup
              ? buildWorkspaceSourceLookup(target.projectRoots, target.workspaceFolders)
              : target.uri.toString(),
            [...paths],
            workspaceLookup ? 'all' : target.scope,
            token,
          );
        }
      } catch (error) {
        if (!token?.isCancellationRequested) {
          const resource =
            'uri' in target ? target.uri : 'folder' in target ? target.folder : 'workspace';
          deps.logger.log(`Project source lookup failed for ${resource}: ${String(error)}`);
        }
      }
    }

    return findings.map((finding) => {
      if (shouldKeepFullPath(finding)) return finding;
      const { location } = finding;
      const fullPath = location.realSourcePath ? resolved.get(location.realSourcePath) : undefined;
      return {
        ...finding,
        location: fullPath
          ? { ...location, fullPath }
          : { ...location, fullPath: undefined, sourceResolution: 'unresolved' },
      };
    });
  }

  async function addFullPaths(
    findings: Finding[],
    lookup: SourceLookupContext = {},
    token?: CancellationToken,
  ): Promise<Finding[]> {
    if (!findings.length) {
      return [];
    }

    if (lookup.project !== undefined) {
      return resolveProjectFindings(findings, lookup.project, token);
    }

    const { preferredResource, roots: sourcepaths } = lookup;
    const hasSnapshot = Array.isArray(sourcepaths);
    const capturedSourcepaths = hasSnapshot ? sourcepaths.slice() : undefined;
    let recoveredSourcepaths: Promise<readonly string[] | undefined> | undefined;
    let fallbackRoots: Promise<readonly string[]> | undefined;

    function getEffectiveSourcepaths(): Promise<readonly string[] | undefined> {
      if (hasSnapshot) {
        return Promise.resolve(capturedSourcepaths);
      }
      if (!recoveredSourcepaths) {
        recoveredSourcepaths = loadSourcepaths(preferredResource);
      }
      return recoveredSourcepaths;
    }

    function getFallbackRoots(): Promise<readonly string[]> {
      if (!fallbackRoots) {
        fallbackRoots = deps.getProjectRootPaths().then((roots) => roots.slice());
      }
      return fallbackRoots;
    }

    const resolved: Finding[] = [];
    for (const finding of findings) {
      if (typeof finding.location.fullPath === 'string' && finding.location.fullPath.length > 0) {
        resolved.push(finding);
        continue;
      }
      if (!finding.location.realSourcePath) {
        resolved.push(finding);
        continue;
      }
      try {
        const full = await resolveWithSourcepaths(
          finding.location.realSourcePath,
          await getEffectiveSourcepaths(),
          getFallbackRoots,
        );
        if (full) {
          resolved.push({
            ...finding,
            location: {
              ...finding.location,
              fullPath: full,
            },
          });
        } else {
          deps.logger.log(`Could not resolve full path for: ${finding.location.realSourcePath}`);
          resolved.push(finding);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.logger.log(`Path resolve failed for ${finding.location.realSourcePath}: ${message}`);
        resolved.push(finding);
      }
    }
    return resolved;
  }

  return { addFullPaths, resolveSourceFullPath };
}

const defaultResolver = createPathResolver();

/**
 * Resolve a SpotBugs realSourcePath (e.g., com/foo/Bar.java) to a full filesystem path.
 * Performs an on-demand Java LS lookup, then tries common workspace fallbacks.
 */
export function resolveSourceFullPath(
  realSourcePath: string,
  preferredProject?: Uri,
): Promise<string | null> {
  return defaultResolver.resolveSourceFullPath(realSourcePath, preferredProject);
}

/**
 * Resolve SpotBugs findings to absolute file paths when possible.
 * A provided sourcepath array is an immutable snapshot for this call, including [].
 */
export const addFullPaths = defaultResolver.addFullPaths;
