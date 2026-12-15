import { Uri, workspace, type CancellationToken } from 'vscode';
import { Logger } from '../core/logger';
import type { AnalysisResolutionIssue } from '../lsp/javaLsOutcome';
import { JavaLsClient } from '../services/javaLsClient';

export interface WorkspaceProjectDiscoveryResult {
  projectUris: string[];
  issues: AnalysisResolutionIssue[];
}

export async function getWorkspaceProjectDiscovery(
  workspaceFolder: Uri,
  token?: CancellationToken,
): Promise<WorkspaceProjectDiscoveryResult> {
  const outcome = await JavaLsClient.getAllProjectsOutcome(token);
  const projectUris = outcome.projectUris;

  if (outcome.status === 'resolved' && projectUris.length > 0) {
    Logger.log(`Workspace contains ${projectUris.length} Java projects.`);
    return {
      projectUris,
      issues: outcome.issues,
    };
  }

  Logger.log('No Java projects from LS; falling back to workspace folder analysis.');
  return {
    projectUris: [workspaceFolder.toString()],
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
  const rootCandidates = (await getJavaProjectRoots(options.token)) ?? [];
  if (rootCandidates.length === 0 && options.includeWorkspaceFallback !== false) {
    const folders = workspace.workspaceFolders ?? [];
    for (const f of folders) {
      rootCandidates.push(f.uri.fsPath);
    }
  }

  return rootCandidates;
}
