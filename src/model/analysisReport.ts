import type { Finding } from './finding';

export interface AnalysisReportSummary {
  analyzedCodeSize?: number;
  analyzedClassCount?: number;
  analyzedPackageCount?: number;
}

export interface AnalysisReportRun {
  projectUri: string;
  findings: Finding[];
  analysisStatus?: 'failed' | 'skipped';
  /** The runner reported an incomplete analysis. Findings remain available. */
  analysisIncomplete?: boolean;
  spotbugsVersion?: string;
  summary?: AnalysisReportSummary;
  nativeSarif?: string;
  baselineXml?: string;
}
