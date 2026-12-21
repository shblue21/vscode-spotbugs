'use strict';

import { Event, EventEmitter, ThemeIcon, TreeDataProvider, TreeItem, Uri, l10n } from 'vscode';
import { Finding } from '../model/finding';
import {
  CategoryGroupItem,
  PatternGroupItem,
  FindingItem,
  GenericGroupItem,
  type ProjectStatus,
  ProjectStatusItem,
} from './findingTreeItem';
import * as path from 'path';
import {
  projectFailureStatus,
  projectReportRun,
  type ProjectResult,
} from '../services/projectResult';
import type { AnalysisReportRun } from '../model/analysisReport';
import type { AnalysisResultScope } from '../model/analysisResultScope';
import {
  applyFindingFilters,
  type FindingFilterKind,
  type FindingFilterOption,
  type FindingFilterState,
  getFindingFilterOptions,
} from './findingFilters';
import { describeLocalizedFindingFilters } from './findingFilterPresentation';
import type { FindingGroupKind } from './findingFacets';
import {
  buildResultView,
  type FindingResultGroup,
  type FindingResultNode,
  type FindingSortKind,
} from './resultViewModel';

type TreeContent =
  | { kind: 'initial' }
  | { kind: 'loading' }
  | { kind: 'analysis-failure'; message: string; code?: string }
  | {
      kind: 'workspace-progress';
      items: ProjectStatusItem[];
    }
  | { kind: 'workspace-cancelled' }
  | {
      kind: 'results';
      findings: Finding[];
      reportRuns: AnalysisReportRun[];
      statusItems: TreeItem[];
      scope: AnalysisResultScope;
    };

interface RenderedTreeContent {
  viewItems: TreeItem[];
  visibleFindings: Finding[];
}

export class SpotBugsTreeDataProvider implements TreeDataProvider<TreeItem> {
  private _onDidChangeTreeData: EventEmitter<TreeItem | undefined | null> = new EventEmitter<
    TreeItem | undefined | null
  >();
  readonly onDidChangeTreeData: Event<TreeItem | undefined | null> =
    this._onDidChangeTreeData.event;

  private content: TreeContent = { kind: 'initial' };
  private rendered: RenderedTreeContent = {
    viewItems: [],
    visibleFindings: [],
  };
  private activeFilters: FindingFilterState = {};
  private searchQuery = '';
  private groupBy: FindingGroupKind = 'category';
  private sortBy: FindingSortKind = 'severityRank';

  constructor(private readonly onResultsDiscarded?: () => void) {
    this.showInitialMessage();
  }

  getTreeItem(element: TreeItem): TreeItem {
    return element;
  }

  getChildren(element?: TreeItem): Thenable<TreeItem[]> {
    if (element instanceof CategoryGroupItem) {
      return Promise.resolve(element.patterns);
    }
    if (element instanceof PatternGroupItem) {
      return Promise.resolve(element.findings.map((finding) => new FindingItem(finding)));
    }
    if (element instanceof GenericGroupItem) {
      return Promise.resolve(element.children);
    }
    return Promise.resolve(this.rendered.viewItems);
  }

  public showInitialMessage(): void {
    this.transitionTo({ kind: 'initial' });
  }

  public showLoading(): void {
    this.transitionTo({ kind: 'loading' });
  }

  public showAnalysisFailure(message: string, code?: string): void {
    this.transitionTo({ kind: 'analysis-failure', message, code });
  }

  public showWorkspaceProgress(projectUris: string[]): void {
    const items = projectUris.map((uri) => new ProjectStatusItem(uri, this.toDisplayName(uri)));
    this.transitionTo({ kind: 'workspace-progress', items });
  }

  public showWorkspaceCancelled(): void {
    this.transitionTo({ kind: 'workspace-cancelled' });
  }

  public markProjectRunning(selectionIndex: number): void {
    this.updateProjectStatus(selectionIndex, 'running');
  }

  public updateProjectResult(selectionIndex: number, result: ProjectResult): void {
    this.updateProjectStatus(selectionIndex, projectStatusForResult(result), {
      count: result.findings.length,
      error: result.error,
    });
  }

  private updateProjectStatus(
    selectionIndex: number,
    status: ProjectStatus,
    extra?: { count?: number; error?: string },
  ): void {
    if (this.content.kind !== 'workspace-progress') return;
    const item = this.content.items[selectionIndex];
    if (!item) return;
    item.setStatus(status, extra);
    this._onDidChangeTreeData.fire(item);
  }

  public showWorkspaceResults(
    projectResults: ProjectResult[],
    workspaceFolderUris: readonly Uri[],
  ): void {
    const findings = projectResults.flatMap((result) => result.findings);
    const reportRuns = projectResults.map(projectReportRun);
    this.transitionTo({
      kind: 'results',
      findings,
      reportRuns,
      statusItems: this.createFinalProjectStatusItems(projectResults),
      scope: { kind: 'workspace', workspaceFolderUris },
    });
  }

  private toDisplayName(uriString: string): string {
    try {
      const u = Uri.parse(uriString);
      return path.basename(u.fsPath) || uriString;
    } catch {
      return uriString;
    }
  }

  public showResults(findings: Finding[], resource: Uri, reportRuns: AnalysisReportRun[]): void {
    this.showReportResults(findings, reportRuns, { kind: 'resource', resource });
  }

  public showImportedReport(reportUri: Uri, report: AnalysisReportRun): void {
    this.showReportResults(report.findings, [report], { kind: 'imported', reportUri });
  }

  private showReportResults(
    findings: Finding[],
    reportRuns: AnalysisReportRun[],
    scope: Exclude<AnalysisResultScope, { kind: 'workspace' }>,
  ): void {
    const cachedFindings = findings ? findings.slice() : [];
    const statusItems: TreeItem[] = [];
    if (reportRuns.some((run) => run.analysisIncomplete)) {
      statusItems.push(
        this.createMessageItem(
          l10n.t('Analysis may be incomplete.'),
          undefined,
          'spotbugs.message',
          new ThemeIcon('warning'),
        ),
      );
    }
    this.transitionTo({
      kind: 'results',
      findings: cachedFindings,
      reportRuns: reportRuns.map((run) => ({ ...run, findings: run.findings.slice() })),
      statusItems,
      scope,
    });
  }

  public getCachedFindings(): Finding[] {
    return this.content.kind === 'results' ? this.content.findings.slice() : [];
  }

  public getAllFindings(): Finding[] {
    return this.rendered.visibleFindings.slice();
  }

  public hasVisibleFinding(finding: Finding): boolean {
    return this.rendered.visibleFindings.includes(finding);
  }

  public getReportRuns(): AnalysisReportRun[] {
    return this.content.kind === 'results'
      ? this.content.reportRuns.map((run) => ({ ...run, findings: run.findings.slice() }))
      : [];
  }

  public getResultScope(): AnalysisResultScope | undefined {
    return this.content.kind === 'results' ? this.content.scope : undefined;
  }

  public getActiveFilters(): FindingFilterState {
    return { ...this.activeFilters };
  }

  public getSearchQuery(): string {
    return this.searchQuery;
  }

  public setSearchQuery(query: string): void {
    this.searchQuery = query.trim();
    this.refreshResultsViewAndNotify();
  }

  public clearSearchQuery(): void {
    if (!this.searchQuery) {
      return;
    }

    this.searchQuery = '';
    this.refreshResultsViewAndNotify();
  }

  public getGroupBy(): FindingGroupKind {
    return this.groupBy;
  }

  public setGroupBy(groupBy: FindingGroupKind): void {
    this.groupBy = groupBy;
    this.refreshResultsViewAndNotify();
  }

  public getSortBy(): FindingSortKind {
    return this.sortBy;
  }

  public setSortBy(sortBy: FindingSortKind): void {
    this.sortBy = sortBy;
    this.refreshResultsViewAndNotify();
  }

  public getFilterOptions(kind: FindingFilterKind): FindingFilterOption[] {
    return getFindingFilterOptions(this.getResultFindings(), this.activeFilters, kind);
  }

  public setFilter(kind: FindingFilterKind, value: string): void {
    this.activeFilters = {
      ...this.activeFilters,
      [kind]: value,
    };
    this.refreshResultsViewAndNotify();
  }

  public clearFilter(kind: FindingFilterKind): void {
    if (!this.activeFilters[kind]) {
      return;
    }

    const nextFilters = { ...this.activeFilters };
    delete nextFilters[kind];
    this.activeFilters = nextFilters;
    this.refreshResultsViewAndNotify();
  }

  public clearFilters(): void {
    if (Object.keys(this.activeFilters).length === 0) {
      return;
    }

    this.activeFilters = {};
    this.refreshResultsViewAndNotify();
  }

  public getFindingsForNode(element: unknown): Finding[] {
    if (element instanceof CategoryGroupItem) {
      return element.patterns.flatMap((pattern) => pattern.findings.slice());
    }
    if (element instanceof PatternGroupItem) {
      return element.findings.slice();
    }
    if (element instanceof GenericGroupItem) {
      return element.findings.slice();
    }
    if (element instanceof FindingItem) {
      return [element.finding];
    }
    return [];
  }

  private createFinalProjectStatusItems(projectResults: ProjectResult[]): ProjectStatusItem[] {
    const items: ProjectStatusItem[] = [];
    for (const result of projectResults) {
      const status = projectStatusForResult(result);
      if (status === 'done') continue;
      const item = new ProjectStatusItem(result.projectUri, this.toDisplayName(result.projectUri));
      item.setStatus(status, { error: result.error });
      items.push(item);
    }
    return items;
  }

  private clearTransientViewState(): void {
    this.searchQuery = '';
    this.activeFilters = {};
  }

  private resetExplorationState(): void {
    this.searchQuery = '';
    this.activeFilters = {};
    this.groupBy = 'category';
    this.sortBy = 'severityRank';
  }

  private refreshResultsViewAndNotify(): void {
    this.materializeContent();
    this._onDidChangeTreeData.fire(undefined);
  }

  private transitionTo(content: TreeContent): void {
    const hadResults = this.content.kind === 'results';
    this.content = content;
    if (content.kind === 'initial') {
      this.resetExplorationState();
    } else {
      this.clearTransientViewState();
    }
    this.materializeContent();
    if (hadResults) {
      this.onResultsDiscarded?.();
    }
    this._onDidChangeTreeData.fire(undefined);
  }

  private materializeContent(): void {
    switch (this.content.kind) {
      case 'initial':
        this.setRenderedItems([]);
        return;
      case 'loading':
        this.setRenderedItems([this.createMessageItem(l10n.t('Analyzing...'))]);
        return;
      case 'analysis-failure':
        this.setRenderedItems([
          this.createMessageItem(
            this.content.message,
            this.content.code,
            'spotbugs.message.error',
            new ThemeIcon('error'),
          ),
        ]);
        return;
      case 'workspace-progress':
        this.setRenderedItems(this.content.items);
        return;
      case 'workspace-cancelled':
        this.setRenderedItems([
          this.createMessageItem(l10n.t('SpotBugs workspace analysis cancelled.')),
        ]);
        return;
      case 'results':
        this.materializeResults(this.content);
        return;
    }
  }

  private materializeResults(content: Extract<TreeContent, { kind: 'results' }>): void {
    if (content.findings.length === 0) {
      this.setRenderedItems(
        this.prependStatusItems([this.createMessageItem(l10n.t('No issues found.'))], content),
      );
      return;
    }

    const filteredFindings = applyFindingFilters(content.findings, this.activeFilters);
    const resultView = buildResultView(filteredFindings, {
      searchQuery: this.searchQuery,
      groupBy: this.groupBy,
      sortBy: this.sortBy,
    });

    if (resultView.visibleFindings.length === 0) {
      const emptyState = this.createCurrentEmptyState(content.findings);
      this.setRenderedItems(
        this.prependStatusItems(
          [this.createMessageItem(emptyState.label, emptyState.description)],
          content,
        ),
        resultView.visibleFindings,
      );
      return;
    }

    this.setRenderedItems(
      this.prependStatusItems(this.toTreeItems(resultView.nodes), content),
      resultView.visibleFindings,
    );
  }

  private toTreeItems(nodes: FindingResultNode[]): TreeItem[] {
    return nodes.map((node) => {
      if (node.type === 'finding') {
        return new FindingItem(node.finding);
      }

      if (this.groupBy === 'category' && node.groupKind === 'category') {
        const patterns = node.children
          .filter((child): child is FindingResultGroup => child.type === 'group')
          .map((child) => new PatternGroupItem(child.label, child.findings));
        return new CategoryGroupItem(node.label, patterns, node.total);
      }

      return this.toGenericGroupItem(node);
    });
  }

  private toGenericGroupItem(group: FindingResultGroup): GenericGroupItem {
    const children = group.children.map((child) =>
      child.type === 'finding' ? new FindingItem(child.finding) : this.toGenericGroupItem(child),
    );
    return new GenericGroupItem(group.key, group.groupKind, group.label, group.findings, children);
  }

  private createCurrentEmptyState(cachedFindings: Finding[]): {
    label: string;
    description?: string;
  } {
    const parts = [
      describeLocalizedFindingFilters(cachedFindings, this.activeFilters),
      this.searchQuery ? l10n.t('Search: "{0}"', this.searchQuery) : undefined,
    ].filter((part): part is string => !!part);

    return {
      label: l10n.t('No cached findings match the current view.'),
      description: parts.join(' | ') || undefined,
    };
  }

  private getResultFindings(): Finding[] {
    return this.content.kind === 'results' ? this.content.findings : [];
  }

  private prependStatusItems(
    viewItems: TreeItem[],
    content: Extract<TreeContent, { kind: 'results' }>,
  ): TreeItem[] {
    if (content.statusItems.length === 0) {
      return viewItems;
    }

    const resultItems = content.findings.length > 0 ? viewItems : [];
    return [...content.statusItems, ...resultItems];
  }

  private setRenderedItems(viewItems: TreeItem[], visibleFindings: Finding[] = []): void {
    this.rendered = {
      viewItems,
      visibleFindings: visibleFindings.slice(),
    };
  }

  private createMessageItem(
    label: string,
    description?: string,
    contextValue = 'spotbugs.message',
    iconPath?: ThemeIcon,
  ): TreeItem {
    const item = new TreeItem(label);
    item.description = description;
    item.contextValue = contextValue;
    item.iconPath = iconPath;
    return item;
  }
}

function projectStatusForResult(result: ProjectResult) {
  return projectFailureStatus(result) ?? (result.analysisIncomplete ? 'incomplete' : 'done');
}
