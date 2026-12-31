import * as assert from 'assert';
import * as path from 'path';
import { JavaLanguageServerCommands, SpotBugsLSCommands } from '../constants/commands';
import { AnalysisRunCoordinator } from '../orchestration/analysisRunCoordinator';
import { installVscodeMock, resetVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const { Uri: uri } = require('vscode') as typeof import('vscode');
const { importXmlReport } =
  require('../commands/importReport') as typeof import('../commands/importReport');
const { bindReportContext } =
  require('../commands/resultsExplorer') as typeof import('../commands/resultsExplorer');
const treeModule =
  require('../ui/spotbugsTreeDataProvider') as typeof import('../ui/spotbugsTreeDataProvider');
const clientProject = uri.file('/client/service');
const serverProject = uri.file('/server/service');
const report = vscode.Uri.file('/client/service/ci.xml');
const bug = { type: 'NP_ALWAYS_NULL', realSourcePath: 'demo/Broken.java' };
const response = JSON.stringify({
  results: [bug],
  warnings: [{ code: 'ANALYSIS_INCOMPLETE', message: 'Missing classes' }],
  reportSummary: { analyzedClassCount: 2 },
});

function chooseProject(root: string) {
  vscode.window.showQuickPick = async (items) =>
    (await items).find(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        'label' in item &&
        item.label === path.basename(root) &&
        'description' in item &&
        item.description === root,
    );
}

function captureErrors() {
  const errors: string[] = [];
  vscode.window.showErrorMessage = async (message) => {
    errors.push(message);
    return undefined;
  };
  return errors;
}

describe('XML report import', () => {
  beforeEach(() => {
    resetVscodeMock();
    vscode.window.showOpenDialog = async () => [report];
  });

  it('links only the chosen project and synchronizes the view until reset', async () => {
    const tree = new treeModule.SpotBugsTreeDataProvider();
    const coordinator = new AnalysisRunCoordinator();
    const previous = coordinator.begin();
    const view = { description: undefined as string | undefined };
    const binding = bindReportContext(tree, view);
    const contexts: unknown[][] = [];
    const source = path.resolve(serverProject.fsPath, 'src', bug.realSourcePath);
    const lookups: unknown[][] = [];
    chooseProject(serverProject.fsPath);
    vscode.commands.executeCommand = async (command, id, ...args) => {
      if (command === 'setContext') contexts.push([id, ...args]);
      if (id === SpotBugsLSCommands.IMPORT_XML_REPORT) {
        assert.strictEqual(args[0], report.fsPath);
        return response;
      }
      if (id === JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS) {
        return [clientProject.toString(), serverProject.toString()];
      }
      if (id === SpotBugsLSCommands.RESOLVE_PROJECT_SOURCES) {
        lookups.push(args.slice(0, 3));
        return JSON.stringify({ results: [{ [bug.realSourcePath]: source }] });
      }
    };

    await importXmlReport(tree, coordinator);
    assert.strictEqual(previous.isCurrent(), false);
    assert.deepStrictEqual(lookups, [
      [serverProject.toString(), JSON.stringify([bug.realSourcePath]), 'all'],
    ]);
    assert.strictEqual(tree.getAllFindings()[0].location.fullPath, source);
    assert.strictEqual(tree.getReportRuns()[0].summary?.analyzedClassCount, 2);
    assert.strictEqual(tree.getReportRuns()[0].analysisIncomplete, true);
    tree.setSearchQuery('absent');
    assert.strictEqual(view.description, 'Imported: ci.xml');
    tree.showInitialMessage();
    assert.strictEqual(view.description, undefined);
    assert.deepStrictEqual(contexts, [
      ['spotbugs.importedReport', true],
      ['spotbugs.importedReport', false],
    ]);
    binding.dispose();
  });

  it('opens the XML report without a source link when the selected project lookup fails', async () => {
    for (const { xml, expectedIncomplete } of [
      { xml: JSON.stringify({ results: [bug] }), expectedIncomplete: undefined },
      { xml: response, expectedIncomplete: true },
    ]) {
      const tree = new treeModule.SpotBugsTreeDataProvider();
      const errors = captureErrors();
      chooseProject(serverProject.fsPath);
      let lookups = 0;
      vscode.commands.executeCommand = async (_, id) => {
        if (id === SpotBugsLSCommands.IMPORT_XML_REPORT) return xml;
        if (id === JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS)
          return [serverProject.toString()];
        if (id === SpotBugsLSCommands.RESOLVE_PROJECT_SOURCES) {
          lookups++;
          throw new Error('Source lookup unavailable');
        }
      };

      await importXmlReport(tree, new AnalysisRunCoordinator());
      assert.strictEqual(lookups, 1);
      assert.deepStrictEqual(errors, []);
      assert.strictEqual(tree.getResultScope()?.kind, 'imported');
      const [finding] = tree.getAllFindings();
      assert.strictEqual(finding.location.realSourcePath, bug.realSourcePath);
      assert.strictEqual(finding.location.sourceResolution, 'unresolved');
      assert.strictEqual(tree.getReportRuns()[0].analysisIncomplete, expectedIncomplete);
    }
  });

  it('never guesses a source from the report directory, even with a single project', async () => {
    const tree = new treeModule.SpotBugsTreeDataProvider();
    const single = [clientProject.toString()];
    for (const { results, roots, discover } of [
      { results: [bug], roots: [], discover: true },
      { results: [bug], roots: single, discover: true },
      { results: [], roots: single, discover: false },
      { results: [{ type: bug.type, sourceFile: 'Broken.java' }], roots: single, discover: false },
    ]) {
      let picks = 0;
      const requests: unknown[] = [];
      vscode.window.showQuickPick = async (items) => {
        picks++;
        return (await items)[0];
      };
      vscode.commands.executeCommand = async (command, id) => {
        if (command === JavaLanguageServerCommands.EXECUTE_WORKSPACE_COMMAND) requests.push(id);
        if (id === SpotBugsLSCommands.IMPORT_XML_REPORT) return JSON.stringify({ results });
        if (id === JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS) return roots;
      };
      tree.showInitialMessage();
      await importXmlReport(tree, new AnalysisRunCoordinator());
      assert.strictEqual(picks, discover ? roots.length : 0);
      const expected = [SpotBugsLSCommands.IMPORT_XML_REPORT];
      if (discover) expected.push(JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS);
      assert.deepStrictEqual(requests, expected);
      assert.strictEqual(tree.getResultScope()?.kind, 'imported');
      assert.strictEqual(tree.getAllFindings().length, results.length);
      for (const finding of tree.getAllFindings()) {
        assert.strictEqual(finding.location.sourceResolution, 'unresolved');
      }
    }
  });

  it('does not call Java or report an error when the file picker is cancelled', async () => {
    const coordinator = new AnalysisRunCoordinator();
    const previous = coordinator.begin();
    const selection = coordinator.prepareProjectSelection();
    const calls: unknown[] = [];
    vscode.window.showOpenDialog = async () => undefined;
    vscode.commands.executeCommand = async (command) => {
      calls.push(command);
    };
    const errors = captureErrors();

    await importXmlReport(new treeModule.SpotBugsTreeDataProvider(), coordinator);
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(errors, []);
    assert.ok(previous.isCurrent());
    assert.ok(selection.canStart());
    selection.dispose();
  });

  it('does not replace a newer project picker or publish a late report after dismissal', async () => {
    for (const stage of ['discovery', 'read']) {
      const coordinator = new AnalysisRunCoordinator();
      const active = coordinator.begin();
      const tree = new treeModule.SpotBugsTreeDataProvider();
      let picks = 0;
      vscode.window.showQuickPick = async () => {
        picks++;
        return undefined;
      };
      vscode.commands.executeCommand = async (_, id) => {
        if (id === SpotBugsLSCommands.IMPORT_XML_REPORT) {
          if (stage === 'discovery') return response;
          coordinator.prepareProjectSelection().dispose();
          return JSON.stringify({ results: [] });
        }
        if (id === JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS) {
          coordinator.prepareProjectSelection();
          return [clientProject.toString()];
        }
      };

      await importXmlReport(tree, coordinator);
      assert.strictEqual(picks, 0, stage);
      assert.strictEqual(tree.getResultScope(), undefined, stage);
      assert.ok(active.isCurrent(), stage);
      coordinator.dispose();
    }
  });

  it('does not open the project picker after reset during project discovery', async () => {
    const coordinator = new AnalysisRunCoordinator();
    let discovered = false;
    let pickerOpened = false;
    vscode.commands.executeCommand = async (_, id) => {
      if (id === SpotBugsLSCommands.IMPORT_XML_REPORT) return response;
      if (id === JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS) {
        discovered = true;
        coordinator.invalidate();
        return [clientProject.toString()];
      }
    };
    vscode.window.showQuickPick = async () => {
      pickerOpened = true;
      return undefined;
    };

    await importXmlReport(new treeModule.SpotBugsTreeDataProvider(), coordinator);
    assert.ok(discovered);
    assert.strictEqual(pickerOpened, false);
  });

  it('ignores a late report read error after a newer analysis starts', async () => {
    const coordinator = new AnalysisRunCoordinator();
    const errors = captureErrors();
    let started = false;
    vscode.commands.executeCommand = async (_, id) => {
      if (id === SpotBugsLSCommands.IMPORT_XML_REPORT) {
        coordinator.begin();
        started = true;
        throw new Error('Late XML read failure');
      }
    };

    await importXmlReport(new treeModule.SpotBugsTreeDataProvider(), coordinator);
    assert.ok(started);
    assert.deepStrictEqual(errors, []);
  });

  it('keeps previous results and the running analysis on cancellation or command failure', async () => {
    const tree = new treeModule.SpotBugsTreeDataProvider();
    const coordinator = new AnalysisRunCoordinator();
    const previous = coordinator.begin();
    const original = { patternId: 'LOCAL', location: {} };
    tree.showWorkspaceResults(
      [{ projectUri: clientProject.toString(), findings: [original] }],
      [clientProject],
    );
    const errors = captureErrors();
    vscode.commands.executeCommand = async (_, id) =>
      id === SpotBugsLSCommands.IMPORT_XML_REPORT ? response : [clientProject.toString()];
    vscode.window.showQuickPick = async () => undefined;
    await importXmlReport(tree, coordinator);
    vscode.commands.executeCommand = async () =>
      JSON.stringify({
        results: [],
        errors: [{ code: 'INVALID_XML_REPORT', message: 'Invalid report' }],
      });
    await importXmlReport(tree, coordinator);
    vscode.commands.executeCommand = async () => undefined;
    await importXmlReport(tree, coordinator);
    vscode.commands.executeCommand = async () => 'not JSON';
    await importXmlReport(tree, coordinator);
    assert.strictEqual(errors.length, 3);
    assert.match(errors[0], /INVALID_XML_REPORT/);
    assert.match(errors[1], /No response from SpotBugs backend/);
    assert.match(errors[2], /Invalid response payload/);
    assert.ok(previous.isCurrent());
    assert.strictEqual(tree.getResultScope()?.kind, 'workspace');
    assert.strictEqual(tree.getAllFindings()[0], original);
  });

  it('does not publish a late lookup after reset, a newer analysis or progress cancellation', async () => {
    const tree = new treeModule.SpotBugsTreeDataProvider();
    for (const action of ['reset', 'analysis', 'cancel']) {
      const coordinator = new AnalysisRunCoordinator();
      const previous = coordinator.begin();
      const token = { isCancellationRequested: false };
      vscode.window.withProgress = async (_, task) => task({ report() {} }, token);
      chooseProject(clientProject.fsPath);
      let lookedUp = false;
      vscode.commands.executeCommand = async (_, id) => {
        if (id === SpotBugsLSCommands.IMPORT_XML_REPORT) return response;
        if (id === JavaLanguageServerCommands.GET_ALL_JAVA_PROJECTS) {
          return [clientProject.toString()];
        }
        if (id === SpotBugsLSCommands.RESOLVE_PROJECT_SOURCES) {
          lookedUp = true;
          if (action === 'reset') coordinator.invalidate();
          if (action === 'analysis') coordinator.begin();
          if (action === 'cancel') token.isCancellationRequested = true;
          return JSON.stringify({ results: [{}] });
        }
      };
      await importXmlReport(tree, coordinator);
      assert.ok(lookedUp);
      assert.strictEqual(previous.isCurrent(), action === 'cancel');
      assert.strictEqual(tree.getResultScope(), undefined);
    }
  });
});
