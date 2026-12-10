import type { TranscriptionBatchItem } from "@research-video/contracts";

import {
  batchItemCancelDisabled,
  batchItemCancelLabel,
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
