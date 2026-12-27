/** Check the edge moved by one keypress and the three edges it should anchor. */
export function movedCropEdge(before, after, edge) {
  const inward = edge === "left" || edge === "top" ? 1 : -1;
  const epsilon = 1e-6;
  return (
    (after[edge] - before[edge]) * inward > epsilon &&
    Object.keys(before).every(
      (key) => key === edge || Math.abs(after[key] - before[key]) < epsilon,
    )
  );
}
