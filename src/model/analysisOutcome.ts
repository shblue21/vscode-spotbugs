import { Finding } from './finding';
import { AnalysisError, AnalysisStats, AnalysisWarning } from './analysisProtocol';
import type { DiagnosticMetadata } from './analysisMetadata';
import type { AnalysisReportSummary } from './analysisReport';

type AnalysisNoticeLevel = 'info' | 'warn' | 'error';

export interface AnalysisNotice {
  level: AnalysisNoticeLevel;
  code?: string;
  message: string;
}

type AnalysisFailureKind = 'target' | 'invalid-json' | 'analysis-error';

export type ProjectSkipReason = 'test-only' | 'no-usable-output';

interface AnalysisFailure {
  kind: AnalysisFailureKind;
  level: AnalysisNoticeLevel;
  message: string;
  code?: string;
  skipReason?: ProjectSkipReason;
}

export interface ResolvedFindings {
  findings: Finding[];
  /** A failed folder lookup cannot establish which existing diagnostics to clear. */
  folderSourceLookupFailed?: true;
}

export interface AnalysisOutcome extends DiagnosticMetadata, ResolvedFindings {
  errors?: AnalysisError[];
  warnings?: AnalysisWarning[];
  stats?: AnalysisStats;
  reportSummary?: AnalysisReportSummary;
  nativeSarif?: string;
  baselineXml?: string;
  targetPath?: string;
  failure?: AnalysisFailure;
}
