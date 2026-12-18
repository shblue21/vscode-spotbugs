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
  if (outcome.failure) {
    return {
      projectUri,
      findings: outcome.findings,
      error: outcome.failure.message,
      errorCode: outcome.failure.code,
    };
  }

  if (Array.isArray(outcome.errors) && outcome.errors.length > 0 && outcome.findings.length === 0) {
    const combined = formatAnalysisErrors(outcome.errors);
    const firstErrorCode = outcome.errors.find((error) => !!error.code)?.code;
    return {
      projectUri,
      findings: outcome.findings,
      error: `SpotBugs analysis failed: ${combined}`,
      errorCode: firstErrorCode,
    };
  }

  const result: ProjectResult = {
    projectUri,
    findings: outcome.findings,
    ...(outcome.baselineXml ? { baselineXml: outcome.baselineXml } : {}),
  };
  if (outcome.warnings?.some(isIncompleteAnalysisWarning)) {
    result.analysisIncomplete = true;
  }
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

export function projectReportStatus(result: ProjectResult): AnalysisReportRun['analysisStatus'] {
  if (!result.error) return undefined;
  return result.errorCode === NO_CLASS_TARGETS_CODE ? 'skipped' : 'failed';
}

export function projectReportRun(result: ProjectResult): AnalysisReportRun {
  return {
    projectUri: result.projectUri,
    findings: result.findings,
    analysisStatus: projectReportStatus(result),
    ...(result.analysisIncomplete ? { analysisIncomplete: true } : {}),
    spotbugsVersion: result.spotbugsVersion,
    summary: result.reportSummary,
    nativeSarif: result.nativeSarif,
    baselineXml: result.baselineXml,
  };
}
