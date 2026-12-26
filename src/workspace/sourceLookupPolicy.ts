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
  SOURCE_DIRECTORY_MARKERS,
  type JavaSourceSet,
} from './javaSourcePaths';
import { isPathInsideOrEqual, relativePath } from './pathIdentity';

// The project root participates in ambiguity checks only.
const SOURCE_LOOKUP_ROOTS = [...SOURCE_DIRECTORY_MARKERS, '/java', ''];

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
}

export function planFolderLookup(
  folder: Uri,
  selection: { kind: 'source'; outputPath: string },
): ResourceLookupPlan {
  const fallback = createSourceFolderLookup(folder, selection.outputPath);
  return {
    projectLookup: { fallback },
    sourceFolder: fallback === 'unavailable' ? undefined : fallback,
  };
}

function createSourceFolderLookup(folder: Uri, output: string): SourceFolderLookup | 'unavailable' {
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
  const markers = SOURCE_LOOKUP_ROOTS.includes(selected.root)
    ? SOURCE_LOOKUP_ROOTS
    : [selected.root];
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
