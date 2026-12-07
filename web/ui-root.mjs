const operationEvent = 'desktools-operation';

export function requestOperation(component, type, payload = {}) {
  component.dispatchEvent(new CustomEvent(operationEvent, { bubbles: true, detail: { ...payload, type } }));
}

export function mountRoot(root, mediator) {
  root.addEventListener(operationEvent, event => {
    mediator.dispatch(event.detail);
  });
}

export function createMediator({ readState, runPrint, openOrganizer, returnFromOrganizer, openMerge,
  returnFromMerge, selectPage, editThumbnail, rotatePage, deletePage }) {
  function available(state) {
    return Boolean(state.documentId) && !state.markingRedaction && !state.busy && !state.modalOpen;
  }

  function canPrint(state) {
    return available(state) && state.canUseHost && !state.editingPages && !state.merging;
  }

  function showThumbnailActions(state) {
    return !state.editingPages && !state.merging && !state.markingRedaction && !state.selectingPages;
  }

  return {
    printPresentation: () => ({ disabled: !canPrint(readState()) }),
    workspacePresentation() {
      const state = readState();
      return {
        editDisabled: !available(state) || state.merging,
        editingPages: state.editingPages,
        mergeDisabled: !available(state) || state.merging,
      };
    },
    thumbnailPresentation(pageCount) {
      const state = readState();
      return {
        hidden: !showThumbnailActions(state),
        busy: state.busy,
        deleteDisabled: pageCount <= 1,
      };
    },
    dispatch(request) {
      const state = readState();
      if (!available(state)) return;
      switch (request.type) {
        case 'print':
          if (canPrint(state)) return runPrint(state.documentId);
          break;
        case 'toggle-organizer':
          if (state.editingPages) return returnFromOrganizer();
          if (!state.merging) return openOrganizer();
          break;
        case 'open-organizer':
          if (!state.editingPages && !state.merging) return openOrganizer();
          break;
        case 'return-organizer':
          if (state.editingPages) return returnFromOrganizer();
          break;
        case 'open-merge':
          if (!state.merging) return openMerge();
          break;
        case 'return-merge':
          if (state.merging) return returnFromMerge();
          break;
        case 'select-thumbnail':
          if (!state.merging && state.thumbnailPageIds.includes(request.pageId)) return selectPage(request.pageId);
          break;
        case 'view-thumbnail':
        case 'replace-thumbnail':
        case 'prepare-thumbnail-deletion':
          if (!state.merging && state.thumbnailPageIds.includes(request.pageId)) {
            return editThumbnail(request.type, request.pageId);
          }
          break;
        case 'rotate-thumbnail':
        case 'delete-thumbnail': {
          if (!showThumbnailActions(state) || !state.thumbnailPageIds.includes(request.pageId)) break;
          if (request.type === 'rotate-thumbnail' && (request.angle === -90 || request.angle === 90)) {
            return rotatePage(request.pageId, request.angle);
          }
          if (request.type === 'delete-thumbnail' && state.thumbnailPageIds.length > 1) {
            return deletePage(request.pageId);
          }
          break;
        }
      }
    },
  };
}
