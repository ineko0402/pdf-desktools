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
  returnFromMerge, selectPage, editThumbnail, rotatePage, deletePage, saveDocument, saveAsDocument, writeStamp, scanDocument }) {
  function available(state) {
    return Boolean(state.documentId) && !state.markingRedaction && !state.busy && !state.modalOpen;
  }

  function canPrint(state) {
    return available(state) && state.canUseHost && !state.editingPages && !state.merging;
  }

  function canWrite(state) {
    return available(state) && !state.editingPages && !state.merging && !state.continuousReading;
  }

  function canDeskew(state) {
    return available(state) && !state.editingPages && !state.merging;
  }

  function canRepair(state) {
    return canDeskew(state) && state.canUseHost && state.isPdf;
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
    documentPresentation() {
      const state = readState();
      const writing = canWrite(state);
      return {
        saveDisabled: !available(state) || state.merging,
        writeDisabled: !writing,
        changeStampDisabled: !writing || !state.selectedStampId,
        stackDisabled: !writing || !state.selectedStampId || state.stampCount < 2,
        deskewDisabled: !canDeskew(state),
        repairDisabled: !canRepair(state),
      };
    },
    dispatch(request) {
      const state = readState();
      if (!available(state)) return;
      switch (request.type) {
        case 'print':
          if (canPrint(state)) return runPrint(state.documentId);
          break;
        case 'save-document':
          if (!state.merging) return saveDocument(state.documentId);
          break;
        case 'save-as-document':
          if (!state.merging) return saveAsDocument(state.documentId);
          break;
        case 'start-stamp':
        case 'apply-stamp-preset':
          if (canWrite(state)) return writeStamp(request.type, request);
          break;
        case 'place-stamp':
        case 'edit-stamp':
        case 'remove-stamp':
        case 'move-stamp':
        case 'stack-stamp':
          if (!canWrite(state) || request.pageId !== state.pageId) break;
          if (request.type === 'place-stamp') {
            if (state.placingStamp && !state.deskewOpen) return writeStamp(request.type, request);
          } else if (state.stampIds.includes(request.stampId)) {
            if (request.type === 'move-stamp' && state.deskewOpen) break;
            if (request.type === 'stack-stamp' && state.stampCount < 2) break;
            return writeStamp(request.type, request);
          }
          break;
        case 'toggle-deskew':
        case 'close-deskew':
        case 'apply-deskew':
          if (canDeskew(state) && (request.type === 'toggle-deskew' || state.deskewOpen)) {
            return scanDocument(request.type, state.documentId);
          }
          break;
        case 'repair-document':
          if (canRepair(state)) return scanDocument(request.type, state.documentId);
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
