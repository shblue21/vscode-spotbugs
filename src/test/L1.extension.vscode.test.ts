import * as assert from 'assert';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { JavaLanguageServerCommands, SpotBugsCommands } from '../constants/commands';
import { Config } from '../core/config';

describe('Extension activation', () => {
  const disposables: vscode.Disposable[] = [];
  let tempDir: string | undefined;

  afterEach(async () => {
    for (const disposable of disposables.splice(0)) disposable.dispose();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it('registers SpotBugs commands', async () => {
    const extensionId = 'shblue21.vscode-spotbugs';
    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension, `Extension ${extensionId} not found`);

    await extension!.activate();
    const registered = await vscode.commands.getCommands(true);

    const expected = [
      SpotBugsCommands.ANALYZE_SOURCE,
      SpotBugsCommands.ANALYZE_ARTIFACTS,
      SpotBugsCommands.ANALYZE_PROJECT,
      SpotBugsCommands.IMPORT_XML_REPORT,
      SpotBugsCommands.INSPECT_ANALYSIS_ENVIRONMENT,
      SpotBugsCommands.ANALYZE_WORKSPACE,
      SpotBugsCommands.REVEAL_FINDING_SOURCE,
      SpotBugsCommands.OPEN_FINDING_DETAILS,
      SpotBugsCommands.SUPPRESS_FINDINGS,
      SpotBugsCommands.SUPPRESS_WITH_ANNOTATION,
      SpotBugsCommands.CREATE_BASELINE,
      SpotBugsCommands.FILTER_RESULTS,
      SpotBugsCommands.EXPORT_SARIF,
      SpotBugsCommands.EXPORT_HTML,
      SpotBugsCommands.RESET_RESULTS,
      SpotBugsCommands.SEARCH_RESULTS,
      SpotBugsCommands.CLEAR_SEARCH,
      SpotBugsCommands.GROUP_RESULTS_BY,
      SpotBugsCommands.SORT_RESULTS_BY,
      SpotBugsCommands.OPEN_SETTINGS,
      SpotBugsCommands.IMPORT_ECLIPSE_SETTINGS,
      SpotBugsCommands.REFRESH_PLUGIN_INVENTORY,
      SpotBugsCommands.ADD_PLUGIN_JARS,
      SpotBugsCommands.REMOVE_PLUGIN_JAR,
      SpotBugsCommands.ENABLE_PLUGIN,
      SpotBugsCommands.DISABLE_PLUGIN,
      SpotBugsCommands.CONFIGURE_DETECTORS,
      SpotBugsCommands.ADD_FILTER_FILES,
      SpotBugsCommands.REMOVE_FILTER_FILE,
    ];

    for (const cmd of expected) {
      assert.ok(registered.includes(cmd), `Missing command: ${cmd}`);
    }

    assert.ok(
      !registered.includes('spotbugs.migratePluginSettings'),
      'Removed migration command should not be registered',
    );

    assert.ok(
      !registered.includes('spotbugs.openBugLocation'),
      'Legacy command should not be registered: spotbugs.openBugLocation',
    );
  });

  it('refreshes the same read-only environment report for a project', async () => {
    const extension = vscode.extensions.getExtension('shblue21.vscode-spotbugs')!;
    await extension.activate();
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'spotbugs-environment-'));
    const root = vscode.Uri.file(tempDir);
    await writeFile(path.join(tempDir, 'README.md'), '');
    const filter = path.join(tempDir, 'include.xml');
    const plugin = path.join(tempDir, 'plugin.jar');
    const getSettings = Config.prototype.getAnalysisSettings;
    disposables.push(
      new vscode.Disposable(() => {
        Config.prototype.getAnalysisSettings = getSettings;
      }),
    );
    Config.prototype.getAnalysisSettings = () => ({
      effort: 'default',
      includeFilterPaths: [filter],
      plugins: [{ path: plugin, detectors: {} }],
    });
    let classpathAvailable = false;
    const stub = vscode.commands.registerCommand(
      JavaLanguageServerCommands.EXECUTE_WORKSPACE_COMMAND,
      (command: string) => {
        if (command === JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS) return [root.toString()];
        if (command === JavaLanguageServerCommands.GET_CLASSPATHS && classpathAvailable) {
          return { projectRoot: root.toString(), classpaths: [], modulepaths: [] };
        }
      },
    );
    disposables.push(stub);

    await vscode.window.showTextDocument(vscode.Uri.joinPath(root, 'README.md'));
    await vscode.commands.executeCommand(SpotBugsCommands.INSPECT_ANALYSIS_ENVIRONMENT);
    const report = vscode.window.activeTextEditor?.document;
    assert.ok(report && report.uri.scheme === 'spotbugs-environment');
    assert.ok(report.getText().includes(root.fsPath));
    assert.strictEqual(report.isDirty, false);
    assert.match(report.getText(), /JAVA_LS_NO_RESULT/);
    assert.match(report.getText(), /CFG_FILTER_NOT_FOUND/);
    assert.match(report.getText(), /CFG_PLUGIN_NOT_FOUND/);

    await writeFile(filter, '<FindBugsFilter/>');
    await writeFile(plugin, '');
    classpathAvailable = true;
    const refreshed = new Promise<void>((resolve) => {
      vscode.workspace.onDidChangeTextDocument(
        ({ document }) => {
          if (
            document === report &&
            document.getText().includes('JAVA_LS_EMPTY_RUNTIME_CLASSPATH')
          ) {
            resolve();
          }
        },
        undefined,
        disposables,
      );
    });
    await vscode.commands.executeCommand(SpotBugsCommands.INSPECT_ANALYSIS_ENVIRONMENT);
    await refreshed;
    assert.strictEqual(vscode.window.activeTextEditor?.document, report);
    assert.doesNotMatch(report.getText(), /JAVA_LS_NO_RESULT/);
    assert.doesNotMatch(report.getText(), /CFG_FILTER_NOT_FOUND|CFG_PLUGIN_NOT_FOUND/);
    assert.strictEqual(report.isDirty, false);
  });
});
