import assert from "node:assert/strict";
import { loadCoverage } from "./research-composition.mjs";

// Only audited screen-local files get a narrower scope. Shared styles, the
// app shell, data dependencies and unrecognized paths use the whole manifest.
const screenRules = [
  [
    ["sources", "sources-toolbar"],
    /^apps\/web\/src\/lifted\/sources-list(?:-hide-status)?\.generated\.(?:tsx|css)$/,
  ],
  [
    ["library-detail"],
    /^apps\/web\/src\/(?:library-detail-export\.(?:tsx|css)|library-web-export-panel\.tsx|lifted\/library-detail-export\.generated\.(?:tsx|css))$/,
  ],
  [
    ["source-video", "capture-tools"],
    /^apps\/web\/src\/(?:video-transport\.tsx|capture-frame-tools\.tsx|lifted\/(?:video-transport|capture-frame-tools)\.generated\.(?:tsx|css))$/,
  ],
  [
    ["add-source", "add-source-states"],
    /^apps\/web\/src\/(?:add-source-short-window\.css|lifted\/add-source-(?:link|web-file)\.generated\.(?:tsx|css))$/,
  ],
];

const nonvisualRules = [
  /^\.github\/workflows\//,
  /^infra\//,
  // These help files are loaded by the app and can change visible text.
  /^(?!help\/(?:pages|empty-screens)\/).+\.md$/,
  /^(?:apps|packages)\/[^/]+\/src\/.+\.test\.tsx?$/,
  /^scripts\/[^/]+\.test\.mjs$/,
  /^tests\/.+\.test\.(?:mjs|tsx?)$/,
  /^tests\/e2e\/.+\.spec\.ts$/,
];

function isRepoPath(path) {
  return (
    typeof path === "string" &&
    !/[\\\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

/** Every area ID a receipt can cover, in manifest order. */
export function allCompositionReviewAreas() {
  const { areas, separateAreas } = loadCoverage();
  return [...areas, ...separateAreas].map(({ id }) => id);
}

/**
 * Derive receipt area IDs in manifest order from a complete, independently
 * collected diff. changedFileCount is the expected number of file records,
 * before expanding renames, and must come from the caller's diff source.
 * Each record has a status and explicit oldPath and newPath fields. Use null
 * for the missing side of an addition or deletion, the same path for an
 * in-place modification, and both names for a rename or copy.
 * An empty result means no visual review is required. Pass IDs from `areas`
 * to the receipt verifier and use the capture listed in `separateAreas` for
 * each affected area in that group.
 */
export function requiredCompositionReviewAreas(input) {
  const { changedFileCount, files } = input ?? {};
  assert.ok(
    Array.isArray(files) &&
      Number.isSafeInteger(changedFileCount) &&
      files.length === changedFileCount,
    "Expected a complete changed-file list matching changedFileCount",
  );

  const oldPaths = new Set();
  const newPaths = new Set();
  const paths = new Set();
  for (const [index, file] of files.entries()) {
    const { status, oldPath, newPath } = file ?? {};
    const hasOld = isRepoPath(oldPath);
    const hasNew = isRepoPath(newPath);
    const distinctPaths = hasOld && hasNew && oldPath !== newPath;
    const valid =
      (status === "added" && oldPath === null && hasNew) ||
      (status === "deleted" && hasOld && newPath === null) ||
      (status === "modified" && hasOld && oldPath === newPath) ||
      ((status === "renamed" || status === "copied") && distinctPaths);
    assert.ok(valid, `Invalid changed-file record at index ${index}`);

    if (hasOld && status !== "copied") {
      assert.ok(!oldPaths.has(oldPath), `Duplicate old path: ${oldPath}`);
      oldPaths.add(oldPath);
    }
    if (hasNew) {
      assert.ok(!newPaths.has(newPath), `Duplicate new path: ${newPath}`);
      newPaths.add(newPath);
    }
    if (hasOld) paths.add(oldPath);
    if (hasNew) paths.add(newPath);
  }

  const allAreas = allCompositionReviewAreas();
  const required = new Set();
  for (const path of paths) {
    if (nonvisualRules.some((pattern) => pattern.test(path))) continue;
    const rule = screenRules.find(([, pattern]) => pattern.test(path));
    if (!rule) return allAreas;
    for (const id of rule[0]) {
      assert.ok(
        allAreas.includes(id),
        `Missing review area in composition.json: ${id}`,
      );
      required.add(id);
    }
  }
  return allAreas.filter((id) => required.has(id));
}

/**
 * Check that a receipt includes cases for every independently derived area,
 * including separate captures. This checks area presence only. Evidence
 * verification uses the corresponding report and capture for each area.
 */
export function compositionReviewCoverageFailures(input, receipt) {
  const required = requiredCompositionReviewAreas(input);
  const cases = Array.isArray(receipt?.cases) ? receipt.cases : [];
  const reviewedAreas = new Set(cases.map((review) => review?.area));
  return required
    .filter((id) => !reviewedAreas.has(id))
    .map((id) => `Missing receipt cases for affected area: ${id}`);
}
