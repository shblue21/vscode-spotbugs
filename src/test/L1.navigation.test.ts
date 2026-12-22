import * as assert from 'assert';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';
import { Finding } from '../model/finding';

const vscode = installVscodeMock();

type ShownDocument = {
  uri: { fsPath: string };
  options: Record<string, unknown>;
};

describe('navigation', () => {
  beforeEach(() => {
    resetVscodeMock();
  });

  it('opens explicit go-to-code navigation in a focused permanent editor', async () => {
    const shown = installDocumentCapture();
    const { revealFindingSource } = await import('../commands/navigation');
    const finding = makeFinding();
    finding.location.endLine = 289;
    finding.location.locationOrigin = 'primaryClass';

    await revealFindingSource(finding);

    assert.strictEqual(shown.length, 1);
    assert.strictEqual(shown[0].uri.fsPath, '/tmp/Example.java');
    assert.strictEqual(shown[0].options.preserveFocus, false);
    assert.strictEqual(shown[0].options.preview, false);
    const selection = shown[0].options.selection as {
      start: { line: number; character: number };
      end: { line: number; character: number };
    };
    assert.deepStrictEqual(
      [
        selection.start.line,
        selection.start.character,
        selection.end.line,
        selection.end.character,
      ],
      [9, 0, 9, 0],
    );
    shown.length = 0;
    await revealFindingSource(makeFinding(), { preserveFocus: true, preview: true });
    assert.strictEqual(shown.length, 1);
    assert.strictEqual(shown[0].uri.fsPath, '/tmp/Example.java');
    assert.strictEqual(shown[0].options.preserveFocus, true);
    assert.strictEqual(shown[0].options.preview, true);
  });

  it('does not open source when a preview request becomes stale', async () => {
    const shown = installDocumentCapture();
    const { revealFindingSource } = await import('../commands/navigation');
    const finding = makeFinding();

    await revealFindingSource(finding, {
      preserveFocus: true,
      preview: true,
      isCurrentRequest: () => false,
    });

    assert.deepStrictEqual(shown, []);
  });

  it('recovers a relative source on demand unless project lookup ruled it out', async () => {
    const { revealFindingSource } = await import('../commands/navigation');
    const opened: string[] = [];
    vscode.workspace.workspaceFolders = [{ name: 'app', uri: vscode.Uri.file('/app') }];
    vscode.workspace.fs.stat = async (uri) => {
      if (uri.fsPath === '/app/src/demo/Example.java') return { type: vscode.FileType.File };
      throw new Error('not found');
    };
    vscode.window.showTextDocument = async (uri) => {
      opened.push(uri.fsPath);
    };
    const realSourcePath = 'demo/Example.java';
    await revealFindingSource(makeFinding({ location: { realSourcePath } }));
    await revealFindingSource(
      makeFinding({ location: { realSourcePath, sourceResolution: 'unresolved' } }),
    );
    assert.deepStrictEqual(opened, ['/app/src/demo/Example.java']);
  });

  it('only reports lookup and editor failures for explicit navigation', async () => {
    const { revealFindingSource } = await import('../commands/navigation');
    const errors: string[] = [];
    const opened: string[] = [];
    vscode.window.showErrorMessage = async (message) => {
      errors.push(message);
      return undefined;
    };
    vscode.window.showTextDocument = async (uri) => {
      opened.push(uri.fsPath);
      throw new Error('File removed');
    };
    vscode.workspace.workspaceFolders = [{ name: 'app', uri: vscode.Uri.file('/app') }];
    let directPathChecks = 0;
    vscode.workspace.fs.stat = async (uri) => {
      if (uri.fsPath === '/app/demo/Example.java') directPathChecks++;
      throw new Error('not found');
    };
    const missing = makeFinding({ location: { realSourcePath: 'demo/Example.java' } });
    await revealFindingSource(missing, { preview: true });
    assert.strictEqual(directPathChecks, 1);
    assert.deepStrictEqual(errors, []);
    await revealFindingSource(missing);
    assert.deepStrictEqual(opened, []);
    assert.deepStrictEqual(errors, [
      'Cannot open file: Could not resolve path for demo/Example.java',
    ]);

    errors.length = 0;
    await revealFindingSource(makeFinding(), { preview: true });
    assert.deepStrictEqual(errors, []);
    await revealFindingSource(makeFinding());
    assert.deepStrictEqual(opened, ['/tmp/Example.java', '/tmp/Example.java']);
    assert.deepStrictEqual(errors, ['Failed to open file: File removed']);
  });

  it('reports missing source location without trying to open a file', async () => {
    const messages: string[] = [];
    vscode.window.showInformationMessage = async (message) => {
      messages.push(message);
      return undefined;
    };
    const { revealFindingSource } = await import('../commands/navigation');
    const finding = makeFinding({ location: {} });
    await revealFindingSource(finding, { preview: true });
    assert.deepStrictEqual(messages, []);
    await revealFindingSource(finding);
    assert.deepStrictEqual(messages, ['This SpotBugs finding has no source location.']);
  });
});

function installDocumentCapture(): ShownDocument[] {
  const shown: ShownDocument[] = [];
  vscode.window.showTextDocument = async (uri, options) => {
    shown.push({ uri, options: options as ShownDocument['options'] });
  };
  return shown;
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    patternId: 'NP_ALWAYS_NULL',
    type: 'NP_ALWAYS_NULL',
    abbrev: 'NP',
    message: 'Null pointer',
    location: {
      fullPath: '/tmp/Example.java',
      startLine: 10,
    },
    ...overrides,
  };
}
