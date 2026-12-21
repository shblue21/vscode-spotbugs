import type { CancellationToken } from 'vscode';
import { SpotBugsLSCommands } from '../constants/commands';
import { formatAnalysisErrors } from '../model/analysisErrors';
import type { AnalysisRequest } from '../model/analysisProtocol';
import type { Finding } from '../model/finding';
import { decodeCommandResponseEnvelope, isRecord } from './commandResponseEnvelope';
import { executeWorkspaceCommand } from './javaLsGateway';

export async function runSpotBugsAnalysis(
  request: AnalysisRequest,
  token?: CancellationToken,
): Promise<string | undefined> {
  const inputs = request.payload.inputs;
  const kind = inputs?.[0]?.kind;
  if (
    !Array.isArray(inputs) ||
    inputs.length === 0 ||
    (kind !== 'source' && kind !== 'artifact' && kind !== 'compilation-unit') ||
    inputs.some((input) => input?.kind !== kind)
  ) {
    throw new Error(
      'Analysis requires non-empty inputs of one kind; mixed inputs cannot be split automatically.',
    );
  }
  if (
    kind === 'compilation-unit' &&
    (inputs.length !== 1 ||
      !inputs[0].path.toLowerCase().endsWith('.java') ||
      inputs[0].nestedSourceRoots?.length)
  ) {
    throw new Error('A compilation unit requires one Java file without nested source roots.');
  }
  return executeWorkspaceCommand<string>(
    kind === 'artifact' ? SpotBugsLSCommands.ANALYZE_ARTIFACTS : SpotBugsLSCommands.ANALYZE_SOURCES,
    request.targetPath,
    JSON.stringify(request.payload),
    ...(token ? [token] : []),
  );
}

export function readSpotBugsXmlReport(
  reportPath: string,
  token?: CancellationToken,
): Promise<string | undefined> {
  return executeWorkspaceCommand<string>(
    SpotBugsLSCommands.IMPORT_XML_REPORT,
    reportPath,
    ...(token ? [token] : []),
  );
}

export type AnnotationSuppressionPlan =
  | { requiresJustification: true }
  | {
      requiresJustification: false;
      edit: { offset: number; length: number; newText: string };
      matchType: 'DEFAULT' | 'EXACT';
      additionalPatternTypes: string[];
      existingJustification?: string;
    };

// null means no applicable edit. Cancellation has no user-facing result.
export async function prepareSuppression(
  path: string,
  source: string,
  finding: Finding,
  justification?: string,
  token?: CancellationToken,
): Promise<AnnotationSuppressionPlan | null | undefined> {
  const { type, className, methodClassName, methodName, methodSignature } = finding;
  const raw = await executeWorkspaceCommand<string>(
    SpotBugsLSCommands.PREPARE_SUPPRESSION,
    path,
    source,
    JSON.stringify({ type, className, methodClassName, methodName, methodSignature }),
    ...(justification === undefined ? [] : [justification]),
    ...(token ? [token] : []),
  );
  if (token?.isCancellationRequested) return undefined;
  const response = decodeCommandResponseEnvelope(typeof raw === 'string' ? JSON.parse(raw) : raw);
  if (response?.errors?.length) {
    if (response.errors[0].code === 'ANALYSIS_CANCELLED') return undefined;
    throw new Error(formatAnalysisErrors(response.errors));
  }
  return decodeSuppressionPlan(response?.results, source.length, justification === undefined);
}

function decodeSuppressionPlan(
  results: unknown[] | undefined,
  sourceLength: number,
  initialRequest: boolean,
): AnnotationSuppressionPlan | null {
  if (results?.length === 0) return null;
  const invalid = 'Invalid SpotBugs suppression plan.';
  if (results?.length !== 1 || !isRecord(results[0])) throw new Error(invalid);
  const { requiresJustification, edits, matchType, existingJustification, additionalPatternTypes } =
    results[0];
  if (!Array.isArray(edits)) throw new Error(invalid);
  if (requiresJustification === true && edits.length === 0 && initialRequest) {
    return { requiresJustification };
  }
  if (
    requiresJustification !== false ||
    edits.length !== 1 ||
    !isRecord(edits[0]) ||
    (matchType !== 'DEFAULT' && matchType !== 'EXACT') ||
    (existingJustification !== undefined && typeof existingJustification !== 'string') ||
    (initialRequest && !existingJustification?.trim()) ||
    !Array.isArray(additionalPatternTypes) ||
    !additionalPatternTypes.every((item) => typeof item === 'string')
  ) {
    throw new Error(invalid);
  }
  const { offset, length, newText } = edits[0];
  if (
    !isNonNegativeInteger(offset) ||
    !isNonNegativeInteger(length) ||
    offset + length > sourceLength ||
    typeof newText !== 'string' ||
    !newText
  ) {
    throw new Error(invalid);
  }
  return {
    requiresJustification,
    edit: { offset, length, newText },
    matchType,
    additionalPatternTypes,
    existingJustification,
  };
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
