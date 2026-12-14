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

interface SourceLookupContext {
  preferredResource?: Uri;
  roots?: readonly string[] | null;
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
