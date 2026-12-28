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

export type JarMethodChecks = ReadonlyMap<string, MethodCheck>;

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
  const checks = new Map<string, MethodCheck>();
  const excluded = new Set<string>();
  // One lookup result applies to every finding on a path. A conflict must stay excluded.
  for (const bug of bugs) {
    const path = bug.realSourcePath;
    if (!path || excluded.has(path)) continue;
    const check = jarMethodCheck(bug);
    const previous = checks.get(path);
    if (
      !check ||
      (previous && (previous.method !== check.method || previous.line !== check.line))
    ) {
      checks.delete(path);
      excluded.add(path);
      continue;
    }
    checks.set(path, check);
  }
  return checks;
}
