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

test('workspace requests follow the active mode and ignore requests during a modal operation', () => {
  const state = { documentId: 'doc', editingPages: false, merging: false };
  const calls = [];
  const mediator = createMediator({
    readState: () => state,
    openOrganizer() { state.editingPages = true; calls.push('edit'); },
    returnFromOrganizer() { state.editingPages = false; calls.push('reader'); },
    openMerge() { state.merging = true; calls.push('merge'); },
    returnFromMerge() { state.merging = false; calls.push('reader'); },
  });
  mediator.dispatch({ type: 'toggle-organizer' });
  assert.equal(mediator.workspacePresentation().editingPages, true);
  state.modalOpen = true;
  mediator.dispatch({ type: 'return-organizer' });
  state.modalOpen = false;
  mediator.dispatch({ type: 'toggle-organizer' });
  mediator.dispatch({ type: 'open-merge' });
  mediator.dispatch({ type: 'open-organizer' });
  assert.equal(mediator.workspacePresentation().editDisabled, true);
  mediator.dispatch({ type: 'return-merge' });
  assert.deepEqual(calls, ['edit', 'reader', 'merge', 'reader']);
});

test('thumbnail requests require a visible page and protect the last page from deletion', () => {
  const state = { documentId: 'doc', thumbnailPageIds: ['page-1', 'page-2'] };
  const calls = [];
  const mediator = createMediator({
    readState: () => state,
    selectPage: id => calls.push(['select', id]),
    rotatePage: (id, angle) => calls.push(['rotate', id, angle]),
    deletePage: id => calls.push(['delete', id]),
  });
  mediator.dispatch({ type: 'select-thumbnail', pageId: 'page-2' });
  mediator.dispatch({ type: 'rotate-thumbnail', pageId: 'page-2', angle: -90 });
  mediator.dispatch({ type: 'rotate-thumbnail', pageId: 'page-other', angle: 90 });
  mediator.dispatch({ type: 'rotate-thumbnail', pageId: 'page-2', angle: 180 });
  state.selectingPages = true;
  mediator.dispatch({ type: 'delete-thumbnail', pageId: 'page-2' });
  state.selectingPages = false;
  mediator.dispatch({ type: 'delete-thumbnail', pageId: 'page-2' });
  state.thumbnailPageIds = ['page-1'];
  assert.equal(mediator.thumbnailPresentation(1).deleteDisabled, true);
  mediator.dispatch({ type: 'delete-thumbnail', pageId: 'page-1' });
  assert.deepEqual(calls, [['select', 'page-2'], ['rotate', 'page-2', -90], ['delete', 'page-2']]);
});
