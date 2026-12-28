import * as assert from 'assert';
import { mapBugToFinding } from '../lsp/spotbugsMapper';

describe('spotbugsMapper', () => {
  it('maps detailHtml into the finding model', () => {
    const finding = mapBugToFinding({
      type: 'NP_ALWAYS_NULL',
      abbrev: 'NP',
      message: 'Null pointer',
      longMessage: 'Null value reaches sink',
      categoryDescription: 'Correctness',
      annotationMessages: ['Method Example.run()V', '', 7] as unknown as string[],
      detailHtml: '<p>Local detail.</p>',
      longDescription: 'Plain text detail',
      helpUri: 'https://example.test/rule',
      startLine: 3,
      endLine: 4,
      locationOrigin: 'primaryClass',
      fullPath: '/tmp/Example.java',
    });

    assert.strictEqual(finding.detailHtml, '<p>Local detail.</p>');
    assert.strictEqual(finding.longMessage, 'Null value reaches sink');
    assert.strictEqual(finding.categoryDescription, 'Correctness');
    assert.deepStrictEqual(finding.annotationMessages, ['Method Example.run()V']);
    assert.strictEqual(finding.longDescription, 'Plain text detail');
    assert.strictEqual(finding.helpUri, 'https://example.test/rule');
    assert.strictEqual(finding.location.fullPath, '/tmp/Example.java');
    assert.strictEqual(finding.location.locationOrigin, 'primaryClass');
  });

  it('preserves the method owner independently of the primary class', () => {
    const finding = mapBugToFinding({
      className: 'demo.Example',
      methodClassName: 'demo.Other$Nested',
      methodName: 'run',
      methodSignature: '(I)V',
    });

    assert.strictEqual(finding.className, 'demo.Example');
    assert.strictEqual(finding.methodClassName, 'demo.Other$Nested');
    assert.strictEqual(finding.methodName, 'run');
    assert.strictEqual(finding.methodSignature, '(I)V');
    assert.strictEqual(mapBugToFinding({ className: 'demo.Example' }).methodClassName, undefined);
  });

  it('keeps JAR method provenance out of the displayed finding', () => {
    const bug = {
      className: 'q.Broken',
      methodClassName: 'q.Broken',
      methodName: 'bugHere',
      realSourcePath: 'q/Broken.java',
      startLine: 5,
      locationOrigin: 'directSourceLine',
    };
    assert.deepStrictEqual(
      mapBugToFinding({ ...bug, jarMethodLocation: true }),
      mapBugToFinding(bug),
    );
  });

  it('drops unsupported source location origins', () => {
    const finding = mapBugToFinding({ locationOrigin: 'futureOrigin' });

    assert.strictEqual(finding.location.locationOrigin, undefined);
  });

  it('preserves full SpotBugs type while deriving patternId from abbrev', () => {
    const finding = mapBugToFinding({
      type: 'SQL_INJECTION',
      abbrev: 'SQL',
      message: 'SQL injection risk',
    });

    assert.strictEqual(finding.type, 'SQL_INJECTION');
    assert.strictEqual(finding.patternId, 'SQL');
  });
});
