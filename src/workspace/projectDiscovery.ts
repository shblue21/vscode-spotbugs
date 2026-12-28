import * as fs from 'fs';
import * as path from 'path';
import { RelativePattern, Uri, workspace, type CancellationToken } from 'vscode';
import { Logger } from '../core/logger';
import type { AnalysisResolutionIssue } from '../lsp/javaLsOutcome';
import { JavaLsClient } from '../services/javaLsClient';
import { hasMatchingMainOutput } from './outputResolver';
import { isPathInsideOrEqual, pathComparisonKey, samePath } from './pathIdentity';
import { getWorkspaceFolderUris, resolveRealFolder } from './workspaceRoots';

export interface WorkspaceProjectDiscoveryResult {
  projectUris: string[];
  issues: AnalysisResolutionIssue[];
  /** Maps linked workspace folder keys to their physical paths. */
  linkedRoots: ReadonlyMap<string, string>;
}

export async function getWorkspaceProjectDiscovery(
  workspaceFolderUris: readonly Uri[],
  token?: CancellationToken,
): Promise<WorkspaceProjectDiscoveryResult> {
  const outcome = await JavaLsClient.getAllProjectsOutcome(token);
  throwIfCancelled(token);
  const roots = await Promise.all(
    workspaceFolderUris
      .filter((folder) => folder.scheme === 'file')
      .map(async (folder) => ({
        folder,
        realRoot: await resolveRealFolder(folder),
      })),
  );
  throwIfCancelled(token);
  const linkedRoots = new Map<string, string>();
  for (const { folder, realRoot } of roots) {
    if (realRoot && !samePath(folder.fsPath, realRoot)) {
      linkedRoots.set(pathComparisonKey(folder.fsPath), realRoot);
    }
  }

  const projectUris = outcome.projectUris;

  if (outcome.status === 'resolved' && projectUris.length > 0) {
    Logger.log(`Workspace contains ${projectUris.length} Java projects.`);
    return {
      projectUris,
      linkedRoots,
      issues: outcome.issues,
    };
  }

  Logger.log('No Java projects from LS; falling back to workspace folder analysis.');
  return {
    projectUris: await discoverFallbackProjects(workspaceFolderUris, roots, token),
    linkedRoots,
    issues: [
      ...outcome.issues,
      {
        code: 'WORKSPACE_FALLBACK_USED',
        level: 'info',
        source: 'project-discovery',
        phase: 'workspace-fallback',
        message: 'Workspace-folder fallback was used for project discovery.',
      },
    ],
  };
}

async function discoverFallbackProjects(
  folders: readonly Uri[],
  roots: readonly { folder: Uri; realRoot: string | undefined }[],
  token?: CancellationToken,
): Promise<string[]> {
  const projects = folders.map((folder) => folder.toString());
  const seen = new Set(
    roots.map(({ folder, realRoot }) => pathComparisonKey(realRoot ?? folder.fsPath)),
  );

  for (const { folder, realRoot } of roots) {
    throwIfCancelled(token);
    if (!realRoot) continue;
    let markers: Uri[];
    try {
      markers = await workspace.findFiles(
        new RelativePattern(folder, '**/{pom.xml,build.gradle,build.gradle.kts}'),
        '**/{.git,.gradle,node_modules,build,target,buildSrc}/**',
        undefined,
        token,
      );
    } catch (error) {
      if (token?.isCancellationRequested) throw error;
      Logger.error(`Could not search for nested projects in ${folder.fsPath}`, error);
      continue;
    }

    markers.sort((a, b) => a.fsPath.localeCompare(b.fsPath));
    for (const marker of markers) {
      throwIfCancelled(token);
      if (!isPathInsideOrEqual(folder.fsPath, marker.fsPath)) continue;

      // Allow linked workspace roots, but reject markers reached through links below them.
      const relativeMarker = path.relative(folder.fsPath, marker.fsPath);
      const expectedMarker = path.join(realRoot, relativeMarker);
      const projectKey = pathComparisonKey(path.dirname(expectedMarker));
      if (seen.has(projectKey)) continue;

      const realMarker = await fs.promises.realpath(marker.fsPath).catch(() => undefined);
      if (!realMarker || !samePath(realMarker, expectedMarker)) continue;

      const buildTool = path.basename(marker.fsPath) === 'pom.xml' ? 'maven' : 'gradle';
      if (!(await hasMatchingMainOutput(path.dirname(realMarker), buildTool, token))) continue;

      seen.add(projectKey);
      projects.push(Uri.file(path.dirname(marker.fsPath)).toString());
    }
  }
  throwIfCancelled(token);
  return projects;
}

function throwIfCancelled(token: CancellationToken | undefined): void {
  if (token?.isCancellationRequested) throw new Error('Operation cancelled');
}

/** An unavailable project list is distinct from a successful search with no projects. */
export async function getJavaProjectRoots(
  token?: CancellationToken,
): Promise<string[] | undefined> {
  const outcome = await JavaLsClient.getAllProjectsOutcome(token);
  if (outcome.status === 'unavailable') return undefined;

  const roots: string[] = [];
  for (const uri of outcome.projectUris) {
    try {
      roots.push(Uri.parse(uri).fsPath);
    } catch {
      // Ignore malformed project URIs.
    }
  }
  return roots;
}

export async function getProjectRootPaths(
  options: {
    includeWorkspaceFallback?: boolean;
    token?: CancellationToken;
  } = {},
): Promise<string[]> {
  const roots = (await getJavaProjectRoots(options.token)) ?? [];
  if (roots.length > 0 || options.includeWorkspaceFallback === false) return roots;

  return getWorkspaceFolderUris().map((uri) => uri.fsPath);
}
