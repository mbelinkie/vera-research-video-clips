import type { TranscriptionBatchItem } from "@research-video/contracts";

import {
  batchItemCancelDisabled,
  batchItemCancelLabel,
  batchItemCancelVisible,
} from "./batch-item-cancel.ts";

export function BatchItemCancelButton({
  item,
  busy,
  onCancel,
}: {
  item: TranscriptionBatchItem;
  busy: boolean;
  onCancel(item: TranscriptionBatchItem): void;
}) {
  if (!batchItemCancelVisible(item.state)) return null;
  return (
    <button
      type="button"
      className="danger-action"
      disabled={batchItemCancelDisabled(item.state, busy)}
      onClick={() => onCancel(item)}
    >
      {batchItemCancelLabel(item.state)}
    </button>
  );
}
