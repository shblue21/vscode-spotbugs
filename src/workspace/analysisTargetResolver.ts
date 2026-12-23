import { Uri, workspace, type CancellationToken } from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';
import type {
  AnalysisExecutionUnit,
  AnalysisInputKind,
  ProjectLookupPolicy,
  ProjectSourceLookup,
  SourceFolderLookup,
} from '../model/analysisExecutionUnit';
import type { DiagnosticUpdateScope } from '../model/diagnosticScope';
import { requestJavaProjectSettings } from '../lsp/javaLsGateway';
import type { AnalysisResolutionIssue } from '../lsp/javaLsOutcome';
import { getClasspathsOutcome, type ClasspathScope } from './classpathService';
import { NO_CLASS_TARGETS_CODE, NO_CLASS_TARGETS_MESSAGE } from './analysisTargetCodes';
import {
  findOutputFolderFromProject,
  hasClassTargets,
  hasLooseClassTargets,
  isBytecodeTarget,
  orderOutputFolderCandidates,
  type OutputFolderSelectionOptions,
} from './outputResolver';
import { containsMatchingFile } from './fileTraversal';
import {
  findContainingRoot,
  isPathInsideOrEqual,
  pathComparisonKey,
  pathsOverlap,
  relativePath,
  samePath,
  uniquePaths,
} from './pathIdentity';
import { getJavaProjectRoots } from './projectDiscovery';
import { getWorkspaceFolderUris } from './workspaceRoots';
import type { MappedSourceRoot, ProjectSourceInfo, SourceSelection } from './classpathTypes';

interface AnalysisTarget {
  unit: AnalysisExecutionUnit;
  diagnosticScope?: DiagnosticUpdateScope;
  isJavaSourceDirectory?: boolean;
}

interface TargetResolutionOk {
  status: 'ok';
  target: AnalysisTarget;
}

interface TargetResolutionFailure {
  status: 'no-class-targets';
  errorCode: string;
  message: string;
  reason?: 'test-only' | 'no-usable-output';
  declaredOutputPaths?: readonly string[];
}

type TargetResolution = TargetResolutionOk | TargetResolutionFailure;

export interface TargetResolutionResult {
  resolution: TargetResolution;
  issues: AnalysisResolutionIssue[];
}

interface TargetResolverDeps {
  getClasspathsOutcome: typeof getClasspathsOutcome;
  findOutputFolderFromProject: typeof findOutputFolderFromProject;
  hasClassTargets: typeof hasClassTargets;
  hasLooseClassTargets: typeof hasLooseClassTargets;
  isBytecodeTarget: typeof isBytecodeTarget;
  containsJavaSources: typeof containsJavaSources;
  getJavaProjectRoots: typeof getJavaProjectRoots;
  requestJavaProjectSettings: typeof requestJavaProjectSettings;
  isDirectory: (targetPath: string) => Promise<boolean>;
  getWorkspaceFolder: typeof workspace.getWorkspaceFolder;
  dirname: typeof path.dirname;
  logger: typeof Logger;
}

const defaultDeps: TargetResolverDeps = {
  getClasspathsOutcome,
  findOutputFolderFromProject,
  hasClassTargets,
  hasLooseClassTargets,
  isBytecodeTarget,
  containsJavaSources,
  getJavaProjectRoots,
  requestJavaProjectSettings,
  isDirectory: async (targetPath: string) => {
    try {
      return (await fs.promises.stat(targetPath)).isDirectory();
    } catch {
      return false;
    }
  },
  getWorkspaceFolder: workspace.getWorkspaceFolder,
  dirname: path.dirname,
  logger: Logger,
};

export function createTargetResolver(overrides: Partial<TargetResolverDeps> = {}) {
  const deps: TargetResolverDeps = { ...defaultDeps, ...overrides };

  type ClasspathInfo = {
    projectRootPath?: string;
    hasVerifiedProjectLink?: boolean;
    sourceSelection: SourceSelection;
    projectSourceInfo?: ProjectSourceInfo;
    targetResolutionRoots?: string[];
    runtimeClasspaths?: string[];
    sourcepaths?: string[];
    sourceOutputs?: Record<string, string>;
    sharedSources?: MappedSourceRoot[];
    issues: AnalysisResolutionIssue[];
  };

  type OutputResolution = {
    outputPath?: string;
    usedFallback: boolean;
    targetResolutionRoots: string[];
  };

  type ResolveOutputPathOptions = OutputFolderSelectionOptions & {
    allowFallbackFromUnusableOutput?: boolean;
    findFallbackOutput?: () => Promise<string | undefined>;
  };

  function noClassTargets(logMessage?: string): TargetResolutionFailure {
    if (logMessage) {
      deps.logger.log(logMessage);
    }
    return {
      status: 'no-class-targets',
      errorCode: NO_CLASS_TARGETS_CODE,
      message: NO_CLASS_TARGETS_MESSAGE,
    };
  }

  function createAnalysisTarget(args: {
    kind: AnalysisInputKind;
    targetPath: string;
    sourceLookupResource: Uri;
    projectLookup?: ProjectLookupPolicy;
    targetResolutionRoots?: string[];
    runtimeClasspaths?: string[];
    sourcepaths?: string[];
    sourceOutputs?: Record<string, string>;
    diagnosticScope?: DiagnosticUpdateScope;
  }): AnalysisTarget {
    let projectLookup = args.projectLookup;

    // Keep runner-resolved paths and prevent fallback to unrelated projects.
    if (projectLookup === undefined && args.kind !== 'artifact' && args.sourcepaths?.length) {
      projectLookup = { fallback: 'unavailable' };
    }

    return {
      unit: {
        inputs: [
          {
            kind: args.kind,
            path: args.targetPath,
            resolutionRoots: args.targetResolutionRoots,
            sourceOutputs: args.sourceOutputs,
          },
        ],
        environment: { runtimeClasspaths: args.runtimeClasspaths },
        targetSourceRoots: args.sourcepaths,
        sourceLookup: {
          preferredResource: args.sourceLookupResource,
          project: projectLookup,
          roots: args.sourcepaths?.slice(),
        },
      },
      diagnosticScope: args.diagnosticScope,
    };
  }

  async function readClasspaths(
    project: Uri,
    options: {
      projectAnalysis?: boolean;
      logSuccess?: boolean;
      logEmpty?: boolean;
      logFailure?: boolean;
      expectedProjectRoot?: Uri;
      scope?: ClasspathScope;
      analysisResource?: Uri;
      token?: CancellationToken;
    },
  ): Promise<ClasspathInfo> {
    try {
      const outcome = await deps.getClasspathsOutcome(project, {
        projectAnalysis: options.projectAnalysis,
        logFailures: options.logFailure,
        expectedProjectRoot: options.expectedProjectRoot,
        scope: options.scope,
        analysisResource: options.analysisResource,
        token: options.token,
      });
      if (outcome.status === 'unavailable') {
        if (options.logEmpty) {
          deps.logger.log(
            'No runtime classpaths returned from Java Language Server; target resolution will use output folder fallbacks, and aux analysis will use only spotbugs.analysis.extraAuxClasspaths.',
          );
        }
        return { sourceSelection: 'unknown', issues: outcome.issues };
      }

      const cp = outcome.classpath;
      if (cp.runtimeClasspaths.length > 0) {
        if (options.logSuccess) {
          deps.logger.log(
            `Set ${cp.runtimeClasspaths.length} runtime classpaths and ${cp.targetResolutionRoots.length} target-resolution roots for analysis`,
          );
        }
      } else if (options.logEmpty) {
        deps.logger.log(
          'No runtime classpaths returned from Java Language Server; target resolution will use output folder fallbacks, and aux analysis will use only spotbugs.analysis.extraAuxClasspaths.',
        );
      }
      return {
        projectRootPath: Uri.parse(cp.projectRoot).fsPath,
        hasVerifiedProjectLink: cp.hasVerifiedProjectLink,
        sourceSelection: cp.sourceSelection,
        projectSourceInfo: cp.projectSourceInfo,
        targetResolutionRoots:
          cp.targetResolutionRoots.length > 0 ? cp.targetResolutionRoots.slice() : undefined,
        runtimeClasspaths:
          cp.runtimeClasspaths.length > 0 ? cp.runtimeClasspaths.slice() : undefined,
        sourcepaths: cp.sourcepaths.slice(),
        sharedSources: cp.sharedSources,
        sourceOutputs: cp.sourceOutputs ? { ...cp.sourceOutputs } : undefined,
        issues: outcome.issues,
      };
    } catch (error) {
      if (options.token?.isCancellationRequested) {
        throw error;
      }
      if (options.logFailure) {
        const message = error instanceof Error ? error.message : String(error);
        deps.logger.log(
          `Warning: Could not get project runtime classpaths (${message}); target resolution will use output folder fallbacks, and aux analysis will use only spotbugs.analysis.extraAuxClasspaths.`,
        );
      }
      return { sourceSelection: 'unknown', issues: [] };
    }
  }

  async function resolveOutputPath(
    targetResolutionRoots: string[] | undefined,
    projectRoot: string,
    hasTargets: (targetPath: string) => Promise<boolean> = deps.hasClassTargets,
    options: ResolveOutputPathOptions = {},
  ): Promise<OutputResolution> {
    const declaredRoots = uniquePaths(targetResolutionRoots ?? []);
    const usableTargetResolutionRoots = await filterTargetResolutionRootsWithTargets(
      declaredRoots,
      hasTargets,
    );
    const preferredOutput = declaredRoots[0];
    if (
      preferredOutput &&
      (!options.allowFallbackFromUnusableOutput || (await hasTargets(preferredOutput)))
    ) {
      return {
        outputPath: preferredOutput,
        usedFallback: false,
        targetResolutionRoots: usableTargetResolutionRoots,
      };
    }

    const declaredOutput = orderOutputFolderCandidates(
      usableTargetResolutionRoots.map((targetPath, index) => ({
        targetPath,
        index,
      })),
      options,
    )[0]?.targetPath;
    if (declaredOutput) {
      return {
        outputPath: declaredOutput,
        usedFallback: true,
        targetResolutionRoots: usableTargetResolutionRoots,
      };
    }

    const fallbackOutput = options.findFallbackOutput
      ? await options.findFallbackOutput()
      : await deps.findOutputFolderFromProject(projectRoot, hasTargets, options);
    if (fallbackOutput) {
      return {
        outputPath: fallbackOutput,
        usedFallback: true,
        targetResolutionRoots: [],
      };
    }

    return {
      outputPath: undefined,
      usedFallback: false,
      targetResolutionRoots: usableTargetResolutionRoots,
    };
  }

  async function filterTargetResolutionRootsWithTargets(
    targetResolutionRoots: readonly string[],
    hasTargets: (targetPath: string) => Promise<boolean>,
  ): Promise<string[]> {
    const result: string[] = [];
    for (const targetRoot of targetResolutionRoots) {
      if (await hasTargets(targetRoot)) {
        result.push(targetRoot);
      }
    }
    return result;
  }

  function createOutputTargetPredicate(
    targetPath: string,
    sourcepaths: readonly string[] | undefined,
    requiresMappedLooseOutput: boolean,
    isJavaSourceTarget: boolean,
    directTargetHasClassTargets: boolean,
  ): (targetPath: string) => Promise<boolean> {
    if (!requiresMappedLooseOutput) {
      if (directTargetHasClassTargets) {
        return deps.hasClassTargets;
      }
      return (outputRoot: string) =>
        hasMappedJavaSourceTreeClassTarget(
          targetPath,
          outputRoot,
          sourcepaths,
          deps.hasClassTargets,
        );
    }
    if (isJavaSourceTarget) {
      return (outputRoot: string) =>
        hasJavaSourceClassTarget(targetPath, outputRoot, sourcepaths, deps.hasClassTargets);
    }
    return (outputRoot: string) =>
      hasJavaSourceDirectoryClassTarget(
        targetPath,
        outputRoot,
        sourcepaths,
        deps.hasLooseClassTargets,
      );
  }

  function getMappedOutput(sourcePath: string, classpath: ClasspathInfo): string | undefined {
    const owner = findContainingSourcepathCandidates(sourcePath, classpath.sourcepaths)[0];
    if (!owner) return undefined;

    const output = classpath.sourceOutputs?.[owner.root];
    if (!output || !classpath.targetResolutionRoots?.some((root) => samePath(root, output))) {
      return undefined;
    }
    return output;
  }

  async function findMappedOutputWithClasses(
    sourcePath: string,
    classpath: ClasspathInfo,
  ): Promise<string | undefined> {
    const output = getMappedOutput(sourcePath, classpath);
    if (!output || !(await deps.isDirectory(output))) return undefined;
    return (await deps.hasLooseClassTargets(output)) ? output : undefined;
  }

  async function bytecodeSourceFallback(
    owner: string,
    info: ClasspathInfo,
    token?: CancellationToken,
  ): Promise<ProjectSourceLookup> {
    const projectUri = Uri.file(owner);
    const managedLookup: ProjectSourceLookup = { uri: projectUri, scope: 'all' };
    const reportedRoot = info.projectRootPath;
    if (reportedRoot && samePath(owner, reportedRoot)) return managedLookup;

    // Unmanaged folders have a different internal JDT URI. Verify the link at the root.
    try {
      const settings = await deps.requestJavaProjectSettings(projectUri.toString(), token, true);
      if (settings?.linkedProjectUri) {
        const linkedRoot = Uri.parse(settings.linkedProjectUri).fsPath;
        if (reportedRoot && !samePath(reportedRoot, linkedRoot)) return 'unavailable';
        return { uri: projectUri, scope: 'runtime' };
      }
    } catch (error) {
      if (token?.isCancellationRequested) throw error;
    }

    // Missing classpath data still allows a managed lookup. A known mismatch requires a link.
    const hasRootMismatch =
      reportedRoot !== undefined ||
      info.issues.some((issue) => issue.code === 'JAVA_PROJECT_METADATA_MISMATCH');
    return hasRootMismatch ? 'unavailable' : managedLookup;
  }

  async function resolveFileAnalysisTargetDetailed(
    uri: Uri,
    token?: CancellationToken,
    kind?: 'artifact',
  ): Promise<TargetResolutionResult> {
    const targetPath = uri.fsPath;
    const isDirectoryTarget = await deps.isDirectory(targetPath);
    const isArchive = !isDirectoryTarget && isArchivePath(targetPath);
    const isClassFile = !isDirectoryTarget && path.extname(targetPath).toLowerCase() === '.class';
    let metadataUri: Uri | undefined = uri;
    let owningProjectRoot: string | undefined;
    let projectLookup: ProjectLookupPolicy | undefined;
    let sourceFolder: SourceFolderLookup | undefined;
    let projectRoots: string[] | undefined;

    if (isDirectoryTarget || isArchive) {
      projectRoots = await deps.getJavaProjectRoots(token);
      const uniqueProjectRoots = uniquePaths(projectRoots ?? []);
      owningProjectRoot = findContainingRoot(targetPath, uniqueProjectRoots);
      const containsAnotherProject =
        isDirectoryTarget &&
        uniqueProjectRoots.some(
          (projectRoot) =>
            (!owningProjectRoot ||
              pathComparisonKey(projectRoot) !== pathComparisonKey(owningProjectRoot)) &&
            isPathInsideOrEqual(targetPath, projectRoot),
        );
      if (containsAnotherProject) {
        return {
          resolution: {
            status: 'no-class-targets',
            errorCode: 'PROJECT_AGGREGATE_FOLDER_UNSUPPORTED',
            message:
              'SpotBugs cannot safely analyze a folder spanning Java project roots in one run. Select one project or run workspace analysis.',
          },
          issues: [],
        };
      }
      metadataUri = owningProjectRoot ? Uri.file(owningProjectRoot) : undefined;
      if (kind === 'artifact' && isArchive) {
        if (projectRoots === undefined) {
          projectLookup = 'unavailable';
        } else if (metadataUri) {
          projectLookup = { uri: metadataUri, scope: 'all' };
        }
      }
    }

    const classpathInfo = metadataUri
      ? await readClasspaths(metadataUri, {
          logSuccess: true,
          logEmpty: true,
          logFailure: true,
          analysisResource: uri,
          token,
          ...(owningProjectRoot
            ? {
                expectedProjectRoot: metadataUri,
              }
            : {}),
        })
      : {
          sourceSelection: 'unknown' as const,
          issues: [
            {
              code: 'JAVA_LS_EMPTY_RUNTIME_CLASSPATH' as const,
              level: 'warn' as const,
              source: 'java-ls' as const,
              phase: 'get-classpaths' as const,
              message: 'No owning Java project metadata was available for the selected target.',
            },
          ],
        };
    const {
      projectRootPath: returnedProjectRootPath,
      targetResolutionRoots,
      runtimeClasspaths,
      sourcepaths,
      sourceOutputs,
      issues,
    } = classpathInfo;
    const projectRootPath = returnedProjectRootPath ?? owningProjectRoot;
    const resolutionIssues = [...issues];
    const declaredOutputPath = targetResolutionRoots?.[0];

    let resolvedOutputPath: string | undefined;
    let targetRootCandidates = targetResolutionRoots ?? [];
    let inputKind: AnalysisInputKind = kind ?? 'source';
    const isBytecode = kind === 'artifact' || deps.isBytecodeTarget(targetPath);
    const isJavaSourceDirectoryTarget =
      !isBytecode &&
      isDirectoryTarget &&
      (await isJavaSourceDirectoryPath(targetPath, sourcepaths, deps.containsJavaSources));
    // Java can match secondary classes that filename-based preflight would miss.
    const useDeclaredOutputs =
      isJavaSourceDirectoryTarget &&
      !!getMappedOutput(targetPath, classpathInfo) &&
      !targetRootCandidates.some((root) => pathsOverlap(root, targetPath));

    let isBytecodeDirectory = isDirectoryTarget && isBytecode;
    if (isBytecode) {
      if (!(await deps.hasClassTargets(targetPath))) {
        const message =
          kind === 'artifact'
            ? undefined
            : `Skipping SpotBugs analysis for ${targetPath}: target does not exist.`;
        return { resolution: noClassTargets(message), issues: resolutionIssues };
      }
    } else if (!useDeclaredOutputs) {
      const isJavaSourceTarget = isJavaSourceFile(targetPath);
      const requiresMappedLooseOutput = isJavaSourceTarget || isJavaSourceDirectoryTarget;
      const directTargetHasClassTargets =
        !requiresMappedLooseOutput && (await deps.hasClassTargets(targetPath));
      isBytecodeDirectory = isDirectoryTarget && directTargetHasClassTargets;
      const outputHasTargets = createOutputTargetPredicate(
        targetPath,
        sourcepaths,
        requiresMappedLooseOutput,
        isJavaSourceTarget,
        directTargetHasClassTargets,
      );
      const outputSelectionOptions = requiresMappedLooseOutput
        ? createJavaSourceOutputSelectionOptions(targetPath, sourcepaths)
        : undefined;
      const workspaceFolder = deps.getWorkspaceFolder(uri);
      const workspacePath = workspaceFolder?.uri.fsPath ?? deps.dirname(targetPath);
      const targetRootsBoundary =
        projectRootPath && isPathInsideOrEqual(projectRootPath, targetPath)
          ? projectRootPath
          : inferAnalysisFallbackRoot(
              targetPath,
              sourcepaths,
              declaredOutputPath,
              workspacePath,
              requiresMappedLooseOutput,
            );
      const outputResolution = await resolveOutputPath(
        targetResolutionRoots,
        targetRootsBoundary,
        outputHasTargets,
        {
          ...outputSelectionOptions,
          allowFallbackFromUnusableOutput:
            requiresMappedLooseOutput || !directTargetHasClassTargets,
        },
      );
      resolvedOutputPath = outputResolution.outputPath;
      targetRootCandidates = outputResolution.targetResolutionRoots;
      const outputResolutionHasTargets =
        !!outputResolution.outputPath && (await outputHasTargets(outputResolution.outputPath));
      if (!directTargetHasClassTargets && !outputResolutionHasTargets) {
        // Without a filename match, let JDT verify the generated classes.
        const mappedOutput =
          isJavaSourceTarget && !isDirectoryTarget
            ? await findMappedOutputWithClasses(targetPath, classpathInfo)
            : undefined;
        if (!mappedOutput) {
          return {
            resolution: noClassTargets(
              `Skipping SpotBugs analysis for ${targetPath}: no compiled classes found.`,
            ),
            issues: resolutionIssues,
          };
        }
        resolvedOutputPath = mappedOutput;
        targetRootCandidates = [];
        inputKind = 'compilation-unit';
      } else if (outputResolution.usedFallback) {
        resolutionIssues.push(createOutputFallbackIssue());
      }

      if (
        isJavaSourceDirectoryTarget &&
        !owningProjectRoot &&
        !sourcepaths?.length &&
        resolvedOutputPath
      ) {
        const fallback = createSourceFolderLookup(uri, resolvedOutputPath);
        projectLookup = { fallback };
        if (fallback !== 'unavailable') sourceFolder = fallback;
      }
    }

    // Use the class file's own classpath for analysis. Discover a root only for source lookup.
    if (isClassFile) {
      if (returnedProjectRootPath && isPathInsideOrEqual(returnedProjectRootPath, targetPath)) {
        owningProjectRoot = returnedProjectRootPath;
      } else {
        projectRoots = await deps.getJavaProjectRoots(token);
        owningProjectRoot = findContainingRoot(targetPath, projectRoots ?? []);
      }
    }
    if (isBytecodeDirectory || isClassFile) {
      if (owningProjectRoot) {
        projectLookup = {
          fallback: await bytecodeSourceFallback(owningProjectRoot, classpathInfo, token),
        };
      } else if (projectRoots === undefined) {
        projectLookup = { fallback: 'unavailable' };
      }
    }

    if (kind === 'artifact' && !owningProjectRoot && projectRoots !== undefined) {
      projectLookup = {
        projectRoots,
        workspaceFolders: getWorkspaceFolderUris()
          .filter((folder) => folder.scheme === 'file')
          .map((folder) => folder.fsPath),
      };
    }

    const classTargetRoots = useDeclaredOutputs
      ? targetRootCandidates
      : orderClassTargetRootsForTarget(
          targetPath,
          sourcepaths,
          uniquePaths([resolvedOutputPath, ...targetRootCandidates]),
          isJavaSourceDirectoryTarget,
        );

    const target = createAnalysisTarget({
      kind: inputKind,
      targetPath,
      sourceLookupResource: uri,
      projectLookup,
      targetResolutionRoots: classTargetRoots.length > 0 ? classTargetRoots : targetResolutionRoots,
      runtimeClasspaths,
      sourcepaths,
      sourceOutputs,
      diagnosticScope:
        kind === 'artifact'
          ? { kind: 'returned-files', uri }
          : createDiagnosticScope(uri, targetPath, classTargetRoots),
    });
    if (isJavaSourceDirectoryTarget) {
      target.isJavaSourceDirectory = true;
    }
    if (
      target.diagnosticScope?.kind === 'folder' &&
      classTargetRoots.length === 1 &&
      sourceFolder?.roots.some(({ canLink }) => canLink)
    ) {
      const realFolder = await resolveRealFolder(uri);
      if (realFolder) {
        target.diagnosticScope.folderOwner = {
          ...sourceFolder,
          realFolder,
          outputRoot: classTargetRoots[0],
        };
      }
    }
    return { resolution: { status: 'ok', target }, issues: resolutionIssues };
  }

  async function findProjectFallbackOutput(
    projectRoot: string,
    info: ProjectSourceInfo,
    selection: SourceSelection,
  ): Promise<string | undefined> {
    const blockedParents: string[] = [];
    const fallback = await deps.findOutputFolderFromProject(projectRoot, async (candidate) => {
      for (const output of info.testOnlyOutputs) {
        if (isPathInsideOrEqual(output, candidate)) return false;
        // Scanning the parent would pick up test bytecode again.
        if (isPathInsideOrEqual(candidate, output) && (await deps.hasClassTargets(output))) {
          blockedParents.push(candidate);
          return false;
        }
      }
      return deps.hasClassTargets(candidate);
    });
    if (fallback || selection !== 'empty' || !blockedParents.length) return fallback;

    // With no selected source roots, only a single artifact directory can be analyzed.
    const candidates = info.runtimeOnlyOutputs.filter((output) =>
      blockedParents.some((parent) => isPathInsideOrEqual(parent, output)),
    );
    const usable = await filterTargetResolutionRootsWithTargets(candidates, deps.hasClassTargets);
    return usable.length === 1 ? usable[0] : undefined;
  }

  async function resolveProjectAnalysisTargetDetailed(
    projectUri: Uri,
    workspaceFolder: Uri,
    token?: CancellationToken,
  ): Promise<TargetResolutionResult> {
    const projectUriString = projectUri.toString();
    const {
      hasVerifiedProjectLink,
      targetResolutionRoots,
      runtimeClasspaths,
      sourcepaths,
      sourceOutputs,
      sourceSelection,
      projectSourceInfo,
      sharedSources,
      issues,
    } = await readClasspaths(projectUri, {
      logEmpty: true,
      logFailure: true,
      expectedProjectRoot: projectUri,
      projectAnalysis: true,
      scope: 'runtime',
      analysisResource: projectUri,
      token,
    });
    if (projectSourceInfo && !projectSourceInfo.hasRuntimeSources) {
      return {
        resolution: {
          ...noClassTargets(
            `Skipping SpotBugs analysis for ${projectUriString}: only test sources registered.`,
          ),
          reason: 'test-only',
        },
        issues,
      };
    }
    const resolutionIssues = [...issues];
    const projectRoot = projectUri.scheme === 'file' ? projectUri.fsPath : workspaceFolder.fsPath;
    const outputResolution = await resolveOutputPath(
      targetResolutionRoots,
      projectRoot,
      deps.hasClassTargets,
      {
        allowFallbackFromUnusableOutput: true,
        findFallbackOutput: projectSourceInfo?.testOnlyOutputs.length
          ? () => findProjectFallbackOutput(projectRoot, projectSourceInfo, sourceSelection)
          : undefined,
      },
    );
    if (
      !outputResolution.outputPath ||
      !(await deps.hasClassTargets(outputResolution.outputPath))
    ) {
      const logReason = outputResolution.outputPath
        ? `no compiled classes in ${outputResolution.outputPath}`
        : 'no output folder.';
      return {
        resolution: {
          ...noClassTargets(`Skipping SpotBugs analysis for ${projectUriString}: ${logReason}`),
          reason: 'no-usable-output',
          declaredOutputPaths: targetResolutionRoots,
        },
        issues: resolutionIssues,
      };
    }

    if (outputResolution.usedFallback) {
      resolutionIssues.push(createOutputFallbackIssue());
    }
    const classTargetRoots = uniquePaths([
      outputResolution.outputPath,
      ...outputResolution.targetResolutionRoots,
    ]);
    const hasLooseOutput =
      (await filterTargetResolutionRootsWithTargets(classTargetRoots, deps.hasLooseClassTargets))
        .length > 0;
    // A filesystem fallback has no usable JDT mapping. Analyze the selected output directly.
    const useLinkedArtifactFallback =
      hasVerifiedProjectLink &&
      outputResolution.usedFallback &&
      outputResolution.targetResolutionRoots.length === 0;
    const outputPath = outputResolution.outputPath;
    const hasMappedSources = !!sourcepaths?.length && hasLooseOutput;
    const useSources =
      !useLinkedArtifactFallback &&
      sourceSelection !== 'source-less' &&
      (outputPath === projectRoot || hasMappedSources);
    const kind = useSources ? 'source' : 'artifact';
    const target = createAnalysisTarget({
      kind,
      targetPath: useSources ? projectRoot : outputPath,
      sourceLookupResource: projectUri,
      projectLookup:
        kind === 'artifact' || hasVerifiedProjectLink
          ? { uri: projectUri, scope: 'runtime' }
          : undefined,
      targetResolutionRoots: classTargetRoots,
      runtimeClasspaths,
      sourcepaths,
      sourceOutputs: useLinkedArtifactFallback ? undefined : sourceOutputs,
    });
    if (kind === 'artifact' && sourceSelection === 'empty' && projectSourceInfo) {
      const externalRoots = projectSourceInfo.externalRuntimeSources
        .filter((source) => samePath(source.output, outputPath))
        .map(({ path, nestedSourceRoots }) => ({ path, nestedSourceRoots }));
      if (externalRoots.length) {
        target.diagnosticScope = { kind: 'project-output', projectUri, externalRoots };
      }
    }
    if (kind === 'source' && sharedSources) {
      const usableOutputKeys = new Set(
        outputResolution.targetResolutionRoots.map(pathComparisonKey),
      );
      const usableSharedSources = sharedSources.filter(({ output }) =>
        usableOutputKeys.has(pathComparisonKey(output)),
      );
      target.unit.inputs = [
        ...target.unit.inputs,
        ...usableSharedSources.map(({ path, output, nestedSourceRoots }) => ({
          kind: 'source' as const,
          path,
          sourceOutputs: { [path]: output },
          nestedSourceRoots,
        })),
      ];
      target.unit.sourceLookup.roots = uniquePaths([
        ...(sourcepaths ?? []),
        ...usableSharedSources.map(({ path }) => path),
      ]);
    }
    return { resolution: { status: 'ok', target }, issues: resolutionIssues };
  }

  return {
    resolveFileAnalysisTargetDetailed,
    resolveProjectAnalysisTargetDetailed,
  };
}

const defaultResolver = createTargetResolver();

export function resolveRealFolder(folder: Uri): Promise<string | undefined> {
  return fs.promises.realpath(folder.fsPath).catch(() => undefined);
}

export async function resolveFileAnalysisTargetDetailed(
  uri: Uri,
  token?: CancellationToken,
  kind?: 'artifact',
): Promise<TargetResolutionResult> {
  return defaultResolver.resolveFileAnalysisTargetDetailed(uri, token, kind);
}

export async function resolveProjectAnalysisTargetDetailed(
  projectUri: Uri,
  workspaceFolder: Uri,
  token?: CancellationToken,
): Promise<TargetResolutionResult> {
  return defaultResolver.resolveProjectAnalysisTargetDetailed(projectUri, workspaceFolder, token);
}

const OUTPUT_PROJECT_ROOT_SUFFIXES = [
  '/build/classes/java/main',
  '/build/classes/kotlin/main',
  '/build/classes/java/test',
  '/build/classes/kotlin/test',
  '/target/test-classes',
  '/target/classes',
  '/bin/main',
  '/bin/test',
  '/out/production',
  '/build/classes',
  '/classes',
  '/bin',
  '/out',
];

function inferAnalysisFallbackRoot(
  targetPath: string,
  sourcepaths: readonly string[] | undefined,
  outputPath: string | undefined,
  workspacePath: string,
  useSourceMarkers: boolean,
): string {
  if (useSourceMarkers) {
    const markerRoot = inferProjectRootFromSourceMarker(targetPath);
    if (markerRoot) {
      return markerRoot;
    }
  }

  const sourcepathRoot = inferProjectRootFromSourcepaths(targetPath, sourcepaths);
  if (sourcepathRoot) {
    return sourcepathRoot;
  }

  const outputProjectRoot = outputPath ? inferProjectRootFromOutputPath(outputPath) : undefined;
  if (
    outputProjectRoot &&
    isPathInsideOrEqual(outputProjectRoot, targetPath) &&
    !isPathInsideOrEqual(outputProjectRoot, workspacePath)
  ) {
    return outputProjectRoot;
  }

  return workspacePath;
}

function inferProjectRootFromOutputPath(outputPath: string): string | undefined {
  const normalized = normalizeForSourceSet(outputPath);
  for (const suffix of OUTPUT_PROJECT_ROOT_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      const root = normalized.slice(0, normalized.length - suffix.length);
      if (root) {
        return root;
      }
    }
  }
  return undefined;
}

const SOURCE_DIRECTORY_MARKERS = ['/src/main/java', '/src/test/java', '/src/java', '/src'];
// The project root participates in ambiguity checks only.
const SOURCE_LOOKUP_ROOTS = [...SOURCE_DIRECTORY_MARKERS, '/java', ''];

function inferProjectRootFromSourceMarker(sourcePath: string): string | undefined {
  const normalized = normalizeForSourceSet(sourcePath);
  for (const marker of SOURCE_DIRECTORY_MARKERS) {
    const markerWithChild = `${marker}/`;
    const markerIndex = normalized.indexOf(markerWithChild);
    if (markerIndex >= 0) {
      return normalized.substring(0, markerIndex);
    }
    if (normalized.endsWith(marker)) {
      return normalized.substring(0, normalized.length - marker.length);
    }
  }

  const generatedSourceRoot = inferProjectRootFromGeneratedSourcepath(normalized);
  if (generatedSourceRoot) {
    return generatedSourceRoot;
  }

  const javaRootIndex = normalized.lastIndexOf('/java/');
  if (javaRootIndex >= 0) {
    return normalized.substring(0, javaRootIndex);
  }
  if (normalized.endsWith('/java')) {
    return normalized.substring(0, normalized.length - '/java'.length);
  }

  return undefined;
}

function inferProjectRootFromSourcepaths(
  targetPath: string,
  sourcepaths: readonly string[] | undefined,
): string | undefined {
  const sourcepathCandidates = findContainingSourcepathCandidates(targetPath, sourcepaths);
  const sourcepathRoot = sourcepathCandidates[0]?.root;
  if (sourcepathRoot) {
    return inferProjectRootFromSourcepathRoot(sourcepathRoot);
  }

  const nestedSourcepathCandidates = sortSourcepathCandidates(
    normalizeSourcepathCandidates(sourcepaths).filter((candidate) =>
      isPathInsideOrEqual(targetPath, candidate.root),
    ),
  );
  for (const candidate of nestedSourcepathCandidates) {
    const projectRoot = inferProjectRootFromSourcepathRoot(candidate.root);
    if (projectRoot && pathComparisonKey(projectRoot) === pathComparisonKey(targetPath)) {
      return projectRoot;
    }
  }

  return undefined;
}

function sortSourcepathCandidates<T extends { root: string; index: number }>(
  candidates: readonly T[],
): T[] {
  return [...candidates].sort(
    (a, b) =>
      pathComparisonKey(b.root).length - pathComparisonKey(a.root).length || a.index - b.index,
  );
}

function findContainingSourcepathCandidates(
  targetPath: string,
  sourcepaths: readonly string[] | undefined,
): Array<{ root: string; index: number }> {
  return sortSourcepathCandidates(
    normalizeSourcepathCandidates(sourcepaths).filter((candidate) =>
      isPathInsideOrEqual(candidate.root, targetPath),
    ),
  );
}

function inferProjectRootFromSourcepathRoot(sourcepathRoot: string): string | undefined {
  const markerRoot = inferProjectRootFromSourceMarker(sourcepathRoot);
  if (markerRoot) {
    return markerRoot;
  }

  const generatedSourceRoot = inferProjectRootFromGeneratedSourcepath(sourcepathRoot);
  if (generatedSourceRoot) {
    return generatedSourceRoot;
  }

  const parent = path.dirname(sourcepathRoot);
  return parent && parent !== sourcepathRoot ? parent : undefined;
}

function inferProjectRootFromGeneratedSourcepath(sourcepathRoot: string): string | undefined {
  const normalized = normalizeForSourceSet(sourcepathRoot);
  const markers = [
    '/target/generated-sources',
    '/target/generated-test-sources',
    '/build/generated/sources',
    '/build/generated/source',
    '/generated-sources',
    '/generated-test-sources',
    '/generated/main/java',
    '/generated/test/java',
    '/generated/java',
  ];
  for (const marker of markers) {
    const markerIndex = normalized.indexOf(marker);
    if (markerIndex < 0) {
      continue;
    }
    const markerEnd = markerIndex + marker.length;
    if (markerEnd !== normalized.length && normalized.charAt(markerEnd) !== '/') {
      continue;
    }
    const root = normalized.substring(0, markerIndex);
    if (root) {
      return root;
    }
  }
  return undefined;
}

function createOutputFallbackIssue(): AnalysisResolutionIssue {
  return {
    code: 'OUTPUT_FALLBACK_USED',
    level: 'info',
    source: 'target-resolution',
    phase: 'output-fallback',
    message:
      'Output folder fallback was used because Java build output metadata was unavailable or unusable for the selected target.',
  };
}

function createDiagnosticScope(
  uri: Uri,
  targetPath: string,
  classTargetRoots: readonly string[] = [],
): DiagnosticUpdateScope {
  const ext = path.extname(targetPath).toLowerCase();
  if (ext === '.java') {
    return { kind: 'file', uri };
  }
  if (
    ext === '.class' ||
    ext === '.jar' ||
    ext === '.zip' ||
    classTargetRoots.some((root) => isPathInsideOrEqual(root, targetPath))
  ) {
    return { kind: 'returned-files', uri };
  }
  return { kind: 'folder', uri };
}

async function hasJavaSourceClassTarget(
  sourcePath: string,
  outputRoot: string,
  sourcepaths: readonly string[] | undefined,
  hasClassTarget: (targetPath: string) => Promise<boolean>,
): Promise<boolean> {
  for (const classPath of resolveJavaSourceClassPaths(sourcePath, outputRoot, sourcepaths)) {
    if (await hasClassTarget(classPath)) {
      return true;
    }
  }
  return false;
}

async function hasJavaSourceDirectoryClassTarget(
  sourceDir: string,
  outputRoot: string,
  sourcepaths: readonly string[] | undefined,
  hasLooseClassTarget: (targetPath: string) => Promise<boolean>,
): Promise<boolean> {
  for (const relativeDir of deriveRelativeJavaSourceDirectoryPaths(sourceDir, sourcepaths)) {
    if (!relativeDir) {
      if (
        await hasMappedJavaSourceTreeClassTarget(
          sourceDir,
          outputRoot,
          sourcepaths,
          hasLooseClassTarget,
        )
      ) {
        return true;
      }
      continue;
    }
    const outputDir = path.join(outputRoot, ...relativeDir.split(/[\\/]+/).filter(Boolean));
    if (await hasLooseClassTarget(outputDir)) {
      return true;
    }
  }
  return false;
}

async function hasMappedJavaSourceTreeClassTarget(
  sourceDir: string,
  outputRoot: string,
  sourcepaths: readonly string[] | undefined,
  hasLooseClassTarget: (targetPath: string) => Promise<boolean>,
): Promise<boolean> {
  return containsMatchingFile(
    sourceDir,
    (sourcePath) =>
      isJavaSourceFile(sourcePath) &&
      hasJavaSourceClassTarget(sourcePath, outputRoot, sourcepaths, hasLooseClassTarget),
  );
}

function isJavaSourceFile(targetPath: string): boolean {
  return path.extname(targetPath).toLowerCase() === '.java';
}

async function containsJavaSources(targetPath: string): Promise<boolean> {
  return containsMatchingFile(targetPath, isJavaSourceFile);
}

async function isJavaSourceDirectoryPath(
  targetPath: string,
  sourcepaths: readonly string[] | undefined,
  containsJavaSources: (targetPath: string) => Promise<boolean>,
): Promise<boolean> {
  return (
    deriveRelativeJavaSourceDirectoryPaths(targetPath, sourcepaths).length > 0 &&
    (await containsJavaSources(targetPath))
  );
}

function createSourceFolderLookup(folder: Uri, output: string): SourceFolderLookup | 'unavailable' {
  // Classify paths relative to the selected output's project, ignoring parent directory names.
  const projectRoot = inferProjectRootFromOutputPath(output);
  if (!projectRoot || !isPathInsideOrEqual(projectRoot, folder.fsPath)) return 'unavailable';
  const selected = matchJavaSourceDirectory(`/${relativePath(projectRoot, folder.fsPath)}`);
  if (!selected) return 'unavailable';

  const selectedSet = classifyJavaSourcePath(selected.root);
  const outputSet = classifyJavaOutputPath(`/${relativePath(projectRoot, output)}`);
  // An output directory alone cannot identify the source set.
  const canNarrowBySourceSet = selectedSet !== 'unknown' && selectedSet === outputSet;
  const selectsWholeSrc = selected.root === '/src' && !selected.relative;
  const markers = SOURCE_LOOKUP_ROOTS.includes(selected.root)
    ? SOURCE_LOOKUP_ROOTS
    : [selected.root];
  const roots = [];
  for (const marker of markers) {
    const sourceSet = classifyJavaSourcePath(marker);
    const outputCompatible =
      outputSet === 'unknown' || sourceSet === 'unknown' || outputSet === sourceSet;
    if (canNarrowBySourceSet && !outputCompatible) continue;

    const inSelection = marker === selected.root || (selectsWholeSrc && marker.startsWith('/src/'));
    roots.push({ root: path.join(projectRoot, marker), canLink: outputCompatible && inSelection });
  }
  return { folder, roots };
}

type JavaSourceSet = 'main' | 'test' | 'unknown';

function createJavaSourceOutputSelectionOptions(
  sourcePath: string,
  sourcepaths: readonly string[] | undefined,
): OutputFolderSelectionOptions {
  const sourceSet = inferJavaSourceSet(sourcePath, sourcepaths);
  if (sourceSet === 'unknown') {
    return {};
  }

  return {
    rankCandidate: ({ targetPath }) => rankOutputFolderForSourceSet(targetPath, sourceSet),
  };
}

function orderClassTargetRootsForTarget(
  targetPath: string,
  sourcepaths: readonly string[] | undefined,
  classTargetRoots: readonly string[],
  isJavaSourceDirectoryTarget = false,
): string[] {
  if (
    (!isJavaSourceFile(targetPath) && !isJavaSourceDirectoryTarget) ||
    classTargetRoots.length < 2
  ) {
    return [...classTargetRoots];
  }
  const options = createJavaSourceOutputSelectionOptions(targetPath, sourcepaths);
  return orderOutputFolderCandidates(
    classTargetRoots.map((root, index) => ({ targetPath: root, index })),
    options,
  ).map((candidate) => candidate.targetPath);
}

function inferJavaSourceSet(
  sourcePath: string,
  sourcepaths: readonly string[] | undefined,
): JavaSourceSet {
  const sourcepathCandidates = findContainingSourcepathCandidates(sourcePath, sourcepaths);

  for (const candidate of sourcepathCandidates) {
    const sourceSet = classifyJavaSourcePath(candidate.root);
    if (sourceSet !== 'unknown') {
      return sourceSet;
    }
  }

  return classifyJavaSourcePath(sourcePath);
}

function rankOutputFolderForSourceSet(
  targetPath: string,
  sourceSet: Exclude<JavaSourceSet, 'unknown'>,
): number {
  const outputSet = classifyJavaOutputPath(targetPath);
  if (outputSet === sourceSet) {
    return 0;
  }
  if (outputSet === 'unknown') {
    return 1;
  }
  return 2;
}

function classifyJavaSourcePath(sourcePath: string): JavaSourceSet {
  const normalized = normalizeForSourceSet(sourcePath);
  if (
    normalized.includes('/src/test/java/') ||
    normalized.endsWith('/src/test/java') ||
    normalized.includes('/src/test/') ||
    normalized.endsWith('/src/test')
  ) {
    return 'test';
  }
  if (
    normalized.includes('/src/main/java/') ||
    normalized.endsWith('/src/main/java') ||
    normalized.includes('/src/main/') ||
    normalized.endsWith('/src/main')
  ) {
    return 'main';
  }
  return 'unknown';
}

function classifyJavaOutputPath(outputPath: string): JavaSourceSet {
  const normalized = normalizeForSourceSet(outputPath);
  if (
    normalized.endsWith('/target/test-classes') ||
    normalized.includes('/target/test-classes/') ||
    normalized.endsWith('/build/classes/java/test') ||
    normalized.includes('/build/classes/java/test/') ||
    normalized.endsWith('/build/classes/kotlin/test') ||
    normalized.includes('/build/classes/kotlin/test/') ||
    normalized.endsWith('/bin/test') ||
    normalized.includes('/bin/test/')
  ) {
    return 'test';
  }
  if (
    normalized.endsWith('/target/classes') ||
    normalized.includes('/target/classes/') ||
    normalized.endsWith('/build/classes/java/main') ||
    normalized.includes('/build/classes/java/main/') ||
    normalized.endsWith('/build/classes/kotlin/main') ||
    normalized.includes('/build/classes/kotlin/main/') ||
    normalized.endsWith('/bin/main') ||
    normalized.includes('/bin/main/') ||
    normalized.endsWith('/out/production') ||
    normalized.includes('/out/production/')
  ) {
    return 'main';
  }
  return 'unknown';
}

function normalizeForSourceSet(value: string): string {
  let normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  while (normalized.endsWith('/.')) {
    normalized = normalized.slice(0, -2).replace(/\/+$/, '');
  }
  return normalized;
}

function resolveJavaSourceClassPaths(
  sourcePath: string,
  outputRoot: string,
  sourcepaths: readonly string[] | undefined,
): string[] {
  return deriveRelativeJavaSourcePaths(sourcePath, sourcepaths).map((relativeSourcePath) => {
    const extension = path.extname(relativeSourcePath);
    const relativeClassPath = `${relativeSourcePath.slice(0, -extension.length)}.class`;
    return path.join(outputRoot, ...relativeClassPath.split(/[\\/]+/).filter(Boolean));
  });
}

function deriveRelativeJavaSourcePaths(
  sourcePath: string,
  sourcepaths: readonly string[] | undefined,
): string[] {
  const sourcepathCandidates = findContainingSourcepathCandidates(sourcePath, sourcepaths);

  const candidate = sourcepathCandidates[0];
  if (candidate) {
    const relative = relativePath(candidate.root, sourcePath);
    if (relative && path.extname(relative).toLowerCase() === '.java') {
      return [relative];
    }
    return [];
  }

  const markerCandidate = deriveMarkerRelativeJavaSourcePath(sourcePath);
  return markerCandidate && path.extname(markerCandidate).toLowerCase() === '.java'
    ? [markerCandidate]
    : [];
}

function deriveRelativeJavaSourceDirectoryPaths(
  sourceDir: string,
  sourcepaths: readonly string[] | undefined,
): string[] {
  const sourcepathCandidates = findContainingSourcepathCandidates(sourceDir, sourcepaths);

  const candidate = sourcepathCandidates[0];
  if (candidate) {
    return [relativePath(candidate.root, sourceDir)];
  }

  const match = matchJavaSourceDirectory(sourceDir);
  return match ? [match.relative] : [];
}

function normalizeSourcepathCandidates(
  sourcepaths: readonly string[] | undefined,
): Array<{ root: string; index: number }> {
  return uniquePaths(sourcepaths ?? []).map((root, index) => ({ root, index }));
}

function deriveMarkerRelativeJavaSourcePath(sourcePath: string): string | undefined {
  const normalized = sourcePath.replace(/\\/g, '/');
  const markers = ['/src/main/java/', '/src/test/java/', '/src/java/', '/src/'];
  for (const marker of markers) {
    const index = normalized.indexOf(marker);
    if (index >= 0) {
      return normalized.substring(index + marker.length);
    }
  }

  const javaRootIndex = normalized.lastIndexOf('/java/');
  if (javaRootIndex >= 0 && javaRootIndex + '/java/'.length < normalized.length) {
    return normalized.substring(javaRootIndex + '/java/'.length);
  }
  return undefined;
}

function matchJavaSourceDirectory(
  sourceDir: string,
): { root: string; relative: string } | undefined {
  const normalized = normalizeForSourceSet(sourceDir);
  const match = (root: string) => ({ root, relative: normalized.slice(root.length + 1) });
  for (const marker of SOURCE_DIRECTORY_MARKERS) {
    const markerWithChild = `${marker}/`;
    const markerIndex = normalized.indexOf(markerWithChild);
    if (markerIndex >= 0) {
      return match(normalized.slice(0, markerIndex + marker.length));
    }
    const exactMarkerIndex = normalized.indexOf(marker);
    if (exactMarkerIndex >= 0 && exactMarkerIndex + marker.length === normalized.length) {
      return match(normalized);
    }
  }

  const javaRootIndex = normalized.lastIndexOf('/java/');
  if (javaRootIndex >= 0 && javaRootIndex + '/java/'.length < normalized.length) {
    return match(normalized.slice(0, javaRootIndex + '/java'.length));
  }
  if (normalized.endsWith('/java')) {
    return match(normalized);
  }
  return undefined;
}

function isArchivePath(targetPath: string): boolean {
  const extension = path.extname(targetPath).toLowerCase();
  return extension === '.jar' || extension === '.zip';
}
