import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediator, mountRoot, requestOperation } from '../web/ui-root.mjs';

test('print requests use the active document and existing operation lock', async () => {
  const state = { canUseHost: true, documentId: 'document-a' };
  const calls = [];
  let release;
  const mediator = createMediator({
    readState: () => state,
    async runPrint(id) {
      calls.push(id);
      state.busy = true;
      await new Promise(resolve => { release = resolve; });
      state.busy = false;
    },
  });
  const root = new EventTarget();
  mountRoot(root, mediator);
  requestOperation(root, 'print');
  assert.deepEqual(calls, ['document-a']);
  assert.equal(mediator.printPresentation().disabled, true);
  state.documentId = 'document-b';
  requestOperation(root, 'print');
  assert.deepEqual(calls, ['document-a']);
  release();
  await Promise.resolve();
  assert.equal(mediator.printPresentation().disabled, false);
  requestOperation(root, 'print');
  assert.deepEqual(calls, ['document-a', 'document-b']);
  release();
});

test('unavailable print states disable the menu and reject dispatch', () => {
  for (const overrides of [
    { documentId: undefined }, { canUseHost: false }, { editingPages: true },
    { merging: true }, { markingRedaction: true }, { modalOpen: true },
  ]) {
    const mediator = createMediator({
      readState: () => ({ canUseHost: true, documentId: 'document-a', ...overrides }),
      runPrint() { assert.fail('Print ran in a blocked state'); },
    });
    assert.equal(mediator.printPresentation().disabled, true);
    mediator.dispatch({ type: 'print' });
  }
});
