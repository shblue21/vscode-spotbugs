import * as path from 'path';
import {
  type CancellationToken,
  Diagnostic,
  DiagnosticCollection,
  DiagnosticSeverity,
  type Disposable,
  languages,
  Range,
  type TextDocument,
  Uri,
  workspace,
} from 'vscode';
import type {
  DiagnosticUpdateScope,
  FolderDiagnosticOwner,
  FolderDiagnosticScope,
  ProjectDiagnosticScope,
} from '../model/diagnosticScope';
import { SETTINGS_SECTION, settingKeys } from '../constants/settings';
import { Finding } from '../model/finding';
import { Severity } from '../model/severity';
import { formatFindingSummary, rankToSeverity } from '../formatters/findingFormatting';
import type { ProjectResult } from './projectResult';
import { pathComparisonKey, samePath } from '../workspace/pathIdentity';
import { resolveRealFolder, workspaceProjectKey } from '../workspace/workspaceRoots';
import { getBestEffortFileUri } from '../workspace/findingLocator';
import {
  getFindingDiagnosticCodeValue,
  getFindingDocumentationUri,
  hasFindingLocalDescription,
  SPOTBUGS_DIAGNOSTIC_SOURCE,
} from './spotbugsDiagnosticSupport';

type FindingRange = {
  range: Range;
  finding: Finding;
  diagnostic?: Diagnostic;
  sourceChanged: boolean;
  projectKey?: string;
  folderOwner?: FolderDiagnosticOwner;
};

type FolderDecision = 'keep' | 'clear' | { replacementKey: string };

interface PreparedFolderScope extends FolderDiagnosticScope {
  decisions?: ReadonlyMap<FindingRange, FolderDecision>;
}

type FindingBucket = {
  uri: Uri;
  entries: FindingRange[];
};

type ProjectFindings = Pick<ProjectResult, 'projectUri' | 'findings'>;

export class SpotBugsDiagnosticsManager {
  private readonly collection: DiagnosticCollection;
  private readonly documentOpenSubscription: Disposable;
  private readonly documentChangeSubscription: Disposable;
  private readonly documentSaveSubscription: Disposable;
  private readonly configurationSubscription: Disposable;
  private readonly savedDocuments = new WeakSet<TextDocument>();
  private readonly findingsByFile = new Map<string, FindingRange[]>();
  private readonly filesByReturnedScope = new Map<string, Set<string>>();
  private changedDuringAnalysis?: Set<string>;

  constructor(private readonly sourceWatcher = workspace.createFileSystemWatcher('**/*.java')) {
    this.collection = languages.createDiagnosticCollection('spotbugs');
    this.configurationSubscription = workspace.onDidChangeConfiguration((event) => {
      const section = `${SETTINGS_SECTION}.${settingKeys.diagnosticsSeverity}`;
      if (!event.affectsConfiguration(section)) return;
      for (const [key, entries] of this.findingsByFile) {
        const uri = Uri.parse(key);
        if (event.affectsConfiguration(section, uri)) {
          this.publishFile(uri, entries);
        }
      }
    });
    this.documentChangeSubscription = workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length === 0 || event.document.uri.scheme !== 'file') return;
      this.markSourceChanged(event.document.uri.toString());
    });
    this.documentSaveSubscription = workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme === 'file') this.savedDocuments.add(document);
    });

    const onFileWrite = (uri: Uri) => {
      if (uri.scheme !== 'file') return;
      const key = uri.toString();
      if (!this.changedDuringAnalysis && !this.findingsByFile.has(key)) return;

      // Watcher events from a save can arrive after reanalysis. For files saved
      // in VS Code, rely on text changes while the same document remains open.
      const isSavedDocumentOpen = workspace.textDocuments.some(
        (document) => this.savedDocuments.has(document) && document.uri.toString() === key,
      );
      if (!isSavedDocumentOpen) this.markSourceChanged(key);
    };
    sourceWatcher.onDidChange(onFileWrite);
    sourceWatcher.onDidCreate(onFileWrite);
    sourceWatcher.onDidDelete((uri) => {
      if (uri.scheme === 'file') this.markSourceChanged(uri.toString());
    });

    this.documentOpenSubscription = workspace.onDidOpenTextDocument((document) => {
      const entries = this.findingsByFile.get(document.uri.toString());
      if (entries) {
        for (const entry of entries) {
          if (document.isDirty) entry.sourceChanged = true;
          entry.range = this.createRange(entry.finding, document) ?? entry.range;
        }
        this.publishFile(document.uri, entries);
      }
    });
  }

  dispose(): void {
    this.changedDuringAnalysis = undefined;
    this.sourceWatcher.dispose();
    this.documentSaveSubscription.dispose();
    this.documentChangeSubscription.dispose();
    this.documentOpenSubscription.dispose();
    this.configurationSubscription.dispose();
    this.collection.dispose();
    this.findingsByFile.clear();
    this.filesByReturnedScope.clear();
  }

  trackSourceChanges(): Disposable {
    // Include unsaved sources even if they are saved before analysis finishes.
    const changedUris = new Set(
      workspace.textDocuments
        .filter((document) => document.uri.scheme === 'file' && document.isDirty)
        .map((document) => document.uri.toString()),
    );
    this.changedDuringAnalysis = changedUris;
    return {
      dispose: () => {
        // A superseded run can finish after its replacement has started.
        if (this.changedDuringAnalysis === changedUris) this.changedDuringAnalysis = undefined;
      },
    };
  }

  clearAll(): void {
    this.collection.clear();
    this.findingsByFile.clear();
    this.filesByReturnedScope.clear();
  }

  /** Returns whether diagnostics from projects missing from this run were retained. */
  replaceAll(
    projects: readonly ProjectFindings[],
    workspaceFolders: readonly Uri[] = [],
    linkedRoots: ReadonlyMap<string, string> = new Map(),
  ): boolean {
    const { grouped, projectKeys } = this.groupProjectFindings(projects, linkedRoots);
    const workspaceRoots = workspaceFolders
      .filter((folder) => folder.scheme === 'file')
      .map((folder) => linkedRoots.get(pathComparisonKey(folder.fsPath)) ?? folder.fsPath);
    let hasRetainedDiagnostics = false;
    for (const [key, entries] of this.findingsByFile) {
      // Shared sources can be outside the workspace. Check the owning project instead.
      const retainedEntries = entries.filter(
        ({ projectKey }) =>
          projectKey !== undefined &&
          !projectKeys.has(projectKey) &&
          workspaceRoots.some((root) => isPathInsideOrEqual(root, projectKey)),
      );
      if (!retainedEntries.length) continue;

      const bucket = grouped.get(key) ?? { uri: Uri.parse(key), entries: [] };
      bucket.entries.push(...retainedEntries);
      grouped.set(key, bucket);
      hasRetainedDiagnostics = true;
    }

    this.clearAll();
    this.publishGrouped(grouped);
    return hasRetainedDiagnostics;
  }

  replaceProjects(
    projects: readonly ProjectFindings[],
    linkedRoots: ReadonlyMap<string, string> = new Map(),
  ): void {
    const { grouped, projectKeys } = this.groupProjectFindings(projects, linkedRoots);
    for (const [key, entries] of this.findingsByFile) {
      this.mergeProjectFindings(key, entries, grouped, projectKeys);
    }
    this.publishGrouped(grouped);
  }

  hasStandaloneDiagnosticsForEditedFiles(): boolean {
    for (const entries of this.findingsByFile.values()) {
      if (entries.some((entry) => entry.projectKey === undefined && entry.sourceChanged)) {
        return true;
      }
    }
    return false;
  }

  /** Prepare folder updates without changing published diagnostics while I/O is pending. */
  async prepareFolderScope(
    scope: FolderDiagnosticScope,
    findings: readonly Finding[],
    token?: CancellationToken,
  ): Promise<PreparedFolderScope> {
    const owner = scope.folderOwner;
    const localOnly: FolderDiagnosticScope = { kind: 'folder', uri: scope.uri };
    if (!owner || token?.isCancellationRequested) return localOnly;

    const decisions = new Map<FindingRange, FolderDecision>();
    const reported = this.reportedSourcesByClass(findings);
    // Require complete source lookup only when clearing unreported alias diagnostics.
    const hasUnresolvedFindings = hasUnresolvedSources(findings);

    // A new analysis replaces the entries. Reopening a document only replaces their diagnostics.
    for (const [key, entries] of this.findingsByFile) {
      const uri = Uri.parse(key);
      const inside = isUriInsideOrEqual(scope.uri, uri);
      for (const entry of entries) {
        const previous = entry.folderOwner;
        const name = entry.finding.className;
        if (!previous || !name || !samePath(previous.outputRoot, owner.outputRoot)) continue;
        const projectedUri = resolveFolderSource(owner, previous, uri, entry.finding);
        if (!projectedUri) continue;

        const reportedUri = reported.get(name);
        if (reportedUri !== undefined) {
          const canMove =
            reportedUri !== null &&
            scope.analyzedClassNames?.has(name) &&
            samePath(path.dirname(reportedUri.fsPath), path.dirname(projectedUri.fsPath));
          const replacement = canMove ? reportedUri : projectedUri;
          decisions.set(entry, { replacementKey: replacement.toString() });
        } else if (inside && scope.preserveUnreported) {
          decisions.set(entry, 'keep');
        } else if (!inside && !hasUnresolvedFindings && scope.analyzedClassNames?.has(name)) {
          decisions.set(entry, 'clear');
        }
      }
    }

    // Recheck the link even for a clean run with no source lookup.
    const current = await resolveRealFolder(scope.uri);
    if (token?.isCancellationRequested || !current || !samePath(owner.realFolder, current)) {
      return localOnly;
    }
    return { ...scope, decisions };
  }

  replaceForScope(scope: DiagnosticUpdateScope, findings: Finding[]): void {
    if (scope.kind === 'source-roots' || scope.kind === 'project-output') {
      this.replaceProjectFindings(scope, findings);
      return;
    }
    if (scope.kind === 'file') {
      this.updateForFile(scope.uri, findings);
      return;
    }

    if (scope.kind === 'folder') {
      const grouped = this.groupFindings(findings, (fileUri) =>
        isUriInsideOrEqual(scope.uri, fileUri),
      );
      if (scope.folderOwner) {
        for (const { entries } of grouped.values()) {
          for (const entry of entries) entry.folderOwner = scope.folderOwner;
        }
      }
      this.publishFolderFindings(scope, grouped);
      return;
    }

    this.clearReturnedScopesInside(scope.uri);
    const scopeKey = getScopeKey(scope);
    const publishedFiles = new Set<string>();
    this.publishGrouped(this.groupFindings(findings), publishedFiles);
    this.claimReturnedOwnership(scopeKey, publishedFiles);
  }

  updateForFile(targetUri: Uri, findings: Finding[]): void {
    this.revokeReturnedOwnership(targetUri.toString());
    const filePath = targetUri.fsPath;
    const entries: FindingRange[] = [];
    for (const finding of findings) {
      const uri = this.resolveFileUri(finding);
      if (uri?.fsPath !== filePath) continue;
      const entry = this.createEntry(targetUri, finding);
      if (entry) entries.push(entry);
    }

    if (entries.length === 0) {
      this.collection.delete(targetUri);
      this.findingsByFile.delete(targetUri.toString());
      return;
    }

    this.publishFile(targetUri, entries);
  }

  getFindingForDiagnostic(uri: Uri, diagnostic: Diagnostic): Finding | undefined {
    return this.findEntry(uri, diagnostic)?.finding;
  }

  getFindingForSourceEdit(uri: Uri, diagnostic: Diagnostic): Finding | undefined {
    const entry = this.findEntry(uri, diagnostic);
    if (!entry || entry.sourceChanged) return undefined;
    return entry.finding;
  }

  private markSourceChanged(key: string): void {
    this.changedDuringAnalysis?.add(key);
    for (const entry of this.findingsByFile.get(key) ?? []) {
      entry.sourceChanged = true;
    }
  }

  private findEntry(uri: Uri, diagnostic: Diagnostic): FindingRange | undefined {
    return this.findingsByFile
      .get(uri.toString())
      ?.find((entry) => entry.diagnostic === diagnostic);
  }

  private groupProjectFindings(
    projects: readonly ProjectFindings[],
    linkedRoots: ReadonlyMap<string, string>,
  ) {
    const grouped = new Map<string, FindingBucket>();
    const projectKeys = new Set<string>();
    for (const { projectUri, findings } of projects) {
      const projectKey = workspaceProjectKey(projectUri, linkedRoots);
      // A successful project with no findings still replaces its previous diagnostics.
      projectKeys.add(projectKey);
      for (const finding of findings) {
        const uri = this.resolveFileUri(finding);
        if (uri) this.appendFinding(grouped, uri, finding, projectKey);
      }
    }
    return { grouped, projectKeys };
  }

  private replaceProjectFindings(scope: ProjectDiagnosticScope, findings: Finding[]): void {
    const projectKey = pathComparisonKey(scope.projectUri.fsPath);
    const projectKeys = new Set([projectKey]);
    const isSelectedInternal = (file: Uri) =>
      scope.kind === 'source-roots' &&
      scope.uris.some((uri) => isUriInsideOrEqual(uri, file)) &&
      !scope.excludedUris?.some((uri) => isUriInsideOrEqual(uri, file));
    const { externalRoots } = scope;
    const isSelectedExternal = (file: Uri) =>
      externalRoots !== undefined &&
      !isUriInsideOrEqual(scope.projectUri, file) &&
      externalRoots.some(
        (root) =>
          isPathInsideOrEqual(root.path, file.fsPath) &&
          !root.nestedSourceRoots?.some((child) => isPathInsideOrEqual(child, file.fsPath)),
      );

    const grouped = this.groupFindings(
      findings,
      (uri, finding) =>
        isSelectedInternal(uri) ||
        (path.isAbsolute(finding.location.fullPath ?? '') && isSelectedExternal(uri)),
      projectKey,
    );

    const isProjectOutput = scope.kind === 'project-output';
    const hasUnresolvedFindings = isProjectOutput && hasUnresolvedSources(findings);
    for (const [key, entries] of this.findingsByFile) {
      const uri = Uri.parse(key);
      if (isSelectedInternal(uri)) {
        this.deletePublishedFile(key);
        continue;
      }
      if (isProjectOutput) {
        if (!isSelectedExternal(uri)) continue;
        const incoming = grouped.get(key);
        // An unresolved finding or a missing line is not evidence that a warning was fixed.
        if (!incoming && hasUnresolvedFindings) continue;
        if (incoming && incoming.entries.length === 0) {
          grouped.delete(key);
          continue;
        }
      } else {
        // A project still owns its old diagnostics after a source root moves or is removed.
        if (externalRoots === undefined || isUriInsideOrEqual(scope.projectUri, uri)) continue;
      }

      this.mergeProjectFindings(key, entries, grouped, projectKeys);
    }
    this.publishGrouped(grouped);
  }

  private mergeProjectFindings(
    key: string,
    entries: FindingRange[],
    grouped: Map<string, FindingBucket>,
    projectKeys: ReadonlySet<string>,
  ): void {
    const incoming = grouped.get(key);
    if (incoming?.entries.length) {
      const otherProjectEntries = entries.filter(
        (entry) => entry.projectKey !== undefined && !projectKeys.has(entry.projectKey),
      );
      // Only a publishable result supersedes standalone diagnostics, including Artifacts.
      this.revokeReturnedOwnership(key);
      incoming.entries.push(...otherProjectEntries);
      return;
    }

    grouped.delete(key);
    const remainingEntries = entries.filter(
      (entry) => entry.projectKey === undefined || !projectKeys.has(entry.projectKey),
    );
    if (remainingEntries.length === entries.length) return;
    if (remainingEntries.length === 0) {
      this.deletePublishedFile(key);
    } else {
      grouped.set(key, { uri: Uri.parse(key), entries: remainingEntries });
    }
  }

  private appendFinding(
    grouped: Map<string, FindingBucket>,
    uri: Uri,
    finding: Finding,
    projectKey?: string,
  ): void {
    const key = uri.toString();
    const bucket = grouped.get(key) ?? { uri, entries: [] };
    const entry = this.createEntry(uri, finding, projectKey);
    if (entry) bucket.entries.push(entry);
    // Artifacts still replace the file's previous diagnostics when no line is available.
    grouped.set(key, bucket);
  }

  private getDiagnosticSeverity(rank: number | undefined, uri: Uri): DiagnosticSeverity {
    let severity = toDiagnosticSeverity(rankToSeverity(rank));
    if (typeof rank === 'number' && rank >= 1 && rank <= 20) {
      const band =
        rank <= 4 ? 'scariest' : rank <= 9 ? 'scary' : rank <= 14 ? 'troubling' : 'ofConcern';
      const value = workspace
        .getConfiguration(SETTINGS_SECTION, uri)
        .get<unknown>(`${settingKeys.diagnosticsSeverity}.${band}`);
      if (value === 'error') severity = DiagnosticSeverity.Error;
      else if (value === 'warning') severity = DiagnosticSeverity.Warning;
      else if (value === 'information') severity = DiagnosticSeverity.Information;
    }
    return severity;
  }

  private createDiagnostic(range: Range, finding: Finding, uri: Uri): Diagnostic {
    const message = formatFindingSummary(finding);
    const diagnostic = new Diagnostic(
      range,
      message,
      this.getDiagnosticSeverity(finding.rank, uri),
    );
    diagnostic.source = SPOTBUGS_DIAGNOSTIC_SOURCE;
    const docUri = !hasFindingLocalDescription(finding)
      ? getFindingDocumentationUri(finding)
      : undefined;
    if (docUri !== undefined) {
      diagnostic.code = {
        value: getFindingDiagnosticCodeValue(finding),
        target: docUri,
      };
    } else {
      diagnostic.code = getFindingDiagnosticCodeValue(finding);
    }
    diagnostic.relatedInformation = undefined;
    return diagnostic;
  }

  private createEntry(uri: Uri, finding: Finding, projectKey?: string): FindingRange | undefined {
    const key = uri.toString();
    const document = workspace.textDocuments.find((candidate) => candidate.uri.toString() === key);
    const range = this.createRange(finding, document);
    if (!range) return undefined;
    const sourceChanged =
      document?.isDirty === true || this.changedDuringAnalysis?.has(key) === true;
    return { range, finding, projectKey, sourceChanged };
  }

  private createRange(finding: Finding, document?: TextDocument): Range | undefined {
    const startLine = normalizeLineNumber(finding.location.startLine);
    const endLine = normalizeLineNumber(finding.location.endLine ?? finding.location.startLine);
    if (startLine === undefined || endLine === undefined) {
      return undefined;
    }
    const startCharacter =
      document && startLine < document.lineCount
        ? document.lineAt(startLine).firstNonWhitespaceCharacterIndex
        : 0;
    const diagnosticEndLine =
      finding.location.locationOrigin === 'primaryClass' && endLine > startLine
        ? startLine
        : endLine;
    return new Range(startLine, startCharacter, diagnosticEndLine, Number.MAX_SAFE_INTEGER);
  }

  private resolveFileUri(finding: Finding): Uri | undefined {
    return getBestEffortFileUri(finding);
  }

  /**
   * A missing key means the class was not reported.
   * A null value means its source is unresolved or ambiguous.
   */
  private reportedSourcesByClass(findings: readonly Finding[]): ReadonlyMap<string, Uri | null> {
    const sources = new Map<string, Uri | null>();
    for (const finding of findings) {
      const name = finding.className;
      if (!name) continue;
      const uri = this.resolveFileUri(finding) ?? null;
      const previous = sources.get(name);
      if (previous === undefined) sources.set(name, uri);
      else if (previous?.toString() !== uri?.toString()) sources.set(name, null);
    }
    return sources;
  }

  private publishFolderFindings(
    scope: PreparedFolderScope,
    grouped: Map<string, FindingBucket>,
  ): void {
    const { decisions } = scope;
    // Only fresh diagnostics can replace an old one, regardless of file iteration order.
    const merged = decisions?.size ? new Map(grouped) : grouped;
    for (const [key, entries] of this.findingsByFile) {
      const uri = Uri.parse(key);
      const inside = isUriInsideOrEqual(scope.uri, uri);
      if (!decisions?.size) {
        if (inside) this.deletePublishedFile(key);
        continue;
      }
      const kept = entries.filter((entry) => {
        const decision = decisions.get(entry);
        if (!decision) return !inside;
        if (decision === 'keep') return true;
        if (decision === 'clear') return false;
        const next = grouped.get(decision.replacementKey);
        return !next?.entries.some((item) => item.finding.className === entry.finding.className);
      });
      const incoming = grouped.get(key);
      if (!kept.length) {
        this.deletePublishedFile(key);
      } else if (incoming || kept.length !== entries.length) {
        merged.set(key, { uri, entries: incoming ? incoming.entries.concat(kept) : kept });
      }
    }
    this.publishGrouped(merged);
  }

  private clearReturnedScope(scopeKey: string): void {
    const files = this.filesByReturnedScope.get(scopeKey);
    if (!files) {
      return;
    }
    for (const key of Array.from(files)) {
      this.deletePublishedFile(key);
    }
    this.filesByReturnedScope.delete(scopeKey);
  }

  private clearReturnedScopesInside(scopeUri: Uri): void {
    const scopeKeysToDelete = Array.from(this.filesByReturnedScope.keys()).filter((scopeKey) => {
      const candidateUri = getReturnedScopeUri(scopeKey);
      return candidateUri ? isUriInsideOrEqual(scopeUri, candidateUri) : false;
    });
    for (const scopeKey of scopeKeysToDelete) {
      this.clearReturnedScope(scopeKey);
    }
  }

  private deletePublishedFile(key: string): void {
    this.collection.delete(Uri.parse(key));
    this.findingsByFile.delete(key);
    this.revokeReturnedOwnership(key);
  }

  private revokeReturnedOwnership(key: string): void {
    for (const [scopeKey, files] of Array.from(this.filesByReturnedScope)) {
      files.delete(key);
      if (files.size === 0) {
        this.filesByReturnedScope.delete(scopeKey);
      }
    }
  }

  private claimReturnedOwnership(scopeKey: string, files: Set<string>): void {
    if (files.size === 0) {
      this.filesByReturnedScope.delete(scopeKey);
      return;
    }
    for (const key of files) {
      this.revokeReturnedOwnership(key);
    }
    this.filesByReturnedScope.set(scopeKey, files);
  }

  private groupFindings(
    findings: Finding[],
    includeFinding: (uri: Uri, finding: Finding) => boolean = () => true,
    projectKey?: string,
  ): Map<string, FindingBucket> {
    const grouped = new Map<string, FindingBucket>();

    for (const finding of findings) {
      const fileUri = this.resolveFileUri(finding);
      if (!fileUri || !includeFinding(fileUri, finding)) {
        continue;
      }
      this.appendFinding(grouped, fileUri, finding, projectKey);
    }

    return grouped;
  }

  private publishFile(uri: Uri, entries: FindingRange[]): void {
    // Different findings can share the same range, rule and displayed message.
    const diagnostics = entries.map((entry) => {
      entry.diagnostic = this.createDiagnostic(entry.range, entry.finding, uri);
      return entry.diagnostic;
    });
    this.collection.set(uri, diagnostics);
    this.findingsByFile.set(uri.toString(), entries);
  }

  private publishGrouped(grouped: Map<string, FindingBucket>, publishedFiles?: Set<string>): void {
    for (const [key, { uri, entries }] of grouped) {
      this.publishFile(uri, entries);
      publishedFiles?.add(key);
    }
  }
}

function hasUnresolvedSources(findings: readonly Finding[]): boolean {
  return findings.some(({ location }) => location.sourceResolution === 'unresolved');
}

function resolveFolderSource(
  owner: FolderDiagnosticOwner,
  previous: FolderDiagnosticOwner,
  uri: Uri,
  finding: Finding,
): Uri | undefined {
  const relative = finding.location.realSourcePath;
  if (!relative) return undefined;

  // The old link may no longer exist. Use its location at publication time.
  const file = path.join(previous.realFolder, path.relative(previous.folder.fsPath, uri.fsPath));
  if (!isPathInsideOrEqual(owner.realFolder, file)) return undefined;

  // A directory linked at a different package depth can refer to a different class.
  const candidate = path.join(owner.folder.fsPath, path.relative(owner.realFolder, file));
  const canLink = owner.roots.some(
    ({ root, canLink }) => canLink && samePath(path.join(root, relative), candidate),
  );
  return canLink ? Uri.file(candidate) : undefined;
}

function getScopeKey(scope: Extract<DiagnosticUpdateScope, { kind: 'returned-files' }>): string {
  return `${RETURNED_SCOPE_KEY_PREFIX}${scope.uri.toString()}`;
}

const RETURNED_SCOPE_KEY_PREFIX = 'returned-files:';

function getReturnedScopeUri(scopeKey: string): Uri | undefined {
  if (!scopeKey.startsWith(RETURNED_SCOPE_KEY_PREFIX)) {
    return undefined;
  }
  return Uri.parse(scopeKey.slice(RETURNED_SCOPE_KEY_PREFIX.length));
}

function isUriInsideOrEqual(folderUri: Uri, candidateUri: Uri): boolean {
  if (folderUri.scheme !== 'file' || candidateUri.scheme !== 'file') {
    const folder = folderUri.toString();
    const candidate = candidateUri.toString();
    return candidate === folder || candidate.startsWith(`${folder}/`);
  }

  return isPathInsideOrEqual(folderUri.fsPath, candidateUri.fsPath);
}

function isPathInsideOrEqual(parentPath: string, candidatePath: string): boolean {
  const relative = path.relative(path.resolve(parentPath), path.resolve(candidatePath));
  return (
    relative === '' ||
    (relative.length > 0 &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function toDiagnosticSeverity(severity: Severity): DiagnosticSeverity {
  if (severity === 'error') {
    return DiagnosticSeverity.Error;
  }
  if (severity === 'warning') {
    return DiagnosticSeverity.Warning;
  }
  return DiagnosticSeverity.Information;
}

function normalizeLineNumber(line?: number): number | undefined {
  if (typeof line !== 'number' || Number.isNaN(line) || line <= 0) {
    return undefined;
  }
  return Math.max(line - 1, 0);
}
