import type { DetectorOverrides } from '../services/pluginConfiguration';
import type { AnalysisExecutionOptions, AnalysisInputKind } from './analysisExecutionUnit';
import type { AnalysisReportSummary } from './analysisReport';
import type { Bug } from './bug';

export interface AnalysisPlugin {
  path: string;
  detectors: DetectorOverrides;
}

export interface AnalysisRequestPayload extends AnalysisExecutionOptions {
  inputs: Array<{
    kind: AnalysisInputKind;
    path: string;
    nestedSourceRoots?: string[];
    checkMissingOutputs?: boolean;
  }>;
  effort: string;
  minimumConfidence?: 'high' | 'medium' | 'low';
  targetResolutionRoots?: string[] | null;
  runtimeClasspaths?: string[] | null;
  extraAuxClasspaths?: string[] | null;
  /** Source roots used to select bytecode. */
  sourcepaths?: string[] | null;
  /** Roots for finding source files. Defaults to sourcepaths when omitted or null. */
  sourceLookupPaths?: string[] | null;
  sourceOutputs?: Record<string, string> | null;
  priorityThreshold?: number;
  includeFilterPaths?: string[];
  excludeFilterPaths?: string[];
  excludeBaselineBugsPaths?: string[];
  plugins?: AnalysisPlugin[];
  detectors?: DetectorOverrides;
}

export interface AnalysisRequest {
  targetPath: string;
  payload: AnalysisRequestPayload;
}

export interface AnalysisError {
  code?: string;
  message?: string;
}

export type AnalysisWarning = AnalysisError;

export interface AnalysisStats {
  target?: string;
  durationMs?: number;
  findingCount?: number;
  spotbugsVersion?: string;
  targetResolutionRootCount?: number;
  runtimeClasspathCount?: number;
  extraAuxClasspathCount?: number;
  auxClasspathCount?: number;
  targetCount?: number;
  pluginCount?: number;
}

export interface AnalysisResponse<TBug = Bug> {
  missingClasses?: string[];
  results?: TBug[];
  errors?: AnalysisError[];
  warnings?: AnalysisWarning[];
  stats?: AnalysisStats;
  reportSummary?: AnalysisReportSummary & {
    analyzedClassNames?: string[];
    analyzedSourcePaths?: string[];
    unknownSourcePackages?: string[];
    analyzedOutputDepth?: number;
    looseClassOutputDepth?: number;
    mixedOutput?: { depth: number; looseSourcePaths: string[] };
  };
  nativeSarif?: string;
  baselineXml?: string;
}
