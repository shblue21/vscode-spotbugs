import * as fs from 'fs';
import * as path from 'path';
import { Uri, workspace, type WorkspaceFolder } from 'vscode';
import { findContainingRoot, pathComparisonKey, relativePath } from './pathIdentity';

export function getWorkspaceFolderUris(): readonly Uri[] {
  return workspace.workspaceFolders?.map((folder) => folder.uri) ?? [];
}

export function getPrimaryWorkspaceFolder(): WorkspaceFolder | undefined {
  return workspace.workspaceFolders?.[0];
}

export function resolveRealFolder(folder: Uri): Promise<string | undefined> {
  return fs.promises.realpath(folder.fsPath).catch(() => undefined);
}

/** JDT can report the physical project while fallback discovery keeps the opened path. */
export function workspaceProjectKey(
  projectUri: string,
  linkedRoots: ReadonlyMap<string, string>,
): string {
  const projectPath = Uri.parse(projectUri).fsPath;
  if (!linkedRoots.size) return pathComparisonKey(projectPath);

  const alias = findContainingRoot(projectPath, [...linkedRoots.keys()]);
  if (!alias) return pathComparisonKey(projectPath);

  const realRoot = linkedRoots.get(alias)!;
  return pathComparisonKey(path.join(realRoot, relativePath(alias, projectPath)));
}
