import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findText } from '../web/search.mjs';

test('search maps normalized Japanese and multiple matches back to PDF text spans', () => {
  const items = [
    { str: 'ＦＡＸ ＦＡＸ' },
    { str: '', hasEOL: true },
    { str: 'か\u3099' },
    { str: '確認' },
  ];
  assert.deepEqual(findText(items, 'fax'), [
    { start: { span: 0, start: 0, end: 1 }, end: { span: 0, start: 2, end: 3 } },
    { start: { span: 0, start: 4, end: 5 }, end: { span: 0, start: 6, end: 7 } },
  ]);
  assert.deepEqual(findText(items, 'FAX が確認'), [
    { start: { span: 0, start: 4, end: 5 }, end: { span: 3, start: 1, end: 2 } },
  ]);
});
