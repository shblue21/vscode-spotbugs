import { Diagnostic, type TextDocument, Uri } from 'vscode';
import { Finding } from '../model/finding';
import {
  GENERIC_SPOTBUGS_DOCS_URI,
  getAllowedWebDocumentationUrl,
} from './spotbugsDocumentationLinks';

export const SPOTBUGS_DIAGNOSTIC_SOURCE = 'SpotBugs';

export interface SuppressionTarget {
  document: TextDocument;
  diagnostic: Diagnostic;
  version: number;
}

type SuppressibleFinding = Finding &
  Required<
    Pick<Finding, 'type' | 'className' | 'methodClassName' | 'methodName' | 'methodSignature'>
  >;

export function canSuppressWithAnnotation(
  document: TextDocument,
  finding: Finding,
): finding is SuppressibleFinding {
  return Boolean(
    document.uri.scheme === 'file' &&
      document.uri.fsPath.endsWith('.java') &&
      document.languageId === 'java' &&
      finding.type &&
      finding.abbrev !== 'US' &&
      finding.className &&
      finding.className === finding.methodClassName &&
      finding.methodName &&
      finding.methodName !== '<init>' &&
      finding.methodName !== '<clinit>' &&
      finding.methodSignature,
  );
}

export function getFindingDiagnosticCodeValue(finding: Finding): string {
  return finding.type || finding.abbrev || SPOTBUGS_DIAGNOSTIC_SOURCE;
}

export function hasFindingLocalDescription(finding: Finding): boolean {
  return typeof finding.detailHtml === 'string' && finding.detailHtml.trim().length > 0;
}

export function getFindingRuleDocumentationUri(finding: Finding): Uri | undefined {
  return tryParseUri(finding.helpUri, finding.type);
}

export function getFindingDocumentationUri(finding: Finding): Uri | undefined {
  return getFindingRuleDocumentationUri(finding) ?? tryParseUri(GENERIC_SPOTBUGS_DOCS_URI);
}

export function isSpotBugsDiagnostic(diagnostic: Diagnostic): boolean {
  return diagnostic.source === SPOTBUGS_DIAGNOSTIC_SOURCE;
}

function tryParseUri(raw?: string, bugType?: string): Uri | undefined {
  const value = getAllowedWebDocumentationUrl(raw, bugType);
  if (!value) {
    return undefined;
  }

  try {
    return Uri.parse(value);
  } catch {
    return undefined;
  }
}
