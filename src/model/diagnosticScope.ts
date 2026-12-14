import type { Uri } from 'vscode';

interface ExternalSourceRoot {
  path: string;
  nestedSourceRoots?: readonly string[];
}

export interface ProjectDiagnosticScope {
  kind: 'source-roots';
  projectUri: Uri;
  uris: readonly Uri[];
  excludedUris?: readonly Uri[];
  // [] means no external roots remain. Undefined means the scope is unknown.
  externalRoots: readonly ExternalSourceRoot[] | undefined;
}

export type DiagnosticUpdateScope =
  | { kind: 'file'; uri: Uri }
  | { kind: 'folder'; uri: Uri }
  | ProjectDiagnosticScope
  | { kind: 'returned-files'; uri: Uri };
