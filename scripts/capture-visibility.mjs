// Evaluated in the capture page. Measure text fragments so an inline or block
// explanation is checked line by line.
export function fullyVisible(node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const boxes = Array.from(range.getClientRects()).filter(
    ({ width, height }) => width && height,
  );
  const clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(ancestor);
    const rect = ancestor.getBoundingClientRect();
    const scale = ancestor.currentCSSZoom ?? 1;
    if (overflowX !== "visible") {
      const left = rect.left + ancestor.clientLeft * scale;
      clip.left = Math.max(clip.left, left);
      clip.right = Math.min(clip.right, left + ancestor.clientWidth * scale);
    }
    if (overflowY !== "visible") {
      const top = rect.top + ancestor.clientTop * scale;
      clip.top = Math.max(clip.top, top);
      clip.bottom = Math.min(clip.bottom, top + ancestor.clientHeight * scale);
    }
  }
  return (
    boxes.length > 0 &&
    boxes.every(
      (box) =>
        box.left >= clip.left &&
        box.top >= clip.top &&
        box.right <= clip.right &&
        box.bottom <= clip.bottom &&
        [1, box.width / 2, box.width - 1].every((x) =>
          node.contains(
            document.elementFromPoint(box.left + x, box.top + box.height / 2),
          ),
        ),
    )
  );
}
