import type { Uri } from 'vscode';

export type AnalysisInputKind = 'source' | 'artifact' | 'compilation-unit';

interface PathAnalysisInput {
  kind: AnalysisInputKind;
  path: string;
  nestedSourceRoots?: readonly string[];
  /** Check mapped source outputs during project and workspace analysis. */
  checkMissingOutputs?: boolean;
  resolutionRoots?: readonly string[] | null;
  sourceOutputs?: Readonly<Record<string, string>> | null;
}

interface AnalysisEnvironment {
  runtimeClasspaths?: readonly string[] | null;
}

export type ProjectSourceScope = 'all' | 'runtime';
export type ProjectSourceLookup = { uri: Uri; scope: ProjectSourceScope } | 'unavailable';

export interface SourceFolderLookup {
  folder: Uri;
  /** All roots participate in ambiguity checks. Only roots with canLink may supply a source link. */
  roots: readonly { root: string; canLink: boolean }[];
}

/**
 * Project and workspace lookups recheck all runner paths.
 * Fallback lookups preserve absolute paths.
 */
export type ProjectLookupPolicy =
  | ProjectSourceLookup
  | { fallback: ProjectSourceLookup | SourceFolderLookup }
  | { projectRoots: readonly string[]; workspaceFolders: readonly string[] };

export interface SourceLookupContext {
  preferredResource?: Uri;
  roots?: readonly string[] | null;
  project?: ProjectLookupPolicy;
}

export interface AnalysisExecutionOptions {
  includeBaselineXml?: boolean;
  includeAnalyzedClassNames?: boolean;
}

export interface AnalysisExecutionUnit {
  inputs: readonly PathAnalysisInput[];
  environment: AnalysisEnvironment;
  targetSourceRoots: readonly string[] | undefined;
  sourceLookup: SourceLookupContext;
  options?: AnalysisExecutionOptions;
}
