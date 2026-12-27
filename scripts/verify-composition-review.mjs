// For affected UI work, run after CI has uploaded the actual whole-window
// evidence. Nothing calls this yet: #798 owns where it is enforced. Never treat
// a code-review waiver
// or geometry pass as a visual receipt.
import { readFileSync } from "node:fs";
import { loadCoverage, reviewFailures } from "./research-composition.mjs";

const [sha, reportPath, receiptPath, authorFlag, prAuthor, ...args] =
  process.argv.slice(2);
let merge;
if (args[0] === "--merge-checkout") {
  const [, checkoutSha, baseSha] = args.splice(0, 3);
  merge = { checkoutSha, baseSha };
}
const affected = args;
if (
  !sha ||
  !reportPath ||
  !receiptPath ||
  authorFlag !== "--pr-author" ||
  !prAuthor ||
  !affected.length
) {
  console.error(
    "usage: verify-composition-review.mjs HEAD_SHA REPORT RECEIPT --pr-author LOGIN [--merge-checkout CHECKOUT_SHA BASE_SHA] AREA...",
  );
  process.exit(1);
}
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const errors = reviewFailures(
  loadCoverage(),
  json(reportPath),
  affected,
  json(receiptPath),
  sha,
  prAuthor,
  merge,
);
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log(
    "Composition review receipt covers the affected areas at the pinned SHA.",
  );
}
