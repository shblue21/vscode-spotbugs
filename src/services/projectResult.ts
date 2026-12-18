import { formatAnalysisErrors, isIncompleteAnalysisWarning } from '../model/analysisErrors';
import type { AnalysisOutcome } from '../model/analysisOutcome';
import type { Finding } from '../model/finding';
import { NO_CLASS_TARGETS_CODE } from '../workspace/analysisTargetCodes';
import type { AnalysisReportRun, AnalysisReportSummary } from '../model/analysisReport';

export interface ProjectResult {
  projectUri: string;
  findings: Finding[];
  error?: string;
  errorCode?: string;
  analysisIncomplete?: boolean;
  spotbugsVersion?: string;
  reportSummary?: AnalysisReportSummary;
  nativeSarif?: string;
  baselineXml?: string;
}

export function projectResultFromOutcome(
  projectUri: string,
  outcome: AnalysisOutcome,
): ProjectResult {
  const result: ProjectResult = { projectUri, findings: outcome.findings };
  if (outcome.warnings?.some(isIncompleteAnalysisWarning)) {
    result.analysisIncomplete = true;
  }
  if (outcome.failure) {
    result.error = outcome.failure.message;
    result.errorCode = outcome.failure.code;
    return result;
  }

  if (Array.isArray(outcome.errors) && outcome.errors.length > 0 && outcome.findings.length === 0) {
    const combined = formatAnalysisErrors(outcome.errors);
    result.error = `SpotBugs analysis failed: ${combined}`;
    result.errorCode = outcome.errors.find((error) => !!error.code)?.code;
    return result;
  }

  if (outcome.baselineXml) result.baselineXml = outcome.baselineXml;
  if (outcome.stats?.spotbugsVersion) {
    result.spotbugsVersion = outcome.stats.spotbugsVersion;
  }
  if (outcome.reportSummary) {
    result.reportSummary = outcome.reportSummary;
  }
  if (outcome.nativeSarif) {
    result.nativeSarif = outcome.nativeSarif;
  }
  return result;
}

export function projectFailureStatus(result: ProjectResult): 'failed' | 'skipped' | undefined {
  if (result.errorCode === NO_CLASS_TARGETS_CODE) return 'skipped';
  return result.error ? 'failed' : undefined;
}

export function projectReportRun(result: ProjectResult): AnalysisReportRun {
  const analysisStatus = projectFailureStatus(result);
  return {
    projectUri: result.projectUri,
    findings: result.findings,
    analysisStatus,
    ...(!analysisStatus && result.analysisIncomplete ? { analysisIncomplete: true } : {}),
    spotbugsVersion: result.spotbugsVersion,
    summary: result.reportSummary,
    nativeSarif: result.nativeSarif,
    baselineXml: result.baselineXml,
  };
}
