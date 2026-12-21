import type { Uri } from 'vscode';

export type AnalysisResultScope =
  | { kind: 'imported'; reportUri: Uri }
  | { kind: 'resource'; resource: Uri }
  | { kind: 'workspace'; workspaceFolder: Uri };
