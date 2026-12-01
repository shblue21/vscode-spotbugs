import * as assert from 'assert';
import { renderFindingDescriptionHtml } from '../ui/findingDescriptionRenderer';
import { sanitizeFindingDetailHtml } from '../formatters/findingDetailHtml';
import { Finding } from '../model/finding';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

installVscodeMock();

describe('findingDescriptionPanel', () => {
  const docs = 'https://spotbugs.readthedocs.io/en/latest/bugDescriptions.html';

  beforeEach(() => {
    resetVscodeMock();
  });

  it('removes disallowed tags, event handlers, and javascript links', () => {
    const sanitized = sanitizeFindingDetailHtml(
      '<script>alert(1)</script><p onclick="boom()">Safe body</p><a href="javascript:evil()">Bad link</a>',
    );

    assert.ok(!sanitized.includes('<script'));
    assert.ok(!sanitized.includes('alert(1)'));
    assert.ok(!sanitized.includes('onclick='));
    assert.ok(!sanitized.includes('javascript:'));
    assert.ok(sanitized.includes('<p>Safe body</p>'));
    assert.ok(sanitized.includes('<a>Bad link</a>'));
  });

  it('renders formatted details and rewrites the header and body documentation links', () => {
    const helpUri = `${docs}#NP_ALWAYS_NULL`;
    const expectedUri = `${docs}#np-always-null`;
    const html = renderFindingDescriptionHtml(
      makeFinding({
        helpUri,
        detailHtml: [
          '<p>Intro with <code>code()</code>.</p><pre>line 1\nline 2</pre>',
          `<a href="${helpUri}" title="Rule docs">Docs</a>`,
          '<a href="https://example.test/rule">External</a>',
          '<a href="mailto:docs@example.test">Mail</a>',
        ].join(''),
      }),
    );

    assert.ok(html.includes('<p>Intro with <code>code()</code>.</p>'));
    assert.ok(html.includes('<pre>line 1\nline 2</pre>'));
    assert.ok(html.includes(`<a href="${expectedUri}">Open external SpotBugs docs</a>`));
    assert.ok(html.includes(`<a href="${expectedUri}" title="Rule docs">Docs</a>`));
    assert.ok(html.includes('<a href="https://example.test/rule">External</a>'));
    assert.ok(html.includes('<a href="mailto:docs@example.test">Mail</a>'));
  });

  it('falls back to plain text detail when sanitized html becomes empty', () => {
    const html = renderFindingDescriptionHtml(
      makeFinding({
        detailHtml: '<script>alert(1)</script><style>p { color: red; }</style>',
        longDescription: 'Plain text fallback',
        helpUri: 'mailto:docs@example.test',
      }),
    );

    assert.ok(html.includes('Plain text fallback'));
    assert.ok(html.includes(`<a href="${docs}">Open external SpotBugs docs</a>`));
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('p { color: red; }'));
  });

  it('reuses the existing details panel across repeated show calls', async () => {
    let createCount = 0;
    let revealCount = 0;
    let disposeCount = 0;
    const webview = { html: '' };
    resetVscodeMock({
      window: {
        createWebviewPanel: () => {
          createCount += 1;
          return {
            title: '',
            webview,
            reveal: () => {
              revealCount += 1;
            },
            dispose: () => {
              disposeCount += 1;
            },
            onDidDispose: () => ({ dispose: () => undefined }),
          };
        },
      } as never,
    });
    const detailsPanelModule = await import('../ui/findingDescriptionPanel');
    const panel = new detailsPanelModule.FindingDescriptionPanel();

    panel.show(makeFinding({ patternId: 'NP_ALWAYS_NULL', type: 'NP_ALWAYS_NULL' }));
    const firstHtml = webview.html;
    panel.show(makeFinding({ patternId: 'URF_UNREAD_FIELD', type: 'URF_UNREAD_FIELD' }));

    assert.strictEqual(createCount, 1);
    assert.strictEqual(revealCount, 2);
    assert.strictEqual(disposeCount, 0);
    assert.ok(firstHtml.includes('NP_ALWAYS_NULL'));
    assert.ok(webview.html.includes('URF_UNREAD_FIELD'));
  });
});

function makeFinding(overrides: Partial<Finding>): Finding {
  return {
    patternId: 'NP_ALWAYS_NULL',
    type: 'NP_ALWAYS_NULL',
    abbrev: 'NP',
    message: 'Null pointer',
    location: {
      fullPath: '/tmp/Example.java',
      startLine: 1,
      endLine: 1,
    },
    ...overrides,
  };
}
