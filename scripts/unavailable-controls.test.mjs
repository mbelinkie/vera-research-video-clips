import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCoverage } from "./research-composition.mjs";
import {
  closedOwners,
  findUnfinished,
  readAppSource,
  unavailableProblems,
} from "./unavailable-controls.mjs";

const manifest = loadCoverage();
const files = readAppSource();

test("every switched-off control in the app is listed with a ticket", () => {
  assert.deepEqual(unavailableProblems(manifest, files), []);
});

test("a new switched-off control fails until it is listed", () => {
  const added = [
    ...files,
    { file: "new-panel.tsx", text: '<button title="Coming later">Go</button>' },
  ];
  assert.match(
    unavailableProblems(manifest, added).join("\n"),
    /new-panel\.tsx:1 says a control is not built/u,
  );
  const listed = structuredClone(manifest);
  listed.unavailableControls.push({
    id: "sources.go",
    area: "sources",
    control: "Go",
    issue: "https://github.com/mbelinkie/vera-research-video-clips/issues/267",
    sites: [{ file: "new-panel.tsx", text: 'title="Coming later"' }],
  });
  assert.deepEqual(unavailableProblems(listed, added), []);
});

test("every known wording, and a button that is always off, is caught", () => {
  for (const line of [
    'title="Coming later"',
    'reason = "Editing is not available yet."',
    '"You can’t add keywords here yet."',
    '"You can\'t change this here yet."',
    '"Deleting this item type is not supported."',
    '"The folder is configured outside this sheet."',
    '"No same-source extraction retry is available."',
    '"Text regions cannot be edited with Draw box."',
    '"Open VERA Desktop directly to add local files."',
    "<button disabled>Go</button>",
    '<input type="radio" disabled aria-label="Go" />',
    "disabled",
    "disabled={true}",
    'aria-disabled="true"',
    "goDisabled: true,",
  ])
    assert.equal(
      findUnfinished([{ file: "a.tsx", text: line }]).length,
      1,
      line,
    );
  for (const line of [
    "disabled={busy}",
    "disabled?: boolean;",
    "'[aria-disabled=\"true\"]'",
    '"The administrator disabled this model."',
    '"Your sources are not saved yet."',
  ])
    assert.equal(
      findUnfinished([{ file: "a.tsx", text: line }]).length,
      0,
      line,
    );
});

test("each switched-off settings card needs its own entry", () => {
  const added = files.map(({ file, text }) => ({
    file,
    text:
      file === "research-settings-r7.tsx"
        ? text.replace(
            '["desc", "Description"',
            '["music", "Music", notYet],\n      ["desc", "Description"',
          )
        : text,
  }));
  assert.match(
    unavailableProblems(manifest, added).join("\n"),
    /research-settings-r7\.tsx:\d+ says .*"music", "Music", notYet/u,
  );
});

test("no entry can be dropped while its control is still off", () => {
  for (const { id } of manifest.unavailableControls) {
    // One line of code covers both this and header.authoring.
    if (id === "header.view-settings") continue;
    const fewer = structuredClone(manifest);
    fewer.unavailableControls = fewer.unavailableControls.filter(
      (entry) => entry.id !== id,
    );
    assert.notDeepEqual(unavailableProblems(fewer, files), [], id);
  }
});

test("an entry goes once its control works, and needs a ticket and an area", () => {
  const wired = files.map(({ file, text }) => ({
    file,
    text: text.replaceAll("Coming later", ""),
  }));
  assert.match(
    unavailableProblems(manifest, wired).join("\n"),
    /header\.view-settings: .* remove or correct the entry/u,
  );
  for (const [change, problem] of [
    [{ issue: "" }, /no ticket/u],
    [{ area: "nowhere" }, /unknown area/u],
    [{ sites: [] }, /no place in the code/u],
    [{ control: "" }, /no control named/u],
  ]) {
    const broken = structuredClone(manifest);
    Object.assign(broken.unavailableControls[0], change);
    assert.match(unavailableProblems(broken, files).join("\n"), problem);
  }
});

test("comments do not count, and line numbers survive them", () => {
  const text = [
    "/* Coming later",
    "   still a comment */",
    "// Coming later",
    'const a = 1; // "Coming later"',
    'const tip = "Coming later";',
  ].join("\n");
  assert.deepEqual(
    findUnfinished([{ file: "a.ts", text }]).map(({ line }) => line),
    [5],
  );
});

test("a closed or unreadable ticket is reported, and an open one is not", () => {
  const two = {
    unavailableControls: [1, 2, 3].map((number) => ({
      id: `c${number}`,
      issue: `https://github.com/mbelinkie/vera-research-video-clips/issues/${number}`,
    })),
  };
  const read = (_repository, number) => {
    if (number === "3") throw new Error("HTTP 404");
    return { state: number === "1" ? "open" : "closed" };
  };
  const failures = closedOwners(two, read);
  assert.equal(failures.length, 2);
  assert.match(failures[0], /^c2: .* is closed$/u);
  assert.match(failures[1], /^c3: .* is unreadable/u);
});
