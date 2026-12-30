import * as fs from 'fs';
import * as path from 'path';
import type { CancellationToken } from 'vscode';
import { containsMatchingFile } from './fileTraversal';
import { samePath } from './pathIdentity';

const MAVEN_OUTPUT = path.join('target', 'classes');
const MAIN_OUTPUT_DIRS = [
  path.join('build', 'classes', 'java', 'main'),
  path.join('build', 'classes', 'kotlin', 'main'),
  MAVEN_OUTPUT,
];

const DEFAULT_OUTPUT_DIRS = [
  ...MAIN_OUTPUT_DIRS,
  path.join('bin', 'main'),
  path.join('out', 'production'),
  path.join('build', 'classes', 'java', 'test'),
  path.join('build', 'classes', 'kotlin', 'test'),
  path.join('target', 'test-classes'),
  path.join('bin', 'test'),
  path.join('build', 'classes'),
  'bin',
  'out',
  'classes',
];

export type OutputTargetPredicate = (
  targetPath: string,
  token?: CancellationToken,
) => Promise<boolean>;

interface OutputFolderCandidate {
  targetPath: string;
  index: number;
}

export interface OutputFolderSelectionOptions {
  token?: CancellationToken;
  rankCandidate?: (candidate: OutputFolderCandidate) => number;
}

export function isBytecodeTarget(targetPath: string): boolean {
  const ext = path.extname(targetPath).toLowerCase();
  return ext === '.class' || ext === '.jar' || ext === '.zip';
}

function isLooseClassTarget(targetPath: string): boolean {
  return path.extname(targetPath).toLowerCase() === '.class';
}

export async function hasClassTargets(
  targetPath: string,
  token?: CancellationToken,
): Promise<boolean> {
  return containsMatchingFile(targetPath, isBytecodeTarget, token);
}

export async function hasLooseClassTargets(
  targetPath: string,
  token?: CancellationToken,
): Promise<boolean> {
  return containsMatchingFile(targetPath, isLooseClassTarget, token);
}

// Only discover modules whose first usable output matches the build tool.
export async function hasMatchingMainOutput(
  realProjectRoot: string,
  buildTool: 'maven' | 'gradle',
  token?: CancellationToken,
): Promise<boolean> {
  for (const relativeOutput of MAIN_OUTPUT_DIRS) {
    if (token?.isCancellationRequested) return false;
    const output = path.join(realProjectRoot, relativeOutput);
    const realOutput = await fs.promises.realpath(output).catch(() => undefined);
    if (!realOutput) continue;
    // A linked output earlier in the resolver's search order could win over a valid one.
    if (!samePath(realOutput, output)) return false;
    const outputTool = relativeOutput === MAVEN_OUTPUT ? 'maven' : 'gradle';
    if (outputTool === buildTool && (await hasLooseClassTargets(output, token))) return true;
    // The resolver would select this output before any later matching classes.
    if (await hasClassTargets(output, token)) return false;
  }
  return false;
}

export async function findOutputFolderFromProject(
  projectRoot: string,
  hasTargets: OutputTargetPredicate = hasClassTargets,
  options: OutputFolderSelectionOptions = {},
): Promise<string | undefined> {
  const { token } = options;
  const candidates = orderOutputFolderCandidates(
    DEFAULT_OUTPUT_DIRS.map((relativePath, index) => ({
      targetPath: path.join(projectRoot, relativePath),
      index,
    })),
    options,
  );
  for (const candidate of candidates) {
    if (token?.isCancellationRequested) return undefined;
    if (!(await isDirectory(candidate.targetPath))) {
      continue;
    }

    if (token?.isCancellationRequested) return undefined;
    const found = await hasTargets(candidate.targetPath, token);
    if (found && !token?.isCancellationRequested) {
      return candidate.targetPath;
    }
  }
  return undefined;
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

export function orderOutputFolderCandidates<T extends OutputFolderCandidate>(
  candidates: readonly T[],
  options: OutputFolderSelectionOptions = {},
): T[] {
  return [...candidates].sort((a, b) => {
    const aRank = options.rankCandidate?.(a) ?? 0;
    const bRank = options.rankCandidate?.(b) ?? 0;
    return aRank - bRank || a.index - b.index;
  });
}
