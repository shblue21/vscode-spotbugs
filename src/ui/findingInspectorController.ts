import type { Disposable, TreeItem, TreeView } from 'vscode';
import {
  CategoryGroupItem,
  FindingItem,
  GenericGroupItem,
  PatternGroupItem,
} from './findingTreeItem';
import type { FindingInspectorState } from './findingInspectorState';
import { type Finding, getFindingSourcePath } from '../model/finding';

interface FindingSourcePreviewOptions {
  preserveFocus?: boolean;
  preview?: boolean;
  isCurrentRequest: () => boolean;
}

interface FindingInspectorTreeBindingOptions {
  isVisibleFinding?: (finding: Finding) => boolean;
  revealSourceOnSelection?: () => boolean;
  revealFindingSource?: (
    finding: Finding,
    options: FindingSourcePreviewOptions,
  ) => Promise<void> | void;
}

export function bindFindingInspectorToTree(
  treeView: TreeView<TreeItem>,
  inspectorState: FindingInspectorState,
  options: FindingInspectorTreeBindingOptions = {},
): Disposable {
  let sourcePreviewRequestId = 0;

  return treeView.onDidChangeSelection(async (event) => {
    const selected = event.selection[0];
    const finding = selected instanceof FindingItem ? selected.finding : undefined;

    // A late selection from the previous results must not cancel the current preview.
    if (finding && options.isVisibleFinding?.(finding) === false) {
      return;
    }

    const requestId = ++sourcePreviewRequestId;
    if (finding) {
      inspectorState.select(finding);
      if (
        finding.location.sourceResolution !== 'unresolved' &&
        getFindingSourcePath(finding) !== undefined &&
        options.revealSourceOnSelection?.() === true &&
        options.revealFindingSource
      ) {
        const snapshot = inspectorState.current;
        await options.revealFindingSource(finding, {
          preserveFocus: true,
          preview: true,
          isCurrentRequest: () =>
            requestId === sourcePreviewRequestId && inspectorState.current === snapshot,
        });
      }
      return;
    }

    if (
      selected instanceof CategoryGroupItem ||
      selected instanceof PatternGroupItem ||
      selected instanceof GenericGroupItem
    ) {
      inspectorState.retainCurrent();
    }
  });
}
