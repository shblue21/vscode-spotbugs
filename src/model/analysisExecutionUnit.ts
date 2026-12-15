import type { Uri } from 'vscode';

interface PathAnalysisInput {
  kind: 'source' | 'artifact';
  path: string;
  nestedSourceRoots?: readonly string[];
  resolutionRoots?: readonly string[] | null;
  sourceOutputs?: Readonly<Record<string, string>> | null;
}

interface AnalysisEnvironment {
  runtimeClasspaths?: readonly string[] | null;
}

export type ArchiveProject = Uri | 'unavailable';

export interface SourceLookupContext {
  preferredResource?: Uri;
  roots?: readonly string[] | null;
  /** A failed discovery must not let an archive fall back to unrelated projects. */
  archiveProject?: ArchiveProject;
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
