import type { Uri } from 'vscode';

export type ClasspathScope = 'runtime' | 'test';
export type ProjectRef = string | Uri | undefined;

export type SourceSelection = 'unknown' | 'source-less' | 'empty' | 'selected';

/** JDT registrations for source lookup only, independent of the analysis inputs. */
export type FolderSources = readonly { root: string; output?: string }[];

export interface MappedSourceRoot {
  path: string;
  output: string;
  nestedSourceRoots: string[];
}

export interface ProjectSourceInfo {
  hasRuntimeSources: boolean;
  runtimeOnlyOutputs: string[];
  testOnlyOutputs: string[];
  externalRuntimeSources: readonly MappedSourceRoot[];
}

export interface ClasspathResult {
  projectRoot: string;
  /** The workspace folder was verified against an internal JDT project. */
  hasVerifiedProjectLink?: boolean;
  runtimeClasspaths: string[];
  targetResolutionRoots: string[];
  sourcepaths: string[];
  sourceOutputs?: Record<string, string>;
  sharedSources?: MappedSourceRoot[];
  /** Runtime and test output information derived from all registered source roots. */
  projectSourceInfo?: ProjectSourceInfo;
  /** Distinguishes unavailable source metadata from a confirmed empty scope. */
  sourceSelection: SourceSelection;
}
