// Independent whole-window check: a visible bounding box is not proof that
// its painted action is reachable. Sample the interior, not rounded corners.
export function sampleActionCoverage(element: Element) {
  const rect = element.getBoundingClientRect();
  const viewport = {
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  };
  const hitSamples = [0.25, 0.5, 0.75].map((fraction) => {
    const hit = document.elementFromPoint(
      rect.left + rect.width * fraction,
      rect.top + rect.height / 2,
    );
    return hit !== null && element.contains(hit);
  });
  return {
    box: {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    },
    viewport,
    hitSamples,
  };
}

export type ActionCoverage = ReturnType<typeof sampleActionCoverage>;

export function actionCoverageProblems({
  box,
  viewport,
  hitSamples,
}: ActionCoverage) {
  const problems: string[] = [];
  if (
    !Object.values(box).every(Number.isFinite) ||
    !Object.values(viewport).every(Number.isFinite) ||
    box.width <= 0 ||
    box.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    box.left < 0 ||
    box.top < 0 ||
    box.right > viewport.width ||
    box.bottom > viewport.height
  ) {
    problems.push("action outside viewport or empty");
  }
  if (hitSamples.length !== 3 || !hitSamples.every((hit) => hit === true)) {
    problems.push("action interior clipped or occluded");
  }
  return problems;
}
