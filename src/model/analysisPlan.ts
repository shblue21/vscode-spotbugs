import type { Uri } from 'vscode';
import type { AnalysisSettings } from '../core/config';
import type { AnalysisResolutionIssue } from '../lsp/javaLsOutcome';
import type { AnalysisExecutionOptions, AnalysisExecutionUnit } from './analysisExecutionUnit';
import type { AnalysisOutcome } from './analysisOutcome';
import type { DiagnosticUpdateScope } from './diagnosticScope';

export interface AnalysisSelection {
  kind: 'source' | 'artifact' | 'project';
  resource: Uri;
}

export type AnalysisRun = (
  | AnalysisSelection
  | { kind: 'workspace'; workspaceFolder: Uri; projects: readonly Uri[] }
) & { options?: AnalysisExecutionOptions };

export interface PlannedAnalysisUnit extends AnalysisExecutionUnit {
  selectionIndex: number;
  /** When set, skip a run that resolves zero classes and report this message. */
  skipIfNoClassTargetsMessage?: string;
  resource: Uri;
  settings: AnalysisSettings;
  diagnosticScope?: DiagnosticUpdateScope;
}

export interface AnalysisPlan {
  units: readonly PlannedAnalysisUnit[];
  problems: readonly { selectionIndex: number; resource: Uri; outcome: AnalysisOutcome }[];
  resolutionIssues: readonly AnalysisResolutionIssue[];
  cancelled: boolean;
}
