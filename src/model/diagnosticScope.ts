import type { Uri } from 'vscode';
import type { SourceFolderLookup } from './analysisExecutionUnit';

/** Shared by diagnostics published by one unregistered source folder analysis. */
export interface FolderDiagnosticOwner extends SourceFolderLookup {
  realFolder: string;
  outputRoot: string;
}

export interface FolderDiagnosticScope {
  kind: 'folder';
  uri: Uri;
  folderOwner?: FolderDiagnosticOwner;
  /** A partial run cannot clear unreported classes inside the selected folder. */
  preserveUnreported?: boolean;
  /** Classes analyzed in a complete run, used to verify moves and alias cleanup. */
  analyzedClassNames?: ReadonlySet<string>;
}

interface ExternalSourceRoot {
  path: string;
  nestedSourceRoots?: readonly string[];
}

export type ProjectDiagnosticScope =
  | {
      kind: 'source-roots';
      projectUri: Uri;
      uris: readonly Uri[];
      excludedUris?: readonly Uri[];
      // [] means no external roots remain. Undefined means the scope is unknown.
      externalRoots: readonly ExternalSourceRoot[] | undefined;
    }
  | {
      kind: 'project-output';
      projectUri: Uri;
      externalRoots: readonly ExternalSourceRoot[];
    };

export type DiagnosticUpdateScope =
  | { kind: 'file'; uri: Uri }
  | FolderDiagnosticScope
  | ProjectDiagnosticScope
  | { kind: 'returned-files'; uri: Uri };
