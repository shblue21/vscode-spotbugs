import { l10n, type CancellationToken } from 'vscode';
import { Logger } from '../core/logger';
import type { AnalysisSettings } from '../core/config';
import type { AnalysisExecutionUnit } from '../model/analysisExecutionUnit';
import { splitAnalysisMetadata } from '../model/analysisMetadata';
import type { AnalysisOutcome } from '../model/analysisOutcome';
import { formatAnalysisErrors } from '../model/analysisErrors';
import type { AnalysisStats } from '../model/analysisProtocol';
import * as pathResolver from '../workspace/pathResolver';
import * as spotbugsClient from '../lsp/spotbugsClient';
import type { ParsedAnalysis, ParseResult } from '../lsp/spotbugsParser';
import * as spotbugsParser from '../lsp/spotbugsParser';
import { buildAnalysisRequestPayload } from '../lsp/analysisRequestBuilder';
import * as spotbugsMapper from '../lsp/spotbugsMapper';

const ERROR_ANALYSIS_NO_RESPONSE = 'ANALYSIS_NO_RESPONSE';
const LOGGED_STATS_FIELDS = [
  ['durationMs', 'number'],
  ['target', 'string'],
  ['spotbugsVersion', 'string'],
  ['targetResolutionRootCount', 'number'],
  ['runtimeClasspathCount', 'number'],
  ['extraAuxClasspathCount', 'number'],
  ['auxClasspathCount', 'number'],
  ['targetCount', 'number'],
  ['pluginCount', 'number'],
] as const satisfies readonly (readonly [keyof AnalysisStats, 'number' | 'string'])[];

type LoggerLike = Pick<typeof Logger, 'log' | 'error'>;

export interface AnalysisExecutorDeps {
  runSpotBugsAnalysis: typeof spotbugsClient.runSpotBugsAnalysis;
  parseAnalysisResponse: typeof spotbugsParser.parseAnalysisResponse;
  mapBugsToFindings: typeof spotbugsMapper.mapBugsToFindings;
  addFullPaths: typeof pathResolver.addFullPaths;
  logger: LoggerLike;
}

function createDefaultDeps(): AnalysisExecutorDeps {
  return {
    runSpotBugsAnalysis: spotbugsClient.runSpotBugsAnalysis,
    parseAnalysisResponse: spotbugsParser.parseAnalysisResponse,
    mapBugsToFindings: spotbugsMapper.mapBugsToFindings,
    addFullPaths: pathResolver.addFullPaths,
    logger: Logger,
  };
}

export function createAnalysisExecutor(overrides: Partial<AnalysisExecutorDeps> = {}) {
  const deps: AnalysisExecutorDeps = { ...createDefaultDeps(), ...overrides };

  async function run(
    settings: AnalysisSettings,
    context: AnalysisExecutionUnit,
    token?: CancellationToken,
  ): Promise<AnalysisOutcome> {
    if (context.inputs.length === 0) throw new Error('Analysis unit requires inputs');
    const analysisContext: AnalysisExecutionUnit = {
      ...context,
      inputs: context.inputs.map((input) => ({
        ...input,
        resolutionRoots: input.resolutionRoots ? [...input.resolutionRoots] : input.resolutionRoots,
        sourceOutputs: input.sourceOutputs ? { ...input.sourceOutputs } : input.sourceOutputs,
      })),
      sourceLookup: {
        ...context.sourceLookup,
        roots: Array.isArray(context.sourceLookup.roots)
          ? context.sourceLookup.roots.slice()
          : context.sourceLookup.roots,
      },
    };
    const preflightFailure = settingsConfigurationFailure(settings, analysisContext.inputs[0].path);
    if (preflightFailure) {
      return preflightFailure;
    }

    const payload = buildAnalysisRequestPayload(settings, analysisContext);
    const raw = await deps.runSpotBugsAnalysis(
      { targetPath: analysisContext.inputs[0].path, payload },
      token,
    );
    return analysisOutcomeFromRawResponse(raw, analysisContext, token);
  }

  function settingsConfigurationFailure(
    settings: AnalysisSettings,
    targetPath: string,
  ): AnalysisOutcome | undefined {
    const error = settings.configurationError;
    if (!error) {
      return undefined;
    }
    const combined = formatAnalysisErrors([error]);
    deps.logger.error(`SpotBugs settings configuration error: ${combined}`);
    return {
      findings: [],
      errors: [error],
      targetPath,
      failure: {
        kind: 'analysis-error',
        level: 'error',
        code: error.code,
        message: `SpotBugs analysis failed: ${combined}`,
      },
    };
  }

  async function analysisOutcomeFromRawResponse(
    raw: string | undefined,
    context: AnalysisExecutionUnit,
    token?: CancellationToken,
  ): Promise<AnalysisOutcome> {
    const targetPath = context.inputs[0].path;
    if (!raw) {
      return createAnalysisFailureOutcome(
        targetPath,
        ERROR_ANALYSIS_NO_RESPONSE,
        'No response from SpotBugs backend.',
      );
    }

    const parsed = deps.parseAnalysisResponse(raw);
    if (!parsed.ok) {
      return analysisOutcomeFromParseError(parsed, targetPath);
    }

    return analysisOutcomeFromParsedResponse(parsed.value, context, token);
  }

  function analysisOutcomeFromParseError(
    parsed: Extract<ParseResult, { ok: false }>,
    targetPath: string,
  ): AnalysisOutcome {
    deps.logger.error(
      'Failed to parse analysis result',
      parsed.error.cause ?? parsed.error.message,
    );
    return {
      findings: [],
      targetPath,
      failure: {
        kind: 'invalid-json',
        level: 'error',
        message: 'SpotBugs analysis failed: Invalid response payload.',
      },
    };
  }

  async function analysisOutcomeFromParsedResponse(
    parsed: ParsedAnalysis,
    context: AnalysisExecutionUnit,
    token?: CancellationToken,
  ): Promise<AnalysisOutcome> {
    const targetPath = context.inputs[0].path;
    const { bugs, errors, warnings, ignoredMalformedWarnings, stats, reportSummary, nativeSarif } =
      parsed;
    const hasErrors = Array.isArray(errors) && errors.length > 0;
    const hasTerminalErrors = hasErrors && bugs.length === 0;
    const reportableWarnings =
      !hasTerminalErrors && Array.isArray(warnings) && warnings.length > 0 ? warnings : undefined;

    if (ignoredMalformedWarnings && !hasTerminalErrors) {
      deps.logger.log(
        'SpotBugs analysis warning: Ignored malformed warnings field in analysis response.',
      );
    }
    if (reportableWarnings) {
      deps.logger.log(`SpotBugs analysis warning: ${formatAnalysisErrors(reportableWarnings)}`);
    }
    if (parsed.missingClasses?.length) {
      logMissingClasses(parsed.missingClasses, context);
    }
    if (hasErrors) {
      const combined = formatAnalysisErrors(errors);
      deps.logger.error(`SpotBugs analysis error: ${combined}`);
      if (hasTerminalErrors) {
        const firstErrorCode = errors.find((error) => !!error.code)?.code;
        const message =
          firstErrorCode === 'ANALYSIS_NO_SUCH_METHOD' && (stats?.pluginCount ?? 0) > 0
            ? l10n.t(
                'A required method is unavailable. Try updating or disabling the configured SpotBugs plugins. {0}',
                combined,
              )
            : `SpotBugs analysis failed: ${combined}`;
        return {
          findings: [],
          errors,
          stats,
          targetPath,
          failure: {
            kind: 'analysis-error',
            level: 'error',
            code: firstErrorCode,
            message,
          },
        };
      }
    }

    const findings = deps.mapBugsToFindings(bugs);
    const { sourceLookup, diagnostics } = splitAnalysisMetadata(context.sourceLookup, parsed);
    const resolved = await deps.addFullPaths(findings, sourceLookup, token);
    logSuccessfulAnalysis(resolved.findings.length, stats);
    const outcome: AnalysisOutcome = {
      ...resolved,
      stats,
      reportSummary,
      ...diagnostics,
      nativeSarif,
      baselineXml: parsed.baselineXml,
      targetPath,
    };
    if (Array.isArray(errors) && errors.length > 0) {
      outcome.errors = errors;
    }
    if (reportableWarnings) {
      outcome.warnings = reportableWarnings;
    }
    return outcome;
  }

  function logMissingClasses(names: readonly string[], context: AnalysisExecutionUnit): void {
    const targets = context.inputs.map((input) => input.path).join(', ');
    deps.logger.log(
      `[Warning] Missing classes required for SpotBugs analysis (${targets}):\n` +
        names.map((name) => `  - ${name}`).join('\n'),
    );
  }

  function logSuccessfulAnalysis(findingCount: number, stats: AnalysisStats | undefined): void {
    const logParts = [`findings=${findingCount}`];
    for (const [field, expectedType] of LOGGED_STATS_FIELDS) {
      const value = stats?.[field];
      if (typeof value === expectedType) {
        logParts.push(`${field}=${value}`);
      }
    }
    deps.logger.log(`Analysis completed (${logParts.join(', ')}).`);
  }

  return {
    run,
  };
}

export function runAnalysisTarget(
  settings: AnalysisSettings,
  context: AnalysisExecutionUnit,
  token?: CancellationToken,
): Promise<AnalysisOutcome> {
  return createAnalysisExecutor().run(settings, context, token);
}

export function createAnalysisFailureOutcome(
  targetPath: string,
  code: string,
  message: string,
): AnalysisOutcome {
  return {
    findings: [],
    targetPath,
    failure: {
      kind: 'analysis-error',
      level: 'error',
      code,
      message: `SpotBugs analysis failed: ${message}`,
    },
  };
}
