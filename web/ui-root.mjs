const operationEvent = 'desktools-operation';

export function requestOperation(component, type) {
  component.dispatchEvent(new CustomEvent(operationEvent, { bubbles: true, detail: { type } }));
}

export function mountRoot(root, mediator) {
  root.addEventListener(operationEvent, event => {
    mediator.dispatch(event.detail);
  });
}

export function createMediator({ readState, runPrint }) {
  function printTarget() {
    const { documentId, canUseHost, editingPages, merging, markingRedaction, busy, modalOpen } = readState();
    if (!canUseHost || editingPages || merging || markingRedaction || busy || modalOpen) return undefined;
    return documentId;
  }

  return {
    printPresentation: () => ({ disabled: printTarget() === undefined }),
    dispatch(request) {
      if (request.type !== 'print') return;
      const documentId = printTarget();
      if (documentId !== undefined) return runPrint(documentId);
    },
  };
}
