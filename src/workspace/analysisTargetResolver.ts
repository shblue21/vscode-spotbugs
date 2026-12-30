import { Uri, workspace, type CancellationToken } from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '../core/logger';
import type {
  AnalysisExecutionUnit,
  AnalysisInputKind,
  ProjectLookupPolicy,
  ProjectSourceLookup,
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
  type OutputTargetPredicate,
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
import {
  classifyJavaOutputPath,
  classifyJavaSourcePath,
  inferProjectRootFromOutputPath,
  matchJavaSourceDirectory,
  normalizeForSourceSet,
  SOURCE_DIRECTORY_MARKERS,
  type JavaSourceSet,
} from './javaSourcePaths';
import {
  createSourceLookup,
  planFolderLookup,
  type ResourceLookupPlan,
} from './sourceLookupPolicy';
import { getWorkspaceFolderUris, resolveRealFolder } from './workspaceRoots';
import type {
  FolderSources,
  MappedSourceRoot,
  ProjectSourceInfo,
  SourceSelection,
} from './classpathTypes';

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

function throwIfCancelled(token?: CancellationToken): void {
  if (token?.isCancellationRequested) throw new Error('Operation cancelled');
}

// Traversal returns false on cancellation. Stop before treating that as a missing output.
function withCancellation(
  check: OutputTargetPredicate,
  token?: CancellationToken,
): (targetPath: string) => Promise<boolean> {
  if (!token) return check;
  return async (targetPath) => {
    throwIfCancelled(token);
    const result = await check(targetPath, token);
    throwIfCancelled(token);
    return result;
  };
}

export function createTargetResolver(overrides: Partial<TargetResolverDeps> = {}) {
  const deps: TargetResolverDeps = { ...defaultDeps, ...overrides };

  type ClasspathInfo = {
    projectRootPath?: string;
    folderSources?: FolderSources;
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
        sourceLookup: createSourceLookup(
          args.sourceLookupResource,
          args.kind,
          args.sourcepaths,
          args.projectLookup,
        ),
      },
      diagnosticScope: args.diagnosticScope,
    };
  }

  async function readClasspaths(
    project: Uri,
    options: {
      projectAnalysis?: boolean;
      includeFolderSources?: boolean;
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
      throwIfCancelled(options.token);
      const outcome = await deps.getClasspathsOutcome(project, {
        projectAnalysis: options.projectAnalysis,
        includeFolderSources: options.includeFolderSources,
        logFailures: options.logFailure,
        expectedProjectRoot: options.expectedProjectRoot,
        scope: options.scope,
        analysisResource: options.analysisResource,
        token: options.token,
      });
      throwIfCancelled(options.token);
      if (outcome.status === 'unavailable') {
        if (options.logEmpty) {
          deps.logger.log(
            'No runtime classpaths returned from Java Language Server; target resolution will use output folder fallbacks, and aux analysis will use only spotbugs.analysis.extraAuxClasspaths.',
          );
        }
        return {
          sourceSelection: 'unknown',
          issues: outcome.issues,
          folderSources: outcome.folderSources,
        };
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
        folderSources: outcome.folderSources,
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
    hasTargets: (targetPath: string) => Promise<boolean>,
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
    throwIfCancelled(options.token);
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
  ): OutputTargetPredicate {
    if (!requiresMappedLooseOutput) {
      if (directTargetHasClassTargets) {
        return deps.hasClassTargets;
      }
      return (outputRoot, token) =>
        hasMappedJavaSourceTreeClassTarget(
          targetPath,
          outputRoot,
          sourcepaths,
          deps.hasClassTargets,
          token,
        );
    }
    if (isJavaSourceTarget) {
      return (outputRoot, token) =>
        hasJavaSourceClassTarget(targetPath, outputRoot, sourcepaths, deps.hasClassTargets, token);
    }
    return (outputRoot, token) =>
      hasJavaSourceDirectoryClassTarget(
        targetPath,
        outputRoot,
        sourcepaths,
        deps.hasLooseClassTargets,
        token,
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
    token?: CancellationToken,
  ): Promise<string | undefined> {
    const output = getMappedOutput(sourcePath, classpath);
    if (!output) return undefined;

    const isDirectory = withCancellation(deps.isDirectory, token);
    if (!(await isDirectory(output))) return undefined;

    const hasLooseTargets = withCancellation(deps.hasLooseClassTargets, token);
    return (await hasLooseTargets(output)) ? output : undefined;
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
    const hasTargets = withCancellation(deps.hasClassTargets, token);
    const hasSources = withCancellation(deps.containsJavaSources, token);
    const isDirectory = withCancellation(deps.isDirectory, token);
    const isDirectoryTarget = await isDirectory(targetPath);
    const isArchive = !isDirectoryTarget && isArchivePath(targetPath);
    const isClassFile = !isDirectoryTarget && path.extname(targetPath).toLowerCase() === '.class';
    let metadataUri: Uri | undefined = uri;
    let owningProjectRoot: string | undefined;
    let projectLookup: ProjectLookupPolicy | undefined;
    let folderLookup: ResourceLookupPlan | undefined;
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

    const isBytecode = kind === 'artifact' || deps.isBytecodeTarget(targetPath);
    // Only a source folder can use linked registrations. Other layouts need JDT paths first.
    const markedSourceFolder =
      owningProjectRoot &&
      isDirectoryTarget &&
      !isBytecode &&
      matchJavaSourceDirectory(`/${relativePath(owningProjectRoot, targetPath)}`)
        ? await hasSources(targetPath)
        : undefined;

    const classpathInfo: ClasspathInfo = metadataUri
      ? await readClasspaths(metadataUri, {
          logSuccess: true,
          logEmpty: true,
          logFailure: true,
          analysisResource: uri,
          token,
          ...(owningProjectRoot
            ? {
                expectedProjectRoot: metadataUri,
                includeFolderSources: markedSourceFolder === true,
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
    const isJavaSourceDirectoryTarget =
      !isBytecode &&
      isDirectoryTarget &&
      (markedSourceFolder ??
        (await isJavaSourceDirectoryPath(targetPath, sourcepaths, hasSources)));
    // Java can match secondary classes that filename-based preflight would miss.
    const useDeclaredOutputs =
      isJavaSourceDirectoryTarget &&
      !!getMappedOutput(targetPath, classpathInfo) &&
      !targetRootCandidates.some((root) => pathsOverlap(root, targetPath));

    let isBytecodeDirectory = isDirectoryTarget && isBytecode;
    if (isBytecode) {
      if (!(await hasTargets(targetPath))) {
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
        !requiresMappedLooseOutput && (await hasTargets(targetPath));
      isBytecodeDirectory = isDirectoryTarget && directTargetHasClassTargets;
      const outputPredicate = createOutputTargetPredicate(
        targetPath,
        sourcepaths,
        requiresMappedLooseOutput,
        isJavaSourceTarget,
        directTargetHasClassTargets,
      );
      const outputHasTargets = withCancellation(outputPredicate, token);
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
          token,
          allowFallbackFromUnusableOutput:
            requiresMappedLooseOutput || !directTargetHasClassTargets,
        },
      );
      resolvedOutputPath = outputResolution.outputPath;
      targetRootCandidates = outputResolution.targetResolutionRoots;
      const hasUsableTarget =
        directTargetHasClassTargets ||
        (!!resolvedOutputPath && (await outputHasTargets(resolvedOutputPath)));
      if (!hasUsableTarget) {
        // Without a filename match, let JDT verify the generated classes.
        const mappedOutput =
          isJavaSourceTarget && !isDirectoryTarget
            ? await findMappedOutputWithClasses(targetPath, classpathInfo, token)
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

      if (isJavaSourceDirectoryTarget && !sourcepaths?.length && resolvedOutputPath) {
        const metadataMismatch = issues.some(
          (issue) => issue.code === 'JAVA_PROJECT_METADATA_MISMATCH',
        );
        const metadataFailed =
          !sourcepaths || issues.some((issue) => issue.code === 'JAVA_LS_PROJECT_SETTINGS_FAILED');
        folderLookup = planFolderLookup(uri, {
          kind: 'source',
          outputPath: resolvedOutputPath,
          managed: !!owningProjectRoot,
          sourceSelection: classpathInfo.sourceSelection,
          folderSources: classpathInfo.folderSources,
          metadataStatus: metadataMismatch ? 'mismatch' : metadataFailed ? 'failed' : undefined,
        });
      } else if (isBytecodeDirectory && !owningProjectRoot && projectRoots !== undefined) {
        folderLookup = planFolderLookup(uri, {
          kind: 'bytecode',
          workspaceFolder: workspaceFolder?.uri,
        });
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
      projectLookup: projectLookup ?? folderLookup?.projectLookup,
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
    if (folderLookup?.includeAnalyzedSourcePaths) {
      target.unit.options = { includeAnalyzedSourcePaths: true };
    }
    const sourceFolder = folderLookup?.sourceFolder;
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
    token?: CancellationToken,
  ): Promise<string | undefined> {
    const hasTargets = withCancellation(deps.hasClassTargets, token);
    const blockedParents: string[] = [];
    const checkCandidate = async (candidate: string) => {
      for (const output of info.testOnlyOutputs) {
        if (isPathInsideOrEqual(output, candidate)) return false;
        // Scanning the parent would pick up test bytecode again.
        if (isPathInsideOrEqual(candidate, output) && (await hasTargets(output))) {
          blockedParents.push(candidate);
          return false;
        }
      }
      return hasTargets(candidate);
    };
    const fallback = await deps.findOutputFolderFromProject(projectRoot, checkCandidate, { token });
    if (fallback || selection !== 'empty' || !blockedParents.length) return fallback;

    // With no selected source roots, only a single artifact directory can be analyzed.
    const candidates = info.runtimeOnlyOutputs.filter((output) =>
      blockedParents.some((parent) => isPathInsideOrEqual(parent, output)),
    );
    const usable = await filterTargetResolutionRootsWithTargets(candidates, hasTargets);
    return usable.length === 1 ? usable[0] : undefined;
  }

  async function hasLooseOutput(
    roots: readonly string[],
    token?: CancellationToken,
  ): Promise<boolean> {
    const hasLooseTargets = withCancellation(deps.hasLooseClassTargets, token);
    for (const root of roots) {
      if (await hasLooseTargets(root)) return true;
    }
    return false;
  }

  async function resolveProjectAnalysisTargetDetailed(
    projectUri: Uri,
    workspaceFolder: Uri,
    token?: CancellationToken,
  ): Promise<TargetResolutionResult> {
    const hasTargets = withCancellation(deps.hasClassTargets, token);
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
      hasTargets,
      {
        token,
        allowFallbackFromUnusableOutput: true,
        findFallbackOutput: projectSourceInfo?.testOnlyOutputs.length
          ? () => findProjectFallbackOutput(projectRoot, projectSourceInfo, sourceSelection, token)
          : undefined,
      },
    );
    if (!outputResolution.outputPath || !(await hasTargets(outputResolution.outputPath))) {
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
    // A filesystem fallback has no usable JDT mapping. Analyze the selected output directly.
    const useLinkedArtifactFallback =
      hasVerifiedProjectLink &&
      outputResolution.usedFallback &&
      outputResolution.targetResolutionRoots.length === 0;
    const outputPath = outputResolution.outputPath;
    const useSources =
      !useLinkedArtifactFallback &&
      sourceSelection !== 'source-less' &&
      (outputPath === projectRoot ||
        (!!sourcepaths?.length && (await hasLooseOutput(classTargetRoots, token))));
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
  hasClassTarget: OutputTargetPredicate,
  token?: CancellationToken,
): Promise<boolean> {
  for (const classPath of resolveJavaSourceClassPaths(sourcePath, outputRoot, sourcepaths)) {
    if (await hasClassTarget(classPath, token)) {
      return true;
    }
  }
  return false;
}

async function hasJavaSourceDirectoryClassTarget(
  sourceDir: string,
  outputRoot: string,
  sourcepaths: readonly string[] | undefined,
  hasLooseClassTarget: OutputTargetPredicate,
  token?: CancellationToken,
): Promise<boolean> {
  for (const relativeDir of deriveRelativeJavaSourceDirectoryPaths(sourceDir, sourcepaths)) {
    if (!relativeDir) {
      if (
        await hasMappedJavaSourceTreeClassTarget(
          sourceDir,
          outputRoot,
          sourcepaths,
          hasLooseClassTarget,
          token,
        )
      ) {
        return true;
      }
      continue;
    }
    const outputDir = path.join(outputRoot, ...relativeDir.split(/[\\/]+/).filter(Boolean));
    if (await hasLooseClassTarget(outputDir, token)) {
      return true;
    }
  }
  return false;
}

async function hasMappedJavaSourceTreeClassTarget(
  sourceDir: string,
  outputRoot: string,
  sourcepaths: readonly string[] | undefined,
  hasLooseClassTarget: OutputTargetPredicate,
  token?: CancellationToken,
): Promise<boolean> {
  return containsMatchingFile(
    sourceDir,
    (sourcePath) =>
      isJavaSourceFile(sourcePath) &&
      hasJavaSourceClassTarget(sourcePath, outputRoot, sourcepaths, hasLooseClassTarget, token),
    token,
  );
}

function isJavaSourceFile(targetPath: string): boolean {
  return path.extname(targetPath).toLowerCase() === '.java';
}

async function containsJavaSources(
  targetPath: string,
  token?: CancellationToken,
): Promise<boolean> {
  return containsMatchingFile(targetPath, isJavaSourceFile, token);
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

function isArchivePath(targetPath: string): boolean {
  const extension = path.extname(targetPath).toLowerCase();
  return extension === '.jar' || extension === '.zip';
}
