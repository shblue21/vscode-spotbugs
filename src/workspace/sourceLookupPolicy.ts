import * as path from 'path';
import { Uri } from 'vscode';
import type {
  AnalysisInputKind,
  ProjectLookupPolicy,
  SourceFolderLookup,
  SourceLookupContext,
} from '../model/analysisExecutionUnit';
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
import { isPathInsideOrEqual, relativePath, samePath } from './pathIdentity';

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

export function planFolderLookup(
  folder: Uri,
  selection:
    | { kind: 'source'; outputPath: string; managed?: boolean }
    | { kind: 'bytecode'; workspaceFolder?: Uri },
): ResourceLookupPlan {
  if (selection.kind === 'source') {
    const fallback = createSourceFolderLookup(folder, selection.outputPath, selection.managed);
    if (fallback === 'unavailable') return { projectLookup: { fallback } };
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
  output: string,
  managed = false,
): SourceFolderLookup | 'unavailable' {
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
  return { folder, roots };
}

function isOutputCompatible(sourceRoot: string, outputSet: JavaSourceSet): boolean {
  const sourceSet = classifyJavaSourcePath(sourceRoot);
  return outputSet === 'unknown' || sourceSet === 'unknown' || outputSet === sourceSet;
}
