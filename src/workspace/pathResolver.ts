import { FileType, Uri, workspace, type CancellationToken, type FileStat } from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';
import { requestProjectSourcePaths } from '../lsp/javaLsGateway';
import type {
  BytecodeFolderLookup,
  ProjectSourceScope,
  SourceFolderLookup,
  SourceLookupContext,
} from '../model/analysisExecutionUnit';
import type {
  AnalyzedSources,
  JarMethodChecks,
  SourceLookupMetadata,
} from '../model/analysisMetadata';
import type { ResolvedFindings } from '../model/analysisOutcome';
import type { Finding } from '../model/finding';
import { getClasspaths, getClasspathsOutcome } from './classpathService';
import { findContainingRoot, isPathInsideOrEqual, samePath } from './pathIdentity';
import { getProjectRootPaths } from './projectDiscovery';
import {
  bytecodeLayout,
  bytecodeSourceRoots,
  externalOutputPeers,
  SOURCE_LOOKUP_ROOTS,
  type BytecodeLayout,
} from './sourceLookupPolicy';
import { getPrimaryWorkspaceFolder, getWorkspaceFolderUris } from './workspaceRoots';

const SOURCE_ROOTS = [['src', 'main', 'java'], ['src', 'test', 'java'], ['src'], []] as const;
const PROJECT_MARKERS = ['pom.xml', 'build.gradle', 'build.gradle.kts', '.project'];

type LoggerLike = Pick<typeof Logger, 'log'>;

export interface PathResolverDeps {
  requestProjectSourcePaths: typeof requestProjectSourcePaths;
  getClasspaths: typeof getClasspaths;
  getClasspathsOutcome: typeof getClasspathsOutcome;
  getProjectRootPaths: typeof getProjectRootPaths;
  getPrimaryWorkspaceFolder: typeof getPrimaryWorkspaceFolder;
  statPath(candidate: string): Promise<Pick<FileStat, 'type'>>;
  statLocalPath(candidate: string): Promise<Pick<fs.BigIntStats, 'dev' | 'ino' | 'isFile'>>;
  realpath(candidate: string): Promise<string>;
  logger: LoggerLike;
}

const defaultDeps: PathResolverDeps = {
  requestProjectSourcePaths,
  getClasspaths,
  getClasspathsOutcome,
  getProjectRootPaths,
  getPrimaryWorkspaceFolder,
  statPath: async (candidate) => workspace.fs.stat(Uri.file(candidate)),
  statLocalPath: (candidate) => fs.promises.stat(candidate, { bigint: true }),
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

function buildFolderSourceLookup(
  roots: SourceFolderLookup['roots'],
  hasLinkedOutputPeers: boolean,
) {
  const fallbackRootUris = roots.map(({ root }) => Uri.file(root).toString());
  const target = { projectUris: [], fallbackRootUris };
  if (!hasLinkedOutputPeers) return target;

  const preferredRootUris = fallbackRootUris.filter((_, index) => roots[index].canLink);
  return { ...target, preferredRootUris };
}

function ignoreMissingPath(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
  throw error;
}

function readEntries(folder: string) {
  return fs.promises.readdir(folder, { withFileTypes: true }).catch(ignoreMissingPath);
}

// Package metadata spans all outputs. Require the next package segment on disk here.
function hasCompiledSubpackage(
  files: readonly fs.Dirent[],
  packageDirs: ReadonlySet<string>,
  prefix: string,
): boolean {
  const subdirs = new Set<string>();
  for (const file of files) {
    if (file.isDirectory()) subdirs.add(file.name);
  }
  if (!subdirs.size) return false;

  for (const pkg of packageDirs) {
    if (!pkg.startsWith(prefix)) continue;
    const [child] = pkg.slice(prefix.length).split('/', 1);
    if (subdirs.has(child)) return true;
  }
  return false;
}

/** Find the nearest source boundary, preserving workspace aliases. */
async function findBytecodeSourceFolder(
  selected: string,
  project: string,
  { start, output, outputSet }: BytecodeLayout,
  sources: AnalyzedSources | undefined,
  token?: CancellationToken,
): Promise<string> {
  if (!sources || (!sources.paths.size && !sources.unknownPackages.size)) return start;

  const { paths, unknownPackages, outputDepth } = sources;
  const standardOutput = outputSet !== undefined;
  const unverifiedCustomOutput = !standardOutput && outputDepth === undefined;
  let siblingPackages: Set<string> | undefined;
  if (!standardOutput && outputDepth !== undefined && outputDepth > 0) {
    // A partial selection omits sibling packages from the runner's source metadata.
    const branch = path.relative(output, selected).split(path.sep)[0];
    siblingPackages = new Set();
    for (const entry of (await readEntries(output)) ?? []) {
      if (token?.isCancellationRequested) return start;
      if (PROJECT_MARKERS.includes(entry.name)) return output;
      if (entry.isDirectory() && entry.name !== branch) siblingPackages.add(entry.name);
    }
  }

  const unknownDirs = new Set([...unknownPackages].map((name) => name.replaceAll('.', '/')));
  const packageDirs = new Set(unknownDirs);
  for (const source of paths) {
    packageDirs.add(source.substring(0, source.lastIndexOf('/')));
  }
  const candidates = SOURCE_LOOKUP_ROOTS.map((marker) => marker.slice(1));

  async function hasAnalyzedSources(current: string, root: string, children: fs.Dirent[]) {
    const entries = new Map(children.map((entry) => [entry.name, entry]));
    const aboveSelection = !samePath(current, selected);
    for (const dir of packageDirs) {
      if (token?.isCancellationRequested) return false;
      const top = entries.get(dir.split('/', 1)[0]);
      if (dir && !top) continue;
      // A package can survive source deletion or be a broken link. Neither permits ascent.
      if (root && dir) {
        if (top?.isSymbolicLink()) return true;
        const entry = await fs.promises
          .lstat(path.join(current, root, dir))
          .catch(ignoreMissingPath);
        if (entry?.isSymbolicLink()) return true;
        if (!entry?.isDirectory()) continue;
        if (aboveSelection && !unverifiedCustomOutput) return true;
      }
      const files = dir ? await readEntries(path.join(current, root, dir)) : children;
      if (!files) continue;
      // Without a verified layout, src itself may be a compiled package.
      if (root && dir && !files.some((file) => file.isFile() && /\.class$/i.test(file.name))) {
        if (aboveSelection || !hasCompiledSubpackage(files, packageDirs, `${root}/${dir}/`)) {
          return true;
        }
      }
      const hasUnknownSource = unknownDirs.has(dir);
      for (const file of files) {
        if (!file.isFile() && !file.isSymbolicLink()) continue;
        if (
          paths.has(path.posix.join(dir, file.name)) ||
          (hasUnknownSource && /\.java$/i.test(file.name))
        ) {
          return true;
        }
      }
    }
    return false;
  }

  async function isSourceBoundary(current: string, entries: fs.Dirent[]) {
    const branch = path.relative(current, selected).split(path.sep)[0];
    const aboveSelection = branch !== '';
    const peers = aboveSelection ? entries.filter((entry) => entry.name !== branch) : entries;
    if (peers.some(({ name }) => PROJECT_MARKERS.includes(name))) return true;

    const directories = new Set<string>();
    for (const entry of peers) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const sourceRoot = entry.name === 'src' || entry.name === 'java';
      if (sourceRoot && ((aboveSelection && standardOutput) || entry.isSymbolicLink())) return true;
      directories.add(entry.name);
    }

    for (const root of candidates) {
      if (token?.isCancellationRequested) return true;
      if (root && !directories.has(root.split('/')[0])) continue;
      const children = root ? await readEntries(path.join(current, root)) : peers;
      if (!children?.length) continue;
      if (root) {
        for (const child of children) {
          if (token?.isCancellationRequested) return true;
          if (child.isFile() && /\.java$/i.test(child.name)) return true;
          if (!siblingPackages?.has(child.name)) continue;
          if (child.isSymbolicLink()) return true;
          if (!child.isDirectory()) continue;
          const files = await readEntries(path.join(current, root, child.name));
          if (files?.some((file) => !file.isDirectory() && /\.java$/i.test(file.name))) {
            return true;
          }
        }
      }
      if (await hasAnalyzedSources(current, root, children)) return true;
    }
    // With no depth, carry only the preceding ancestor's package context.
    siblingPackages = unverifiedCustomOutput && aboveSelection ? directories : undefined;
    return false;
  }

  // The selection may itself be a module containing multiple outputs.
  if (outputDepth === undefined && !samePath(selected, project)) {
    const entries = await readEntries(selected);
    if (entries?.length && (await isSourceBoundary(selected, entries))) return selected;
  }

  for (let current = start; !samePath(current, project); current = path.dirname(current)) {
    if (token?.isCancellationRequested) return current;
    const entries = await readEntries(current);
    if (!entries?.length || (await isSourceBoundary(current, entries))) return current;
  }
  return project;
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

  async function isSameLocalFile(file: string, candidate: string): Promise<boolean> {
    try {
      const [source, alias] = await Promise.all([
        deps.statLocalPath(file),
        deps.statLocalPath(candidate),
      ]);
      // A volume ID can be unavailable, and ReFS can report -1 for an unusable 64-bit file ID.
      return (
        source.isFile() &&
        alias.isFile() &&
        source.dev !== 0n &&
        source.ino !== 0n &&
        source.ino !== -1n &&
        source.dev === alias.dev &&
        source.ino === alias.ino
      );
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

  interface LinkedOutputLookup {
    roots: SourceFolderLookup['roots'];
    conflictCheckPaths?: ReadonlySet<string>;
    methodChecks?: JarMethodChecks;
  }

  async function resolveBytecodeSources(
    lookup: BytecodeFolderLookup,
    metadata: SourceLookupMetadata,
    paths: readonly string[],
    token?: CancellationToken,
  ): Promise<ReadonlyMap<string, string> | undefined> {
    const { selected, workspaceFolder } = lookup;
    const sources = metadata.analyzedSources;
    // A project may have been registered since planning, or own the target of a directory link.
    const projects = await deps.getProjectRootPaths({ includeWorkspaceFallback: false, token });
    if (token?.isCancellationRequested) return new Map();
    const logicalOwner = findContainingRoot(selected.fsPath, projects);
    if (logicalOwner && !isPathInsideOrEqual(workspaceFolder.fsPath, logicalOwner)) {
      return new Map();
    }

    const realSelected = await deps.realpath(selected.fsPath);
    if (token?.isCancellationRequested) return new Map();
    const physicalOwner = findContainingRoot(realSelected, projects);
    if (logicalOwner && physicalOwner && !samePath(logicalOwner, physicalOwner)) return new Map();
    const owner = physicalOwner ?? logicalOwner;
    const project = owner ? Uri.file(owner) : workspaceFolder;
    const location = physicalOwner ? realSelected : selected.fsPath;
    const layout = bytecodeLayout(location, project.fsPath, sources?.outputDepth);
    if (!layout) return new Map();

    // Query all source mappings before narrowing to the selected output.
    const outcome = await deps.getClasspathsOutcome(project, {
      expectedProjectRoot: project,
      projectAnalysis: true,
      scope: 'test',
      token,
    });
    if (token?.isCancellationRequested) return new Map();
    if (outcome.status === 'resolved') {
      const { sourceOutputs = {}, hasVerifiedProjectLink } = outcome.classpath;
      const mapped = findContainingRoot(location, Object.values(sourceOutputs));
      if (mapped) {
        // A directory inside a registered output may itself contain a separate build.
        const requireExactOutput =
          sources?.outputDepth !== undefined || (physicalOwner !== undefined && !logicalOwner);
        if (requireExactOutput && !samePath(mapped, layout.output)) return new Map();
        const roots = Object.entries(sourceOutputs)
          .filter(
            ([root, output]) =>
              samePath(output, mapped) && isPathInsideOrEqual(project.fsPath, root),
          )
          .map(([root]) => ({ root, canLink: true }));
        const scope = hasVerifiedProjectLink ? 'runtime' : 'all';
        return resolveFolderSources({ folder: project, roots, scope }, paths, token);
      }
    } else if (outcome.issues.some((issue) => issue.code === 'JAVA_PROJECT_METADATA_MISMATCH')) {
      return new Map();
    }

    // Never replace a registered owner's missing mapping with another project's sources.
    if (owner) return new Map();

    const folder = await findBytecodeSourceFolder(location, project.fsPath, layout, sources, token);
    if (token?.isCancellationRequested) return new Map();
    // A boundary at the selected folder stops ascent but cannot establish output ownership.
    if (samePath(folder, location) && !samePath(location, project.fsPath)) return new Map();

    const logical = bytecodeSourceRoots(folder, layout.outputSet);
    if (samePath(location, realSelected)) return resolveFolderSources(logical, paths, token);

    const linked = await linkedOutputLookup(lookup, folder, realSelected, metadata, token);
    if (token?.isCancellationRequested) return new Map();
    const local = { ...logical, methodChecks: linked?.methodChecks };
    if (!linked?.roots.length) return resolveFolderSources(local, paths, token);

    const lookupWithPeers = {
      ...logical,
      roots: [...logical.roots, ...linked.roots],
      hasLinkedOutputPeers: true,
    };
    if (!linked.conflictCheckPaths) return resolveFolderSources(lookupWithPeers, paths, token);

    // A path shared by loose and archived classes gets one conflict check.
    const checkedPaths: string[] = [];
    const localPaths: string[] = [];
    for (const sourcePath of paths) {
      if (linked.conflictCheckPaths.has(sourcePath)) checkedPaths.push(sourcePath);
      else localPaths.push(sourcePath);
    }
    if (!checkedPaths.length) return resolveFolderSources(local, paths, token);

    const matches = await resolveFolderSources(lookupWithPeers, checkedPaths, token);
    if (matches === undefined || !localPaths.length) return matches;
    if (token?.isCancellationRequested) return new Map();

    // A partial result must not replace diagnostics for the entire selection.
    const localMatches = await resolveFolderSources(local, localPaths, token);
    if (token?.isCancellationRequested) return new Map();
    if (localMatches === undefined) return undefined;

    return new Map([...matches, ...localMatches]);
  }

  async function linkedOutputBoundary(
    selected: string,
    workspaceFolder: string,
    realSelected: string,
    token?: CancellationToken,
  ) {
    const realWorkspace = await deps.realpath(workspaceFolder);
    // A linked workspace alone does not introduce a second output location.
    const expected = path.join(realWorkspace, path.relative(workspaceFolder, selected));
    if (token?.isCancellationRequested || samePath(expected, realSelected)) return undefined;

    // A nested workspace opened through an alias may be more specific than a direct match.
    const realRoots = [realWorkspace];
    for (const uri of getWorkspaceFolderUris()) {
      if (uri.scheme !== 'file' || samePath(uri.fsPath, workspaceFolder)) continue;
      const root = await deps.realpath(uri.fsPath).catch(() => undefined);
      if (token?.isCancellationRequested) return undefined;
      if (root) realRoots.push(root);
    }
    return { realWorkspace, boundary: findContainingRoot(realSelected, realRoots) };
  }

  async function isJarInLinkedExternalOutput(
    resource: Uri | undefined,
    folders: readonly string[],
    token?: CancellationToken,
  ): Promise<boolean> {
    if (resource?.scheme !== 'file' || path.extname(resource.fsPath).toLowerCase() !== '.jar')
      return false;
    const directory = path.dirname(resource.fsPath);
    const root = findContainingRoot(directory, folders);
    if (!root || samePath(root, directory)) return false;

    // A failed optional link check must not disable the existing standalone artifact lookup.
    const real = await deps.realpath(directory).catch(() => undefined);
    if (!real || samePath(real, directory) || token?.isCancellationRequested) return false;
    const link = await linkedOutputBoundary(directory, root, real, token).catch(() => undefined);
    return link !== undefined && !link.boundary;
  }

  async function linkedOutputLookup(
    { selected, workspaceFolder }: BytecodeFolderLookup,
    folder: string,
    realSelected: string,
    { analyzedSources: sources, methodChecks }: SourceLookupMetadata,
    token?: CancellationToken,
  ): Promise<LinkedOutputLookup | undefined> {
    const link = await linkedOutputBoundary(
      selected.fsPath,
      workspaceFolder.fsPath,
      realSelected,
      token,
    );
    if (!link) return undefined;
    const { realWorkspace, boundary } = link;
    if (!boundary) {
      const depth =
        sources?.outputDepth ?? sources?.looseClassOutputDepth ?? sources?.mixedOutput?.depth;
      return {
        roots: externalOutputPeers(realSelected, depth),
        conflictCheckPaths: sources?.mixedOutput?.looseSourcePaths,
        methodChecks,
      };
    }
    const layout = bytecodeLayout(realSelected, boundary, sources?.outputDepth);
    if (!layout) return undefined;

    // Include an independent workspace root, but stop before a shared ancestor.
    const realFolder = samePath(folder, workspaceFolder.fsPath)
      ? realWorkspace
      : await deps.realpath(folder);
    if (token?.isCancellationRequested) return undefined;
    let limit = layout.start;
    while (!samePath(limit, boundary) && !isPathInsideOrEqual(limit, realFolder)) {
      limit = path.dirname(limit);
    }
    const peer = samePath(layout.start, limit)
      ? limit
      : await findBytecodeSourceFolder(realSelected, limit, layout, sources, token);
    if (isPathInsideOrEqual(peer, realFolder)) return undefined;

    // These roots can veto a conflicting match but cannot supply a source link.
    const roots = bytecodeSourceRoots(peer, layout.outputSet).roots.map(({ root }) => ({
      root,
      canLink: false,
    }));
    return { roots };
  }

  async function resolveFolderSources(
    {
      folder,
      roots,
      scope,
      hasLinkedOutputPeers = false,
      methodChecks,
    }: SourceFolderLookup & {
      scope?: ProjectSourceScope;
      hasLinkedOutputPeers?: boolean;
      methodChecks?: JarMethodChecks;
    },
    paths: readonly string[],
    token?: CancellationToken,
    onFileError?: () => void,
  ): Promise<ReadonlyMap<string, string> | undefined> {
    if (!roots.some(({ canLink }) => canLink)) return new Map();

    // An empty map is a valid miss. If we cannot verify the folder, no match can be trusted.
    const target = scope ? folder.toString() : buildFolderSourceLookup(roots, hasLinkedOutputPeers);
    let matches: ReadonlyMap<string, string>;
    let realFolder: string;
    try {
      matches = await deps.requestProjectSourcePaths(
        methodChecks?.size && typeof target !== 'string' ? { ...target, methodChecks } : target,
        paths,
        scope ?? 'all',
        token,
      );
      if (!matches.size || token?.isCancellationRequested) return new Map();
      realFolder = await deps.realpath(folder.fsPath);
    } catch (error) {
      if (token?.isCancellationRequested) return new Map();
      deps.logger.log(`Project source lookup failed for ${folder}: ${String(error)}`);
      return undefined;
    }

    // JDT checks exclusions and uniqueness. Require each match to belong to a mapped root.
    const resolved = new Map<string, string>();
    for (const [relative, file] of matches) {
      if (token?.isCancellationRequested) break;
      const owner = roots.find(({ root }) => samePath(path.join(root, relative), file));
      if (!owner) continue;

      let realFile: string | undefined;
      try {
        realFile = await deps.realpath(file).catch(ignoreMissingPath);
      } catch {
        onFileError?.();
        continue;
      }
      if (!realFile) continue;
      const isLocal = isPathInsideOrEqual(realFolder, realFile);
      if (isLocal) {
        // Express the real file under the selected folder so a linked workspace keeps its URI.
        const localFile = path.join(folder.fsPath, path.relative(realFolder, realFile));
        if (
          !samePath(file, localFile) &&
          isPathInsideOrEqual(folder.fsPath, localFile) &&
          roots.some(
            ({ root, canLink }) => canLink && samePath(path.join(root, relative), localFile),
          )
        ) {
          resolved.set(relative, localFile);
          continue;
        }
        if (owner.canLink && isPathInsideOrEqual(folder.fsPath, file)) {
          resolved.set(relative, file);
          continue;
        }
      } else if (!hasLinkedOutputPeers || !owner.canLink) {
        continue;
      }

      // A local hard link may have been replaced since Java checked Files.isSameFile.
      for (const { root, canLink } of roots) {
        if (token?.isCancellationRequested) break;
        if (!canLink) continue;

        const candidate = path.join(root, relative);
        if (!isPathInsideOrEqual(folder.fsPath, candidate)) continue;
        const realCandidate = await deps.realpath(candidate).catch(() => undefined);
        if (!realCandidate || !isPathInsideOrEqual(realFolder, realCandidate)) continue;
        const isValidAlias = isLocal
          ? samePath(realCandidate, realFile)
          : await isSameLocalFile(file, candidate);
        if (!isValidAlias) continue;

        resolved.set(relative, candidate);
        break;
      }
    }
    if (token?.isCancellationRequested) resolved.clear();
    return resolved;
  }

  async function resolveProjectFindings(
    findings: Finding[],
    lookup: SourceLookupContext & SourceLookupMetadata,
    token?: CancellationToken,
  ): Promise<ResolvedFindings> {
    const { project } = lookup;
    const fallbackOnly = typeof project === 'object' && 'fallback' in project;
    const target = fallbackOnly ? project.fallback : project;
    const shouldKeepFullPath = (finding: Finding) =>
      fallbackOnly && path.isAbsolute(finding.location.fullPath ?? '');

    const paths = new Set<string>();
    const bytecode = typeof target === 'object' && 'selected' in target;
    const skipUnknownPaths = bytecode || target === 'metadata-failed';
    for (const finding of findings) {
      if (shouldKeepFullPath(finding)) continue;
      const { realSourcePath } = finding.location;
      if (skipUnknownPaths && realSourcePath && path.basename(realSourcePath) === '<Unknown>')
        continue;
      if (realSourcePath) paths.add(realSourcePath);
    }
    let resolved: ReadonlyMap<string, string> | undefined = new Map();
    let fileVerificationFailed = false;
    if (typeof target === 'object' && paths.size > 0 && !token?.isCancellationRequested) {
      try {
        if (bytecode) {
          resolved = await resolveBytecodeSources(target, lookup, [...paths], token);
        } else if ('folder' in target) {
          resolved = await resolveFolderSources(target, [...paths], token, () => {
            fileVerificationFailed = true;
          });
        } else if ('projectRoots' in target) {
          const { preferredResource, methodChecks } = lookup;
          const request = buildWorkspaceSourceLookup(target.projectRoots, target.workspaceFolders);
          const checkJar =
            !!methodChecks?.size &&
            (await isJarInLinkedExternalOutput(preferredResource, target.workspaceFolders, token));
          if (!token?.isCancellationRequested) {
            resolved = await deps.requestProjectSourcePaths(
              checkJar ? { ...request, methodChecks } : request,
              [...paths],
              'all',
              token,
            );
          }
        } else {
          resolved = await deps.requestProjectSourcePaths(
            target.uri.toString(),
            [...paths],
            target.scope,
            token,
          );
        }
      } catch (error) {
        if (!token?.isCancellationRequested) {
          const resource = bytecode
            ? target.selected
            : 'uri' in target
              ? target.uri
              : 'folder' in target
                ? target.folder
                : 'workspace';
          deps.logger.log(`Project source lookup failed for ${resource}: ${String(error)}`);
        }
      }
    }

    const mapped = findings.map((finding): Finding => {
      if (shouldKeepFullPath(finding)) return finding;
      const { location } = finding;
      const fullPath = location.realSourcePath ? resolved?.get(location.realSourcePath) : undefined;
      return {
        ...finding,
        location: fullPath
          ? { ...location, fullPath }
          : { ...location, fullPath: undefined, sourceResolution: 'unresolved' },
      };
    });
    const managedSource = typeof target === 'object' && 'folder' in target && target.managed;
    const failed =
      (target === 'metadata-failed' && paths.size > 0) ||
      ((bytecode || managedSource) && resolved === undefined) ||
      (managedSource && fileVerificationFailed);
    return failed && !token?.isCancellationRequested
      ? { findings: mapped, folderSourceLookupFailed: true }
      : { findings: mapped };
  }

  async function addFullPaths(
    findings: Finding[],
    lookup: SourceLookupContext & SourceLookupMetadata = {},
    token?: CancellationToken,
  ): Promise<ResolvedFindings> {
    if (!findings.length) {
      return { findings: [] };
    }

    if (lookup.project !== undefined) {
      return resolveProjectFindings(findings, lookup, token);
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
    return { findings: resolved };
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
