import { type Uri, workspace, type WorkspaceFolder } from 'vscode';

export function getWorkspaceFolderUris(): readonly Uri[] {
  return workspace.workspaceFolders?.map((folder) => folder.uri) ?? [];
}

export function getPrimaryWorkspaceFolder(): WorkspaceFolder | undefined {
  return workspace.workspaceFolders?.[0];
}
