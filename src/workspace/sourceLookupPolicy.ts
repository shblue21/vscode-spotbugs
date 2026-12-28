import * as path from 'path';
import { Uri } from 'vscode';
import type {
  AnalysisInputKind,
  ProjectLookupPolicy,
  SourceFolderLookup,
  SourceLookupContext,
} from '../model/analysisExecutionUnit';
import type { FolderSources, SourceSelection } from './classpathTypes';
import {
  classifyJavaOutputPath,
  classifyJavaSourcePath,
  inferProjectRootFromOutputPath,
  matchJavaSourceDirectory,
  normalizeForSourceSet,
  OUTPUT_PROJECT_ROOT_SUFFIXES,
  SOURCE_DIRECTORY_MARKERS,
  type JavaSourceSet,
} from './javaSourcePaths';
import {
  findContainingRoot,
  isPathInsideOrEqual,
  relativePath,
  samePath,
  uniquePaths,
} from './pathIdentity';

// For source selections, the project root participates in ambiguity checks only.
export const SOURCE_LOOKUP_ROOTS = [...SOURCE_DIRECTORY_MARKERS, '/java', ''];

export function createSourceLookup(
  preferredResource: Uri,
  kind: AnalysisInputKind,
  sourcepaths: readonly string[] | undefined,
  project: ProjectLookupPolicy | undefined,
): SourceLookupContext {
  // Keep runner-resolved paths and prevent fallback to unrelated projects.
  if (project === undefined && kind !== 'artifact' && sourcepaths?.length) {
    project = { fallback: 'unavailable' };
  }
  return { preferredResource, project, roots: sourcepaths?.slice() };
}

export interface ResourceLookupPlan {
  projectLookup: ProjectLookupPolicy;
  sourceFolder?: SourceFolderLookup;
  includeAnalyzedSourcePaths?: boolean;
}

interface SourceFolderSelection {
  kind: 'source';
  outputPath: string;
  managed?: boolean;
  sourceSelection?: SourceSelection;
  folderSources?: FolderSources;
  metadataStatus?: 'failed' | 'mismatch';
}

type SourceFolderFallback = SourceFolderLookup | 'unavailable' | 'metadata-failed';

export function planFolderLookup(
  folder: Uri,
  selection: SourceFolderSelection | { kind: 'bytecode'; workspaceFolder?: Uri },
): ResourceLookupPlan {
  if (selection.kind === 'source') {
    const fallback = createSourceFolderLookup(folder, selection);
    if (typeof fallback === 'string') return { projectLookup: { fallback } };
    if (selection.managed) {
      return { projectLookup: { fallback: { ...fallback, managed: true } } };
    }
    return { projectLookup: { fallback }, sourceFolder: fallback };
  }

  const { workspaceFolder } = selection;
  if (
    !workspaceFolder ||
    workspaceFolder.scheme !== 'file' ||
    !isPathInsideOrEqual(workspaceFolder.fsPath, folder.fsPath)
  ) {
    return { projectLookup: { fallback: 'unavailable' }, includeAnalyzedSourcePaths: false };
  }

  // Even a direct child can be a module containing its own sources and outputs.
  return {
    projectLookup: { fallback: { selected: folder, workspaceFolder } },
    includeAnalyzedSourcePaths: !samePath(folder.fsPath, workspaceFolder.fsPath),
  };
}

export interface BytecodeLayout {
  output: string;
  start: string;
  /** Standard outputs can be shared ('unknown'). Custom outputs have no source set. */
  outputSet?: JavaSourceSet;
}

export function bytecodeLayout(
  selected: string,
  project: string,
  depth: number | undefined,
): BytecodeLayout | undefined {
  if (!isPathInsideOrEqual(project, selected)) return undefined;
  let output = selected;
  for (let i = 0; i < (depth ?? 0); i++) {
    if (samePath(output, project)) return undefined;
    output = path.dirname(output);
  }

  // Only an unverified selection can still have package segments after a standard output.
  const relative = '/' + normalizeForSourceSet(relativePath(project, output));
  let start = samePath(output, project) ? project : path.dirname(output);
  let outputSet: JavaSourceSet | undefined;
  let first = relative.length;
  for (const suffix of OUTPUT_PROJECT_ROOT_SUFFIXES) {
    if (depth !== undefined && !relative.endsWith(suffix)) continue;
    const index =
      depth === undefined
        ? (relative + '/').indexOf(suffix + '/')
        : relative.length - suffix.length;
    if (index < 0 || index >= first) continue;
    first = index;
    start = path.join(project, relative.slice(0, index));
    outputSet = classifyJavaOutputPath(suffix);
  }
  return { output, start, outputSet };
}

export function bytecodeSourceRoots(
  folder: string,
  outputSet: JavaSourceSet = 'unknown',
): SourceFolderLookup {
  const roots = SOURCE_LOOKUP_ROOTS.map((marker) => ({
    root: path.join(folder, marker),
    // Additional source directories participate only in ambiguity checks.
    canLink: marker !== '/java' && marker !== '/src/java' && isOutputCompatible(marker, outputSet),
  }));
  return { folder: Uri.file(folder), roots };
}

/** Compatible external source roots can veto a local match but cannot supply a source link. */
export function externalOutputPeers(
  realSelected: string,
  depth: number | undefined,
): SourceFolderLookup['roots'] {
  if (depth === undefined) return [];
  // Layout normalization would turn a literal POSIX backslash into a path separator.
  if (path.sep === '/' && realSelected.includes('\\')) return [];

  const volumeRoot = path.parse(realSelected).root;
  const layout = bytecodeLayout(realSelected, volumeRoot, depth);
  if (!layout || samePath(layout.start, volumeRoot)) return [];

  const { start, outputSet } = layout;
  if (outputSet !== 'main' && outputSet !== 'test') return [];

  const src = path.join(start, 'src');
  return bytecodeSourceRoots(start, outputSet)
    .roots.filter(({ root, canLink }) => canLink && isPathInsideOrEqual(src, root))
    .map(({ root }) => ({ root, canLink: false }));
}

function createSourceFolderLookup(
  folder: Uri,
  selection: SourceFolderSelection,
): SourceFolderFallback {
  const { managed, folderSources, outputPath, sourceSelection } = selection;
  if (managed && sourceSelection === 'empty') return 'unavailable';
  if (!managed || !folderSources) return inferSourceFolderLookup(folder, selection);

  const owner = findContainingRoot(
    folder.fsPath,
    folderSources.map(({ root }) => root),
  );
  const inSelection = ({ root }: FolderSources[number]) =>
    owner ? samePath(owner, root) : isPathInsideOrEqual(folder.fsPath, root);
  const selected = folderSources.filter(inSelection);
  if (!selected.length) return 'unavailable';

  // Check every source sharing the actual output, but only link the selected roots.
  const owners = folderSources.filter(({ output }) => output && samePath(output, outputPath));
  if (owners.length) {
    if (!owners.some(inSelection)) return 'unavailable';
    return {
      folder,
      roots: owners.map((source) => ({ root: source.root, canLink: inSelection(source) })),
    };
  }

  // External builds can split a shared JDT output into separate main and test outputs.
  const peers = folderSources.filter((source) => {
    const { output } = source;
    if (!output || inSelection(source)) return false;
    return selected.some((other) => other.output && samePath(output, other.output));
  });
  return inferSourceFolderLookup(folder, selection, peers);
}

function inferSourceFolderLookup(
  folder: Uri,
  { outputPath: output, managed, metadataStatus, folderSources }: SourceFolderSelection,
  peers: FolderSources = [],
): SourceFolderFallback {
  // Classify paths relative to the selected output's project, ignoring parent directory names.
  const projectRoot = inferProjectRootFromOutputPath(output);
  if (!projectRoot || !isPathInsideOrEqual(projectRoot, folder.fsPath)) return 'unavailable';
  const selected = matchJavaSourceDirectory(`/${relativePath(projectRoot, folder.fsPath)}`);
  if (!selected) return 'unavailable';

  const selectedSet = classifyJavaSourcePath(selected.root);
  const outputSet = classifyJavaOutputPath(`/${relativePath(projectRoot, output)}`);
  // An output directory alone cannot identify the source set.
  const canNarrowBySourceSet = selectedSet !== 'unknown' && selectedSet === outputSet;
  const selectsWholeSrc = selected.root === '/src' && !selected.relative;
  let markers = SOURCE_LOOKUP_ROOTS;
  if (!markers.includes(selected.root)) {
    if (managed && metadataStatus && !folderSources) {
      return metadataStatus === 'failed' ? 'metadata-failed' : 'unavailable';
    }
    // A nested selection may use its parent project's output. Other roots can veto a match.
    markers = managed ? [selected.root, ...SOURCE_LOOKUP_ROOTS] : [selected.root];
  }
  const roots = [];
  for (const marker of markers) {
    const outputCompatible = isOutputCompatible(marker, outputSet);
    if (canNarrowBySourceSet && !outputCompatible) continue;

    const inSelection = marker === selected.root || (selectsWholeSrc && marker.startsWith('/src/'));
    roots.push({ root: path.join(projectRoot, marker), canLink: outputCompatible && inSelection });
  }
  // Keep the decisions above for standard roots. Custom JDT roots can still veto a match.
  for (const root of uniquePaths(peers.map((source) => source.root))) {
    if (markers.some((marker) => samePath(path.join(projectRoot, marker), root))) continue;
    roots.push({ root, canLink: false });
  }
  return { folder, roots };
}

function isOutputCompatible(sourceRoot: string, outputSet: JavaSourceSet): boolean {
  const sourceSet = classifyJavaSourcePath(sourceRoot);
  return outputSet === 'unknown' || sourceSet === 'unknown' || outputSet === sourceSet;
}
