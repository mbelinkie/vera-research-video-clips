// Every control that is drawn but switched off because nobody has connected it
// yet is listed in composition.json with the open ticket that will (#734).
// A control that is off for a role, a missing file or a running save is not
// unfinished and does not belong there.
//   node scripts/unavailable-controls.mjs         the code and the list agree
//   node scripts/unavailable-controls.mjs --open  each ticket is still open
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const SOURCE = "apps/web/src";
const ISSUE =
  /^https:\/\/github\.com\/(mbelinkie\/(?:vera-research-video-clips|vera-script-to-timeline))\/issues\/([1-9]\d*)$/;
/** How the app says that something is not built. Add a new wording here. */
export const UNFINISHED =
  /coming later|not available yet|item type is not supported|configured outside this sheet|extraction retry is available|directly to add local files/iu;
/** The same words, but about something that is still loading. */
const NOT_A_CONTROL = [
  {
    file: "research-catalog.tsx",
    text: "The clip source is not available yet.",
  },
];

/** Lines the app shows to people that say something is not built. */
export function findUnfinished(files) {
  return files.flatMap(({ file, text }) =>
    text
      // Comments keep their line breaks, so line numbers stay right.
      .replace(/\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/.+/gu, ""))
      .split("\n")
      .map((line, index) => ({
        file,
        line: index + 1,
        text: line.replace(/^\s*\/\/.*|\s\/\/ .*$/u, "").trim(),
      }))
      .filter((found) => UNFINISHED.test(found.text)),
  );
}

export function readAppSource() {
  return readdirSync(path.join(root, SOURCE), { recursive: true })
    .map((file) => file.split(path.sep).join("/"))
    .filter(
      (file) =>
        /\.tsx?$/u.test(file) && !/\.(?:test|generated)\.tsx?$/u.test(file),
    )
    .sort()
    .map((file) => ({
      file,
      text: readFileSync(path.join(root, SOURCE, file), "utf8"),
    }));
}

/** What is wrong with the list, in words. Empty when it matches the code. */
export function unavailableProblems(manifest, files) {
  const problems = [];
  const areas = new Set(
    [...manifest.areas, ...(manifest.separateAreas ?? [])].map(({ id }) => id),
  );
  const ids = new Set();
  const sites = [];
  for (const entry of manifest.unavailableControls ?? []) {
    const { id, area, control, issue } = entry;
    if (!id || ids.has(id)) problems.push(`missing or repeated id: ${id}`);
    ids.add(id);
    if (!areas.has(area)) problems.push(`${id}: unknown area ${area}`);
    if (!control) problems.push(`${id}: no control named`);
    if (!ISSUE.test(issue ?? "")) problems.push(`${id}: no ticket`);
    if (!entry.sites?.length) problems.push(`${id}: no place in the code`);
    for (const site of entry.sites ?? []) sites.push({ id, ...site });
  }
  const found = findUnfinished(files);
  const at = (place, line) =>
    place.file === line.file && line.text.includes(place.text);
  for (const line of found)
    if (![...sites, ...NOT_A_CONTROL].some((place) => at(place, line)))
      problems.push(
        `${line.file}:${line.line} says a control is not built, but it is not in unavailableControls: ${line.text}`,
      );
  for (const site of sites)
    if (!found.some((line) => at(site, line)))
      problems.push(
        `${site.id}: ${site.file} no longer says "${site.text}"; remove or correct the entry`,
      );
  return problems;
}

const readIssue = (repository, number) =>
  JSON.parse(
    execFileSync("gh", ["api", `repos/${repository}/issues/${number}`], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    }),
  );

/** Entries whose ticket is closed or cannot be read. Neither is a pass. */
export function closedOwners(manifest, read = readIssue) {
  const states = new Map();
  return manifest.unavailableControls.flatMap(({ id, issue }) => {
    if (!states.has(issue)) {
      const [, repository, number] = ISSUE.exec(issue);
      try {
        states.set(issue, read(repository, number).state);
      } catch (error) {
        states.set(issue, `unreadable (${String(error).split("\n")[0]})`);
      }
    }
    const state = states.get(issue);
    return state === "open" ? [] : [`${id}: ${issue} is ${state}`];
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const manifest = JSON.parse(
    readFileSync(path.join(root, "design/fidelity/composition.json"), "utf8"),
  );
  const problems = unavailableProblems(manifest, readAppSource());
  if (process.argv.includes("--open")) problems.push(...closedOwners(manifest));
  assert.deepEqual(problems, []);
  console.log(
    `${manifest.unavailableControls.length} switched-off controls, each with a ticket`,
  );
}
