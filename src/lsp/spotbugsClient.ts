import type { CancellationToken } from 'vscode';
import { SpotBugsLSCommands } from '../constants/commands';
import type { AnalysisRequest } from '../model/analysisProtocol';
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
