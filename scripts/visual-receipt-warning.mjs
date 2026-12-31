// Warns on a pull request that changes a screen until someone other than its
// author has recorded looking at it (#798). It never blocks: no status, no
// required check. Everything read from GitHub is untrusted. Only area names
// from composition.json and the commit SHA are written back.
import { fileURLToPath } from "node:url";
import {
  allCompositionReviewAreas,
  requiredCompositionReviewAreas,
} from "./composition-review-scope.mjs";
import { gh } from "./issue-policy.mjs";
import { reviewerFailures } from "./research-composition.mjs";

export const RECEIPT_MARKER = "<!-- vera-visual-receipt -->";
export const WARNING_MARKER = "<!-- vera-visual-review-warning -->";

// This repository is public, so anyone can comment on it.
const trustedAssociations = ["OWNER", "MEMBER", "COLLABORATOR"];

function parseReceipt(body) {
  const match =
    /^<!-- vera-visual-receipt -->\s*\n```json\r?\n([\s\S]+?)\r?\n```\s*$/.exec(
      body ?? "",
    );
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

/** The areas one comment records as passed by someone other than the author. */
function reviewedAreas(comment, prAuthor, headSha) {
  if (!trustedAssociations.includes(comment.author_association)) return [];
  const receipt = parseReceipt(comment.body);
  // The account that posted the comment is the identity. The name inside the
  // receipt only has to agree with it.
  if (
    receipt?.sha !== headSha ||
    reviewerFailures(receipt, prAuthor).length ||
    receipt.reviewer.toLowerCase() !== comment.user?.login?.toLowerCase() ||
    !Array.isArray(receipt.cases)
  )
    return [];
  return receipt.cases
    .filter((review) => review?.visual === "PASS")
    .map((review) => review.area);
}

function changedFile({ status, filename, previous_filename: previous }) {
  if (status === "added") return { status, oldPath: null, newPath: filename };
  if (status === "removed")
    return { status: "deleted", oldPath: filename, newPath: null };
  if (status === "modified" || status === "changed")
    return { status: "modified", oldPath: filename, newPath: filename };
  return { status, oldPath: previous, newPath: filename };
}

function affectedAreas(pull, files) {
  try {
    return requiredCompositionReviewAreas({
      changedFileCount: pull.changed_files,
      files: files.map(changedFile),
    });
  } catch {
    // GitHub lists at most 3,000 files. When unsure, ask about every area.
    console.log("Could not classify every changed file; using every area.");
    return allCompositionReviewAreas();
  }
}

function warningBody(repository, areas, headSha) {
  return `${WARNING_MARKER}
**Nobody but the author has recorded looking at this screen change**

Not yet looked at: ${areas.map((area) => `\`${area}\``).join(", ")}.

This is a reminder and does not block the merge. To clear it, look at the pictures for \`${headSha}\` and post a receipt from a GitHub account other than the author's: [how to](https://github.com/${repository}/blob/main/design/fidelity/composition-review.md#recording-that-you-looked).`;
}

/**
 * Adds, updates or removes the one warning comment on a pull request. Returns
 * whether it changed anything.
 */
export function reconcileVisualReceipt(api, repository, number) {
  const root = `repos/${repository}`;
  const pull = api("GET", `${root}/pulls/${number}`);
  if (pull.state !== "open" || pull.head.repo?.full_name !== repository)
    return false;

  const files = api(
    "GET",
    `${root}/pulls/${number}/files?per_page=100`,
    undefined,
    true,
  );
  const comments = api(
    "GET",
    `${root}/issues/${number}/comments?per_page=100`,
    undefined,
    true,
  );
  const reviewed = new Set(
    comments.flatMap((comment) =>
      reviewedAreas(comment, pull.user.login, pull.head.sha),
    ),
  );
  const missing = affectedAreas(pull, files).filter((id) => !reviewed.has(id));
  const [existing, ...duplicates] = comments.filter(
    ({ user, body }) =>
      user?.login === "github-actions[bot]" &&
      body?.startsWith(`${WARNING_MARKER}\n`),
  );
  const commentPath = ({ id }) => `${root}/issues/comments/${id}`;
  for (const duplicate of duplicates) api("DELETE", commentPath(duplicate));
  const body = missing.length
    ? warningBody(repository, missing, pull.head.sha)
    : null;
  if (body === (existing?.body ?? null)) return duplicates.length > 0;
  if (!body) api("DELETE", commentPath(existing));
  else if (existing) api("PATCH", commentPath(existing), { body });
  else api("POST", `${root}/issues/${number}/comments`, { body });
  return true;
}

/**
 * A push and a receipt can be handled at the same time by two runs. Look again
 * after each write, so the last one to finish leaves the right answer.
 */
export function settleVisualReceipt(api, repository, number) {
  for (let pass = 0; pass < 3; pass += 1)
    if (!reconcileVisualReceipt(api, repository, number)) return;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY, PR_NUMBER } = process.env;
  if (!/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPOSITORY ?? ""))
    throw new Error("Expected a GitHub repository");
  if (!/^[1-9]\d*$/.test(PR_NUMBER ?? ""))
    throw new Error("Expected a pull request number");
  settleVisualReceipt(gh, GITHUB_REPOSITORY, Number(PR_NUMBER));
}
