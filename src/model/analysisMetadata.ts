import type { SourceLookupContext } from './analysisExecutionUnit';
import type { Bug } from './bug';

/** Source metadata for one lookup, including classes that produced no findings. */
export interface AnalyzedSources {
  paths: ReadonlySet<string>;
  unknownPackages: ReadonlySet<string>;
  /** Package levels between the verified output and the selected directory. */
  outputDepth?: number;
  /** Mixed outputs can only use this depth to check for conflicting external sources. */
  looseClassOutputDepth?: number;
  /** When archives also have findings, only these relative paths need external conflict checks. */
  mixedOutput?: { depth: number; looseSourcePaths: ReadonlySet<string> };
}

export interface SourceLookupMetadata {
  analyzedSources?: AnalyzedSources;
  methodChecks?: JarMethodChecks;
}

export type JarMethodChecks = ReadonlyMap<string, readonly MethodCheck[]>;

interface MethodCheck {
  method: string;
  line: number;
}

export interface DiagnosticMetadata {
  analyzedClassNames?: ReadonlySet<string>;
}

/** Keep source paths local to lookup and pass class coverage on to diagnostic updates. */
export function splitAnalysisMetadata(
  lookup: SourceLookupContext,
  analysis: SourceLookupMetadata & DiagnosticMetadata & { bugs: readonly Bug[] },
): { sourceLookup: SourceLookupContext & SourceLookupMetadata; diagnostics: DiagnosticMetadata } {
  const { bugs, analyzedSources, analyzedClassNames } = analysis;
  const sourceLookup: SourceLookupContext & SourceLookupMetadata = { ...lookup, analyzedSources };
  if (bugs.some((bug) => bug.jarMethodLocation === true)) {
    const checks = collectMethodChecks(bugs);
    if (checks.size) sourceLookup.methodChecks = checks;
  }
  return { sourceLookup, diagnostics: { analyzedClassNames } };
}

function jarMethodCheck(bug: Bug): MethodCheck | undefined {
  const { className, methodName: method, startLine: line } = bug;
  if (bug.jarMethodLocation !== true || typeof className !== 'string') return undefined;
  if (className !== bug.methodClassName || className.includes('$')) return undefined;
  // Restrict the check to a top-level type whose name matches the Java source file.
  if (className.replaceAll('.', '/') + '.java' !== bug.realSourcePath) return undefined;
  if (typeof method !== 'string' || !method.trim()) return undefined;
  if (method.startsWith('<') || method.includes('$')) return undefined;
  if (typeof line !== 'number' || !Number.isInteger(line) || line <= 0) return undefined;
  return { method, line };
}

function collectMethodChecks(bugs: readonly Bug[]): JarMethodChecks {
  const checksByPath = new Map<string, MethodCheck[]>();
  const excluded = new Set<string>();
  // One ineligible finding disables checks for the entire path.
  for (const bug of bugs) {
    const path = bug.realSourcePath;
    if (!path || excluded.has(path)) continue;

    const check = jarMethodCheck(bug);
    if (!check) {
      checksByPath.delete(path);
      excluded.add(path);
      continue;
    }

    const checks = checksByPath.get(path);
    if (checks) checks.push(check);
    else checksByPath.set(path, [check]);
  }
  return checksByPath;
}
