import * as assert from 'assert';
import * as path from 'path';
import type { Uri } from 'vscode';
import { installVscodeMock } from './helpers/mockVscode';

const vscode = installVscodeMock();
const { createSourceLookup, planFolderLookup } =
  require('../workspace/sourceLookupPolicy') as typeof import('../workspace/sourceLookupPolicy');

describe('source lookup policy', () => {
  const folder = (name: string) => vscode.Uri.file(path.join('/workspace', name)) as unknown as Uri;
  const workspaceFolder = folder('');

  it('restricts fallback for mapped sources without overriding an explicit lookup', () => {
    const roots = ['/workspace/src'];
    const project = { uri: workspaceFolder, scope: 'runtime' as const };
    for (const kind of ['source', 'compilation-unit'] as const) {
      const lookup = createSourceLookup(workspaceFolder, kind, roots, undefined);
      assert.deepStrictEqual(lookup.project, { fallback: 'unavailable' });
      assert.strictEqual(
        createSourceLookup(workspaceFolder, kind, roots, project).project,
        project,
      );
    }
    assert.strictEqual(
      createSourceLookup(workspaceFolder, 'artifact', roots, undefined).project,
      undefined,
    );
  });

  it('supplies diagnostic ownership for source selections', () => {
    const source = folder('module/src/main/java');
    const output = folder('module/target/classes');
    const plan = planFolderLookup(source, { kind: 'source', outputPath: output.fsPath });
    assert.strictEqual(plan.sourceFolder?.folder, source);
    assert.deepStrictEqual(
      plan.sourceFolder?.roots.filter((root) => root.canLink),
      [{ root: source.fsPath, canLink: true }],
    );
  });
});
