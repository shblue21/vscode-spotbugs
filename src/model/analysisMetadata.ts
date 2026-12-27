import type { SourceLookupContext } from './analysisExecutionUnit';

/** Source metadata for one lookup, including classes that produced no findings. */
export interface AnalyzedSources {
  paths: ReadonlySet<string>;
  unknownPackages: ReadonlySet<string>;
  /** Package levels between the verified output and the selected directory. */
  outputDepth?: number;
  /** Mixed outputs can only use this depth to check for conflicting external sources. */
  looseClassOutputDepth?: number;
}

export interface SourceLookupMetadata {
  analyzedSources?: AnalyzedSources;
}

export interface DiagnosticMetadata {
  analyzedClassNames?: ReadonlySet<string>;
}

/** Keep source paths local to lookup and pass class coverage on to diagnostic updates. */
export function splitAnalysisMetadata(
  lookup: SourceLookupContext,
  { analyzedSources, analyzedClassNames }: SourceLookupMetadata & DiagnosticMetadata,
): { sourceLookup: SourceLookupContext & SourceLookupMetadata; diagnostics: DiagnosticMetadata } {
  return {
    sourceLookup: { ...lookup, analyzedSources },
    diagnostics: { analyzedClassNames },
  };
}
