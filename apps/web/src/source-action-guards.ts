/** Client-side admission; the catalog API remains authoritative. */
export function canChangeHidden(
  scope: {
    projectId: string;
    canHide: boolean;
    active: boolean;
    visible: boolean;
  },
  source: { projectId: string },
  busy: boolean,
): boolean {
  return (
    scope.canHide &&
    scope.active &&
    scope.visible &&
    source.projectId === scope.projectId &&
    !busy
  );
}

export function verifyHiddenReceipt<T extends { hidden?: boolean | undefined }>(
  saved: T,
  hidden: boolean,
): T {
  if ((saved.hidden === true) !== hidden) {
    throw new Error(
      "Source visibility response did not match the requested change.",
    );
  }
  return saved;
}

export function verifyDiscussionReceipt(
  expectedId: string,
  receipt: { id: string },
): void {
  if (receipt.id !== expectedId) {
    throw new Error("Comment response did not match the submitted reply.");
  }
}
