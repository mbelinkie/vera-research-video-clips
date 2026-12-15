import type { LiftedSourceHideStatusProps } from "./source-hide-status.generated.tsx";

/** Bind the r14 acknowledgement to the catalog's confirmed note and Undo. */
export function liftedSourceHideStatusValues(state: {
  note: string;
  canUndo: boolean;
  onUndo: () => void;
}): LiftedSourceHideStatusProps {
  const hasNote = Boolean(state.note);
  return {
    hasNote,
    note: state.note,
    hasUndo: hasNote && state.canUndo,
    undoHide: state.onUndo,
  };
}
