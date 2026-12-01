import * as sanitizeHtml from 'sanitize-html';
import { rewriteLegacySpotBugsHelpUrl } from '../services/spotbugsDocumentationLinks';

const DETAIL_HTML_ALLOWED_TAGS = [
  'p',
  'br',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'b',
  'strong',
  'i',
  'em',
  'tt',
  'sup',
  'sub',
  'a',
  'table',
  'tr',
  'th',
  'td',
];
const DETAIL_HTML_ALLOWED_SCHEMES = ['http', 'https', 'mailto'];
const DETAIL_HTML_ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

export function sanitizeFindingDetailHtml(raw: string, currentBugType?: string): string {
  return sanitizeHtml(raw, getFindingDetailSanitizeOptions(currentBugType)).trim();
}

function getFindingDetailSanitizeOptions(currentBugType?: string): sanitizeHtml.IOptions {
  return {
    allowedTags: DETAIL_HTML_ALLOWED_TAGS,
    allowedAttributes: {
      a: ['href', 'title'],
    },
    allowedSchemes: DETAIL_HTML_ALLOWED_SCHEMES,
    allowedSchemesAppliedToAttributes: ['href'],
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    transformTags: {
      a: (_tagName, attribs) => {
        const sanitizedHref = getAllowedDetailHref(attribs.href, currentBugType);
        const sanitizedTitle = attribs.title?.trim();

        return {
          tagName: 'a',
          attribs: {
            ...(sanitizedHref ? { href: sanitizedHref } : {}),
            ...(sanitizedTitle ? { title: sanitizedTitle } : {}),
          },
        };
      },
    },
  };
}

function getAllowedDetailHref(raw?: string, currentBugType?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    if (DETAIL_HTML_ALLOWED_PROTOCOLS.has(url.protocol)) {
      rewriteLegacySpotBugsHelpUrl(url, currentBugType);
      return url.toString();
    }
  } catch {
    // Omit the href for invalid body links.
  }

  return undefined;
}
