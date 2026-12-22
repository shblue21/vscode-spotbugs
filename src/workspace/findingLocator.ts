import { Uri } from 'vscode';
import * as path from 'path';
import { Finding } from '../model/finding';
import { resolveSourceFullPath } from './pathResolver';

function getAbsoluteFindingPath(finding: Finding): string | undefined {
  const { fullPath, realSourcePath, sourceFile } = finding.location;
  const candidate = fullPath || realSourcePath || sourceFile;
  return candidate && path.isAbsolute(candidate) ? candidate : undefined;
}

export function getBestEffortFileUri(finding: Finding): Uri | undefined {
  if (finding.location.sourceResolution === 'unresolved') return undefined;
  const filePath = getAbsoluteFindingPath(finding);
  if (!filePath) {
    return undefined;
  }
  try {
    return Uri.file(filePath);
  } catch {
    return undefined;
  }
}

export async function resolveFindingFilePath(
  finding: Finding,
  preferredProject?: Uri,
): Promise<string | undefined> {
  if (finding.location.sourceResolution === 'unresolved') return undefined;
  const filePath = getAbsoluteFindingPath(finding);
  if (filePath) return filePath;

  const { realSourcePath } = finding.location;
  if (!realSourcePath) return undefined;
  return (await resolveSourceFullPath(realSourcePath, preferredProject)) ?? undefined;
}
