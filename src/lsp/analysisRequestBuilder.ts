import type { AnalysisRequestPayload } from '../model/analysisProtocol';
import type { AnalysisSettings } from '../core/config';
import type { AnalysisExecutionUnit } from '../model/analysisExecutionUnit';

export function buildAnalysisRequestPayload(
  settings: AnalysisSettings,
  unit: AnalysisExecutionUnit,
): AnalysisRequestPayload {
  if (settings.configurationError) throw new Error(settings.configurationError.message);
  const sourceOutputs: Record<string, string> = {};
  for (const input of unit.inputs) {
    for (const [source, output] of Object.entries(input.sourceOutputs ?? {})) {
      if (sourceOutputs[source] && sourceOutputs[source] !== output)
        throw new Error('Conflicting source output mappings in one analysis unit');
      sourceOutputs[source] = output;
    }
  }

  const payload: AnalysisRequestPayload = {
    inputs: unit.inputs.map(({ kind, path, nestedSourceRoots, checkMissingOutputs }) => {
      const input: AnalysisRequestPayload['inputs'][number] = { kind, path };
      if (nestedSourceRoots?.length) input.nestedSourceRoots = nestedSourceRoots.slice();
      if (checkMissingOutputs) input.checkMissingOutputs = true;
      return input;
    }),
    effort: settings.effort,
    targetResolutionRoots: unit.inputs.some((input) => Array.isArray(input.resolutionRoots))
      ? [...new Set(unit.inputs.flatMap((input) => input.resolutionRoots ?? []))]
      : null,
    runtimeClasspaths: unit.environment.runtimeClasspaths?.slice() ?? null,
    extraAuxClasspaths: Array.isArray(settings.extraAuxClasspaths)
      ? settings.extraAuxClasspaths.slice()
      : null,
    sourcepaths: unit.targetSourceRoots?.slice() ?? null,
  };

  if (unit.options?.includeBaselineXml === true) payload.includeBaselineXml = true;
  if (unit.options?.includeAnalyzedClassNames === true) payload.includeAnalyzedClassNames = true;

  if (Array.isArray(unit.sourceLookup.roots)) {
    payload.sourceLookupPaths = unit.sourceLookup.roots.slice();
  }

  const confidence = settings.minimumConfidence;
  if (confidence === 'high' || confidence === 'medium' || confidence === 'low') {
    payload.minimumConfidence = confidence;
  } else if (confidence !== undefined && confidence !== null && confidence !== 'default') {
    throw new Error(
      'Invalid spotbugs.analysis.minimumConfidence: expected default, high, medium, or low.',
    );
  }

  if (Object.keys(sourceOutputs).length > 0) {
    payload.sourceOutputs = sourceOutputs;
  }

  if (typeof settings.priorityThreshold === 'number') {
    payload.priorityThreshold = settings.priorityThreshold;
  }
  if (Array.isArray(settings.includeFilterPaths) && settings.includeFilterPaths.length > 0) {
    payload.includeFilterPaths = settings.includeFilterPaths.slice();
  }
  if (Array.isArray(settings.excludeFilterPaths) && settings.excludeFilterPaths.length > 0) {
    payload.excludeFilterPaths = settings.excludeFilterPaths.slice();
  }
  if (
    Array.isArray(settings.excludeBaselineBugsPaths) &&
    settings.excludeBaselineBugsPaths.length > 0
  ) {
    payload.excludeBaselineBugsPaths = settings.excludeBaselineBugsPaths.slice();
  }
  if (Array.isArray(settings.plugins) && settings.plugins.length > 0) {
    payload.plugins = settings.plugins.map((plugin) => ({
      ...plugin,
      detectors: { ...plugin.detectors },
    }));
  }
  if (settings.detectors) payload.detectors = { ...settings.detectors };
  return payload;
}
