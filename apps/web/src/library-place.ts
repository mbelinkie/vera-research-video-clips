/** Where the open item is in the whole Library list, not only in the page
 * loaded: its place, how many items there are, and the items beside it. */
export type LibraryPlace = {
  /** From 0; -1 when the item is not in the list shown. */
  index: number;
  /** Unknown until the whole list's order has been read. */
  count?: number | undefined;
  previous?: string | undefined;
  next?: string | undefined;
};

export function libraryPlace(
  id: string,
  rows: readonly { id: string }[] | undefined,
  /** How many items come before the loaded page. */
  offset: number,
  /** Every item the current filters match, in the current sort. */
  order: readonly string[] | undefined,
): LibraryPlace {
  const row = rows?.findIndex((item) => item.id === id) ?? -1;
  const at = order?.indexOf(id) ?? -1;
  const index = row < 0 ? at : offset + row;
  return {
    index,
    count: order && Math.max(order.length, index + 1),
    // The page is what the reader sees, so it decides within itself. Past its
    // ends the neighbour is found by identity: a count from the top would
    // skip or repeat an item once something above has come or gone.
    previous: rows?.[row - 1]?.id ?? order?.[at - 1],
    next:
      (row < 0 ? undefined : rows?.[row + 1]?.id) ??
      (at < 0 ? undefined : order?.[at + 1]),
  };
}
