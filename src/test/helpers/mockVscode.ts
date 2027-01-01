/* eslint-disable @typescript-eslint/naming-convention */
const Module = require('module') as {
  _load: (...args: unknown[]) => unknown;
};

type WorkspaceFolder = {
  name: string;
  uri: MockUri;
};

type Listener<T> = (event: T) => unknown;

class MockEventEmitter<T> {
  private listeners: Listener<T>[] = [];

  readonly event = (listener: Listener<T>) => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((candidate) => candidate !== listener);
      },
    };
  };

  fire(event: T): void {
    for (const listener of this.listeners.slice()) {
      listener(event);
    }
  }

  dispose(): void {
    this.listeners = [];
  }
}

class MockUri {
  public readonly scheme: string;
  public readonly fsPath: string;
  private readonly value: string;

  private constructor(value: string, scheme: string, fsPath: string) {
    this.value = value;
    this.scheme = scheme;
    this.fsPath = fsPath;
  }

  static parse(value: string): MockUri {
    const schemeMatch = /^([a-z0-9+.-]+):/i.exec(value);
    const scheme = schemeMatch?.[1]?.toLowerCase() ?? 'file';

    if (scheme === 'file') {
      const rawPath = decodeURIComponent(value.replace(/^file:\/\/\/?/, '/'));
      // Round-trip local project URIs through Uri.file(...).toString() on Windows.
      if (process.platform === 'win32' && /^\/[a-z]:\//i.test(rawPath)) {
        return new MockUri(value, scheme, rawPath.slice(1).replace(/\//g, '\\'));
      }
      return new MockUri(value, scheme, rawPath);
    }

    return new MockUri(value, scheme, value);
  }

  static file(fsPath: string): MockUri {
    const portablePath = fsPath.replace(/\\/g, '/');
    const encodedPath = encodeURI(portablePath.startsWith('/') ? portablePath : `/${portablePath}`);
    return new MockUri(`file://${encodedPath}`, 'file', fsPath);
  }

  static joinPath(base: MockUri, ...segments: string[]): MockUri {
    return MockUri.file([base.fsPath, ...segments].join('/')).with({ scheme: base.scheme });
  }

  with({ scheme }: { scheme: string }): MockUri {
    return new MockUri(this.value.replace(/^[^:]+:/, `${scheme}:`), scheme, this.fsPath);
  }

  toString(): string {
    return this.value;
  }
}

class MockRelativePattern {
  constructor(
    readonly baseUri: MockUri,
    readonly pattern: string,
  ) {}
}

class MockThemeIcon {
  constructor(public readonly id: string) {}
}

class MockPosition {
  constructor(
    public readonly line: number,
    public readonly character: number,
  ) {}
}

class MockRange {
  constructor(
    public readonly start: MockPosition,
    public readonly end: MockPosition,
  ) {}
}

class MockTreeItem {
  public description?: string;
  public tooltip?: string;
  public iconPath?: unknown;
  public contextValue?: string;
  public command?: unknown;

  constructor(
    public readonly label: string,
    public readonly collapsibleState?: number,
  ) {}
}

const MockTreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
};

const MockCodeActionKind = {
  QuickFix: {
    value: 'quickfix',
    contains: (kind: { value?: string } | undefined) => kind?.value === 'quickfix',
  },
};

const MockFileType = { File: 1, Directory: 2, SymbolicLink: 64 };

type VscodeMock = {
  FileType: typeof MockFileType;
  Uri: typeof MockUri;
  RelativePattern: typeof MockRelativePattern;
  EventEmitter: typeof MockEventEmitter;
  TreeItem: typeof MockTreeItem;
  TreeItemCollapsibleState: typeof MockTreeItemCollapsibleState;
  ThemeIcon: typeof MockThemeIcon;
  Position: typeof MockPosition;
  Range: typeof MockRange;
  workspace: {
    workspaceFolders: WorkspaceFolder[];
    workspaceFile?: MockUri;
    findFiles: (
      include: MockRelativePattern,
      exclude?: string,
      maxResults?: number,
      token?: import('vscode').CancellationToken,
    ) => Promise<MockUri[]>;
    textDocuments: unknown[];
    getConfiguration: (section?: string) => {
      get: <T>(key: string) => T | undefined;
    };
    getWorkspaceFolder: (uri: MockUri) => WorkspaceFolder | undefined;
    onDidChangeConfiguration: (
      listener: (event: { affectsConfiguration: (section: string) => boolean }) => unknown,
    ) => { dispose: () => void };
    onDidOpenTextDocument: (listener: (document: unknown) => unknown) => { dispose: () => void };
    onDidChangeTextDocument: (listener: (event: unknown) => unknown) => { dispose: () => void };
    onDidSaveTextDocument: (listener: (document: unknown) => unknown) => { dispose: () => void };
    createFileSystemWatcher: typeof import('vscode').workspace.createFileSystemWatcher;
    onDidCloseTextDocument: (listener: (document: unknown) => unknown) => { dispose: () => void };
    registerTextDocumentContentProvider: (
      scheme: string,
      provider: unknown,
    ) => { dispose: () => void };
    fs: {
      stat: (uri: MockUri) => Promise<unknown>;
      writeFile: (uri: MockUri, content: Uint8Array) => Promise<void>;
    };
  };
  window: {
    createOutputChannel: (name: string) => {
      appendLine: (value: string) => void;
      show: () => void;
    };
    createTreeView: (
      viewId: string,
      options: unknown,
    ) => {
      onDidChangeSelection: (listener: (event: { selection: unknown[] }) => unknown) => {
        dispose: () => void;
      };
      dispose: () => void;
    };
    createWebviewPanel: (
      viewType: string,
      title: string,
      showOptions: unknown,
      options?: unknown,
    ) => {
      title: string;
      webview: { html: string };
      reveal: (...args: unknown[]) => void;
      dispose: () => void;
      onDidDispose: (listener: () => unknown) => { dispose: () => void };
    };
    showTextDocument: (uri: MockUri, options?: unknown) => Promise<unknown>;
    showInformationMessage: (message: string) => Promise<string | undefined>;
    showWarningMessage: (message: string) => Promise<string | undefined>;
    showErrorMessage: (message: string) => Promise<string | undefined>;
    showInputBox: (options?: unknown) => Promise<string | undefined>;
    showOpenDialog: () => Promise<MockUri[] | undefined>;
    showSaveDialog: (options: { defaultUri?: MockUri }) => Promise<MockUri | undefined>;
    showQuickPick: <T>(items: T[] | PromiseLike<T[]>, options?: unknown) => Promise<T | undefined>;
    activeTextEditor?: { document: { uri: MockUri } };
    registerWebviewViewProvider: (
      viewId: string,
      provider: unknown,
      options?: unknown,
    ) => { dispose: () => void };
    withProgress: <T>(
      options: unknown,
      task: (
        progress: { report: (value: unknown) => void },
        token: { isCancellationRequested: boolean },
      ) => Promise<T>,
    ) => Promise<T>;
  };
  commands: {
    executeCommand: (...args: unknown[]) => Promise<unknown>;
    getCommands: (filterInternal?: boolean) => Promise<string[]>;
  };
  env: {
    clipboard: {
      writeText: (value: string) => Promise<void>;
    };
  };
  l10n: {
    t: (message: string, ...args: unknown[]) => string;
  };
  extensions: {
    getExtension: (id: string) => unknown;
  };
  CodeActionKind: typeof MockCodeActionKind;
  languages: {
    createDiagnosticCollection: (name: string) => {
      clear: () => void;
      delete: (uri: MockUri) => void;
      dispose: () => void;
      set: (uri: MockUri, diagnostics: unknown[]) => void;
    };
    registerCodeActionsProvider: (...args: unknown[]) => { dispose: () => void };
  };
  ProgressLocation: {
    Notification: number;
  };
  ViewColumn: {
    Beside: number;
  };
};

type TelemetryWrapperMock = {
  initializeFromJsonFile: (...args: unknown[]) => Promise<void>;
  instrumentOperation: <TArgs extends unknown[], TResult>(
    operationName: string,
    operation: (operationId: string, ...args: TArgs) => TResult,
  ) => (...args: TArgs) => TResult;
  instrumentOperationAsVsCodeCommand: (
    commandId: string,
    callback: (...args: unknown[]) => unknown,
  ) => { dispose: () => void };
  dispose: () => Promise<void>;
};

const originalLoad = Module._load;
let installed = false;
let currentMock = createVscodeMock();
const currentTelemetryWrapperMock = createTelemetryWrapperMock();

export function installVscodeMock(overrides: Partial<VscodeMock> = {}): VscodeMock {
  const nextMock = createVscodeMock(overrides);

  if (!installed) {
    currentMock = nextMock;
    Module._load = function patchedLoad(request: unknown, parent: unknown, isMain: unknown) {
      if (request === 'vscode') {
        return currentMock;
      }
      if (request === 'vscode-extension-telemetry-wrapper') {
        return currentTelemetryWrapperMock;
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    installed = true;
  } else {
    updateVscodeMock(currentMock, nextMock);
  }

  return currentMock;
}

export function resetVscodeMock(overrides: Partial<VscodeMock> = {}): VscodeMock {
  updateVscodeMock(currentMock, createVscodeMock(overrides));
  resetTelemetryWrapperMock();
  return currentMock;
}

export function resetTelemetryWrapperMock(
  overrides: Partial<TelemetryWrapperMock> = {},
): TelemetryWrapperMock {
  Object.assign(currentTelemetryWrapperMock, createTelemetryWrapperMock(overrides));
  return currentTelemetryWrapperMock;
}

function createTelemetryWrapperMock(
  overrides: Partial<TelemetryWrapperMock> = {},
): TelemetryWrapperMock {
  return {
    initializeFromJsonFile: overrides.initializeFromJsonFile ?? (async () => undefined),
    instrumentOperation:
      overrides.instrumentOperation ??
      (<TArgs extends unknown[], TResult>(
        _operationName: string,
        operation: (operationId: string, ...args: TArgs) => TResult,
      ) =>
        (...args: TArgs) =>
          operation('test-operation', ...args)),
    instrumentOperationAsVsCodeCommand:
      overrides.instrumentOperationAsVsCodeCommand ?? (() => ({ dispose: () => undefined })),
    dispose: overrides.dispose ?? (async () => undefined),
  };
}

function updateVscodeMock(target: VscodeMock, source: VscodeMock): void {
  Object.assign(target.workspace.fs, source.workspace.fs);
  target.workspace.findFiles = source.workspace.findFiles;
  target.workspace.workspaceFolders = source.workspace.workspaceFolders;
  target.workspace.workspaceFile = source.workspace.workspaceFile;
  target.workspace.textDocuments = source.workspace.textDocuments;
  target.workspace.getConfiguration = source.workspace.getConfiguration;
  target.workspace.getWorkspaceFolder = source.workspace.getWorkspaceFolder;
  target.workspace.onDidChangeConfiguration = source.workspace.onDidChangeConfiguration;
  target.workspace.onDidOpenTextDocument = source.workspace.onDidOpenTextDocument;
  target.workspace.onDidChangeTextDocument = source.workspace.onDidChangeTextDocument;
  target.workspace.onDidSaveTextDocument = source.workspace.onDidSaveTextDocument;
  target.workspace.createFileSystemWatcher = source.workspace.createFileSystemWatcher;
  target.workspace.onDidCloseTextDocument = source.workspace.onDidCloseTextDocument;
  target.workspace.registerTextDocumentContentProvider =
    source.workspace.registerTextDocumentContentProvider;
  Object.assign(target.window, source.window);
  Object.assign(target.commands, source.commands);
  Object.assign(target.env.clipboard, source.env.clipboard);
  target.l10n = source.l10n;
  Object.assign(target.extensions, source.extensions);
  target.CodeActionKind = source.CodeActionKind;
  Object.assign(target.languages, source.languages);
  target.ProgressLocation = source.ProgressLocation;
  target.ViewColumn = source.ViewColumn;
}

function workspacePath(uri: MockUri): string {
  const value = (uri.fsPath + '/').replace(/[\\/]+/g, '/');
  return process.platform === 'linux' ? value : value.toLowerCase();
}

function getWorkspaceFolder(uri: MockUri): WorkspaceFolder | undefined {
  const target = workspacePath(uri);
  return currentMock.workspace.workspaceFolders
    .filter(({ uri: root }) => root.scheme === uri.scheme && target.startsWith(workspacePath(root)))
    .sort((a, b) => workspacePath(b.uri).length - workspacePath(a.uri).length)[0];
}

function createVscodeMock(overrides: Partial<VscodeMock> = {}): VscodeMock {
  const workspace = {
    workspaceFolders: overrides.workspace?.workspaceFolders ?? [],
    workspaceFile: overrides.workspace?.workspaceFile,
    findFiles: overrides.workspace?.findFiles ?? (async () => []),
    textDocuments: overrides.workspace?.textDocuments ?? [],
    getConfiguration:
      overrides.workspace?.getConfiguration ??
      (() => ({
        get: () => undefined,
        inspect: () => undefined,
      })),
    getWorkspaceFolder: overrides.workspace?.getWorkspaceFolder ?? getWorkspaceFolder,
    onDidChangeConfiguration:
      overrides.workspace?.onDidChangeConfiguration ?? (() => ({ dispose: () => undefined })),
    onDidOpenTextDocument:
      overrides.workspace?.onDidOpenTextDocument ?? (() => ({ dispose: () => undefined })),
    onDidChangeTextDocument:
      overrides.workspace?.onDidChangeTextDocument ?? (() => ({ dispose: () => undefined })),
    onDidSaveTextDocument:
      overrides.workspace?.onDidSaveTextDocument ?? (() => ({ dispose: () => undefined })),
    createFileSystemWatcher:
      overrides.workspace?.createFileSystemWatcher ??
      (() => ({
        ignoreChangeEvents: false,
        ignoreCreateEvents: false,
        ignoreDeleteEvents: false,
        onDidChange: () => ({ dispose: () => undefined }),
        onDidCreate: () => ({ dispose: () => undefined }),
        onDidDelete: () => ({ dispose: () => undefined }),
        dispose: () => undefined,
      })),
    onDidCloseTextDocument:
      overrides.workspace?.onDidCloseTextDocument ?? (() => ({ dispose: () => undefined })),
    registerTextDocumentContentProvider:
      overrides.workspace?.registerTextDocumentContentProvider ??
      (() => ({ dispose: () => undefined })),
    fs: {
      stat: overrides.workspace?.fs?.stat ?? (async () => ({})),
      writeFile: overrides.workspace?.fs?.writeFile ?? (async () => undefined),
    },
  };

  const window = {
    createOutputChannel:
      overrides.window?.createOutputChannel ??
      (() => ({
        appendLine: () => undefined,
        show: () => undefined,
      })),
    createTreeView:
      overrides.window?.createTreeView ??
      (() => ({
        onDidChangeSelection: () => ({ dispose: () => undefined }),
        dispose: () => undefined,
      })),
    createWebviewPanel:
      overrides.window?.createWebviewPanel ??
      (() => ({
        title: '',
        webview: { html: '' },
        reveal: () => undefined,
        dispose: () => undefined,
        onDidDispose: () => ({ dispose: () => undefined }),
      })),
    showInformationMessage: overrides.window?.showInformationMessage ?? (async () => undefined),
    showWarningMessage: overrides.window?.showWarningMessage ?? (async () => undefined),
    showErrorMessage: overrides.window?.showErrorMessage ?? (async () => undefined),
    showInputBox: overrides.window?.showInputBox ?? (async () => undefined),
    showOpenDialog: overrides.window?.showOpenDialog ?? (async () => undefined),
    showSaveDialog: overrides.window?.showSaveDialog ?? (async () => undefined),
    showQuickPick: overrides.window?.showQuickPick ?? (async () => undefined),
    showTextDocument: overrides.window?.showTextDocument ?? (async () => undefined),
    activeTextEditor: overrides.window?.activeTextEditor,
    registerWebviewViewProvider:
      overrides.window?.registerWebviewViewProvider ?? (() => ({ dispose: () => undefined })),
    withProgress:
      overrides.window?.withProgress ??
      (async (_options, task) =>
        task(
          {
            report: () => undefined,
          },
          {
            isCancellationRequested: false,
          },
        )),
  };

  return {
    FileType: MockFileType,
    Uri: MockUri,
    RelativePattern: MockRelativePattern,
    EventEmitter: MockEventEmitter,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState: MockTreeItemCollapsibleState,
    ThemeIcon: MockThemeIcon,
    Position: MockPosition,
    Range: MockRange,
    workspace,
    window,
    commands: {
      executeCommand: overrides.commands?.executeCommand ?? (async () => undefined),
      getCommands: overrides.commands?.getCommands ?? (async () => []),
    },
    env: {
      clipboard: {
        writeText: overrides.env?.clipboard?.writeText ?? (async () => undefined),
      },
    },
    l10n: overrides.l10n ?? {
      t: formatL10nFallback,
    },
    extensions: {
      getExtension: overrides.extensions?.getExtension ?? (() => undefined),
    },
    CodeActionKind: overrides.CodeActionKind ?? MockCodeActionKind,
    languages: {
      createDiagnosticCollection:
        overrides.languages?.createDiagnosticCollection ??
        (() => ({
          clear: () => undefined,
          delete: () => undefined,
          dispose: () => undefined,
          set: () => undefined,
        })),
      registerCodeActionsProvider:
        overrides.languages?.registerCodeActionsProvider ?? (() => ({ dispose: () => undefined })),
    },
    ProgressLocation: overrides.ProgressLocation ?? {
      Notification: 15,
    },
    ViewColumn: overrides.ViewColumn ?? {
      Beside: 2,
    },
  };
}

function formatL10nFallback(message: string, ...args: unknown[]): string {
  return message.replace(/\{(\d+)\}/g, (placeholder, indexValue: string) => {
    const index = Number(indexValue);
    return index < args.length ? String(args[index]) : placeholder;
  });
}
