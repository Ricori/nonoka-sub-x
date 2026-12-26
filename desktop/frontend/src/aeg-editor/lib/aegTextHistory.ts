type AegTextInput = {
  inputType: string;
  selectionStart: number;
  selectionEnd: number;
  editedAt: number;
  historyRevision: number;
};

const transactionTimeoutMs = 30_000;

const coalescibleInputTypes = new Set([
  "insertText",
  "deleteContentBackward",
  "deleteContentForward",
]);

/** Groups adjacent typing or deletion actions while keeping clipboard and selection edits independent. */
export class AegTextHistory {
  private previousInput: AegTextInput | null = null;
  private pendingInputType: string | null = null;
  private needsSnapshot = true;

  beforeInput(inputType: string, selectionStart: number, selectionEnd: number, now = Date.now(), historyRevision = 0) {
    const continuesPrevious = this.previousInput !== null
      && now - this.previousInput.editedAt < transactionTimeoutMs
      && this.previousInput.historyRevision === historyRevision
      && coalescibleInputTypes.has(inputType)
      && this.previousInput.inputType === inputType
      && selectionStart === selectionEnd
      && selectionStart === this.previousInput.selectionStart
      && selectionEnd === this.previousInput.selectionEnd;
    if (!continuesPrevious) this.needsSnapshot = true;
    this.pendingInputType = inputType;
  }

  recordEdit(recordSnapshot: () => void) {
    if (!this.needsSnapshot) return;
    recordSnapshot();
    this.needsSnapshot = false;
  }

  afterInput(selectionStart: number, selectionEnd: number, now = Date.now(), historyRevision = 0) {
    const inputType = this.pendingInputType;
    this.pendingInputType = null;
    this.previousInput = inputType && coalescibleInputTypes.has(inputType) && selectionStart === selectionEnd
      ? { inputType, selectionStart, selectionEnd, editedAt: now, historyRevision }
      : null;
  }

  reset() {
    this.previousInput = null;
    this.pendingInputType = null;
    this.needsSnapshot = true;
  }
}
