import type { Uri } from 'vscode';

export type AnalysisInputKind = 'source' | 'artifact' | 'compilation-unit';

interface PathAnalysisInput {
  kind: AnalysisInputKind;
  path: string;
  nestedSourceRoots?: readonly string[];
  resolutionRoots?: readonly string[] | null;
  sourceOutputs?: Readonly<Record<string, string>> | null;
}

interface AnalysisEnvironment {
  runtimeClasspaths?: readonly string[] | null;
}

export type ProjectSourceScope = 'all' | 'runtime';
export type ProjectSourceLookup = { uri: Uri; scope: ProjectSourceScope } | 'unavailable';

/** Strict lookups recheck all runner paths. Fallback lookups preserve absolute paths. */
export type ProjectLookupPolicy = ProjectSourceLookup | { fallback: ProjectSourceLookup };

export interface SourceLookupContext {
  preferredResource?: Uri;
  roots?: readonly string[] | null;
  project?: ProjectLookupPolicy;
}

export interface AnalysisExecutionOptions {
  includeBaselineXml?: boolean;
}

export interface AnalysisExecutionUnit {
  inputs: readonly PathAnalysisInput[];
  environment: AnalysisEnvironment;
  targetSourceRoots: readonly string[] | undefined;
  sourceLookup: SourceLookupContext;
  options?: AnalysisExecutionOptions;
}
