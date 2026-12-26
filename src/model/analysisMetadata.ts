import type { SourceLookupContext } from './analysisExecutionUnit';

export interface DiagnosticMetadata {
  analyzedClassNames?: ReadonlySet<string>;
}

/** Keep class coverage local to diagnostic updates. */
export function splitAnalysisMetadata(
  lookup: SourceLookupContext,
  { analyzedClassNames }: DiagnosticMetadata,
): { sourceLookup: SourceLookupContext; diagnostics: DiagnosticMetadata } {
  return {
    sourceLookup: lookup,
    diagnostics: { analyzedClassNames },
  };
}
