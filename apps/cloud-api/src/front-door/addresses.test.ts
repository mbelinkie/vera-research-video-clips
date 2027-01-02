import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { matchAuthoringAddress } from "./addresses.ts";

const addresses = JSON.parse(
  readFileSync(new URL("./authoring-routes.json", import.meta.url), "utf8"),
) as string[];
const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const id = "92bc1832-bd6c-4abb-bcb1-22fbe211fdec";
const dataMethods = ["GET", "POST", "PUT", "PATCH"];
const pairingDeletions = [
  "/authoring/projects/:id/agent-pairing-offers/:id",
  "/authoring/projects/:id/agents/:id",
];
const dictionaryDeletion = "/authoring/projects/:id/dictionary/words/:id";
const addedAddressMethods: Readonly<Record<string, readonly string[]>> = {
  "/authoring/projects/:id/document/page-authoring/article-presentation":
    dataMethods,
  "/authoring/projects/:id/document/page-authoring/article-raster": dataMethods,
  "/authoring/projects/:id/intro-outro": dataMethods,
  "/authoring/projects/:id/intro-picture": dataMethods,
  "/authoring/projects/:id/intro-picture/:id": dataMethods,
  "/authoring/projects/:id/presenter-recordings/edit-preview": dataMethods,
  "/authoring/projects/:id/presenter-recordings/edit-preview/:id": dataMethods,
  "/authoring/projects/:id/preview-plan/cached": dataMethods,
  "/authoring/projects/:id/preview-plan/cached/from/:id": dataMethods,
  "/next/98-z75-recording-edit.region.js": ["GET"],
  "/next/98-z83-intro-outro.region.js": ["GET"],
  "/next/article-presentation-model.js": ["GET"],
  "/next/article-presentation-player.js": ["GET"],
  "/next/bundle-files.js": ["GET"],
  "/next/catalog-members.js": ["GET"],
  "/next/gap-clip-preparation.js": ["GET"],
  "/next/music-warnings-model.js": ["GET"],
  "/next/music-warnings.js": ["GET"],
  "/next/open-research.js": ["GET"],
  "/next/paid-requests.js": ["GET"],
  "/next/paid-work.js": ["GET"],
  "/next/presenter-cut-dock.js": ["GET"],
  "/next/presenter-image.js": ["GET"],
  "/next/presenter-row-plan.js": ["GET"],
  "/next/presenter-row-player.js": ["GET"],
  "/next/quote-passage.js": ["GET"],
  "/next/recording-edit-hold-model.js": ["GET"],
  "/next/recording-edit-view.js": ["GET"],
  "/next/recording-edit.css": ["GET"],
  "/next/recording-warning-preference.js": ["GET"],
  "/next/row-text-paint.js": ["GET"],
  "/next/saira-extra-condensed-semibold.ttf": ["GET"],
  "/next/script-preview-font.css": ["GET"],
  "/next/script-preview-quote.js": ["GET"],
  "/next/youtube-comments-client.js": ["GET"],
  "/next/youtube-comments-model.js": ["GET"],
  "/next/youtube-comments-settings.js": ["GET"],
  "/next/youtube-comments.css": ["GET"],
  "/next/youtube-comments.js": ["GET"],
  "/next/youtube-logo.svg": ["GET"],
  "/next/z32-still-credit.js": ["GET"],
  "/next/z33-quote-box-action.js": ["GET"],
  "/next/z33-quote-box.js": ["GET"],
  "/next/z41-library-selection.js": ["GET"],
  "/next/z44-research-capture.js": ["GET"],
  "/next/z83-intro-outro-data.js": ["GET"],
  "/next/z83-intro-outro-model.js": ["GET"],
  "/next/z83-intro-outro.css": ["GET"],
  "/next/z83-intro-outro.js": ["GET"],
  "/plain-research-card.js": ["GET"],
  "/v1/projects/:id/document/page-authoring/article-presentation": [],
  "/v1/projects/:id/document/page-authoring/article-raster": [],
  "/v1/projects/:id/presenter-recordings/edit-preview": [],
  "/v1/projects/:id/presenter-recordings/edit-preview/:id": [],
};

function methodsAtFrontDoor(address: string): string[] {
  const [, scope, section, project, tail] = address.split("/");
  if (scope === "authoring" && section === "projects" && project === ":id") {
    if (tail === "collaboration") return ["UPGRADE"];
    if (tail === "collaboration-ticket") return ["POST"];
    if (pairingDeletions.includes(address)) return ["DELETE"];
    return address === dictionaryDeletion
      ? [...dataMethods, "DELETE"]
      : dataMethods;
  }
  if (scope === "authoring" && section === "research" && project === ":id")
    return ["GET"];
  if (address === "/authoring/account") return ["GET"];
  if (
    address === "/authoring/account/sign-out" ||
    address === "/api/problem-reports"
  )
    return ["POST"];
  if (
    scope === "authoring" &&
    section &&
    !["account", "projects", "research", "session"].includes(section) &&
    (!project || (project === "undo" && !tail))
  )
    return address.endsWith("/") ? [] : ["POST"];
  if (
    /^\/contracts\/browser\/[a-z0-9-]+\.js$/u.test(address) ||
    (/^\/next\//u.test(address) && /\.(?:js|css|ttf)$/u.test(address)) ||
    (/\.(js|css)$/u.test(address) && !section)
  )
    return ["GET"];
  return [];
}

// The unresolved patterns include route families, internal controls, and
// incidental path validators. Every pattern has concrete policy expectations.
const apiProject = `/v1/projects/${id}`;
const agentProject = `/v1/agent/projects/${id}`;
const patternCases: Record<
  string,
  (readonly [path: string, allowed: readonly string[]])[]
> = {
  "^/[a-z0-9_]+$": [["/vera_stt_qa_account", []]],
  "^/authoring/(?:projects|research)/([^/]+)": [
    [`/authoring/projects/${id}/document`, dataMethods],
    [`/authoring/research/${id}/notes`, ["GET"]],
    ["/authoring/projects/not-a-project/document", []],
  ],
  "^/authoring/script-preview-media/bytes/([a-f0-9]{64})/(original|video|sound|photo)$":
    ["original", "video", "sound", "photo"].map((kind) => [
      `/authoring/script-preview-media/bytes/${"a".repeat(64)}/${kind}`,
      ["GET"],
    ]),
  [String.raw`^/front-door/last-changes\?person=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`]:
    [[`/front-door/last-changes?person=${id}`, []]],
  [String.raw`^/front-door/library-item-use\?item=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`]:
    [[`/front-door/library-item-use?item=${id}`, []]],
  [String.raw`^/next/([a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*\.(?:js|css))$`]:
    [
      ["/next/bundle.0123456789abcdef.js", ["GET"]],
      ["/next/bundle.0123456789abcdef.css", ["GET"]],
    ],
  [String.raw`^/next/([a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*\.(js|css))$`]:
    [
      ["/next/regions-index.js", ["GET"]],
      ["/next/editor.theme.css", ["GET"]],
    ],
  [String.raw`^/next/fonts/([A-Za-z-]+)\.ttf$`]: [
    ["/next/fonts/Inter-Bold.ttf", ["GET"]],
  ],
  "^/projects/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/intro-outro/([a-z0-9]+(?:-[a-z0-9]+)*)/(bubble|second|closing)$":
    ["bubble", "second", "closing"].map((picture) => [
      `/projects/${id}/intro-outro/version-one/${picture}`,
      [],
    ]),
  "^/projects/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/(?:preview-narration|preview-plan/cached/audio)/(generated|computer)/([0-9a-f-]{36,64})$":
    [
      [`/projects/${id}/preview-narration/generated/${id}`, []],
      [`/projects/${id}/preview-narration/computer/${"a".repeat(64)}`, []],
      [`/projects/${id}/preview-plan/cached/audio/generated/${id}`, []],
      [
        `/projects/${id}/preview-plan/cached/audio/computer/${"a".repeat(64)}`,
        [],
      ],
    ],
  "^/v1": [
    ["/v1/problem-reports", []],
    ["/v1/agent-pairing/consume", []],
  ],
  "^/v1/agent/projects/": [[`${agentProject}/queue`, []]],
  "^/v1/agent/projects/[^/]+/(?:jobs(?:/|$)|heartbeat$|queue$|resolve-inventory$)":
    [
      [`${agentProject}/jobs`, []],
      [`${agentProject}/heartbeat`, []],
      [`${agentProject}/queue`, []],
      [`${agentProject}/resolve-inventory`, []],
    ],
  "^/v1/agent/projects/[^/]+/(jobs/|queue$|resolve-inventory$)": [
    [`${agentProject}/jobs/${id}`, []],
    [`${agentProject}/queue`, []],
    [`${agentProject}/resolve-inventory`, []],
  ],
  "^/v1/projects/([^/]+)/build-requests(?:$|/[^/]+/(?:edit|review|take-back)$)":
    [
      [`${apiProject}/build-requests`, []],
      ...["edit", "review", "take-back"].map(
        (action) =>
          [`${apiProject}/build-requests/${id}/${action}`, []] as const,
      ),
    ],
  "^/v1/projects/([a-fA-F0-9-]{36})(?:/|$)": [
    [apiProject, []],
    [`${apiProject}/document`, []],
  ],
  "^/v1/projects/[^/]+(?:/(?:builds|build-requests|agent-pairing-offers|agent-readiness|agents|members|write-session|quote-template-options|countdown|presenter-image|intro-outro|intro-picture|presenter-recordings(?!/status$))(?:/.*)?|/history/[^/]+|/checkpoints/.+)?$":
    [
      [apiProject, []],
      [`${apiProject}/presenter-recordings/${id}`, []],
      [`${apiProject}/intro-outro`, []],
      [`${apiProject}/intro-outro/version-one/bubble`, []],
      [`${apiProject}/intro-picture`, []],
      [`${apiProject}/intro-picture/${id}`, []],
      [`${apiProject}/history/1`, []],
      [`${apiProject}/checkpoints/${id}`, []],
    ],
  "^/v1/projects/[^/]+/(?:agent-pairing-offers|agent-readiness|agents|builds|music-warnings)(?:/|$)":
    [
      [`${apiProject}/agent-pairing-offers/${id}`, []],
      [`${apiProject}/music-warnings`, []],
    ],
  "^/v1/projects/[^/]+/(?:builds(?:/|$)|build-requests(?:/|$)|music-warnings$|resolve-inventory$)":
    [
      [`${apiProject}/builds`, []],
      [`${apiProject}/build-requests`, []],
      [`${apiProject}/music-warnings`, []],
      [`${apiProject}/resolve-inventory`, []],
    ],
  "^/v1/projects/[^/]+/(?:builds|build-requests)(?:/|$)": [
    [`${apiProject}/builds/${id}`, []],
  ],
  "^/v1/projects/[^/]+/(agent-pairing-offers|agent-readiness|agents/)": [
    [`${apiProject}/agent-readiness`, []],
    [`${apiProject}/agents/${id}`, []],
  ],
  "^/v1/projects/[^/]+/build-requests(?:/|$)": [
    [`${apiProject}/build-requests/${id}`, []],
  ],
  "^/vera_page_capture(?:_[a-z0-9_]{1,40})?$": [
    ["/vera_page_capture", []],
    ["/vera_page_capture_qa", []],
  ],
};

function methodMismatches(path: string, expected: readonly string[]): string[] {
  return methods.flatMap((method) => {
    const match = matchAuthoringAddress(method, path);
    const actual =
      match?.kind === "live" ? "UPGRADE" : match ? method : "refusal";
    const wanted =
      expected.includes("UPGRADE") && method === "GET"
        ? "UPGRADE"
        : expected.includes(method)
          ? method
          : "refusal";
    return actual === wanted
      ? []
      : [`${method} ${path}: expected ${wanted}, got ${actual}`];
  });
}

it("applies the front-door rules to Authoring's address inventory", () => {
  expect(addresses).toContain("/api/problem-reports");
  expect(addresses).toEqual(
    expect.arrayContaining([
      ...pairingDeletions,
      dictionaryDeletion,
      ...Object.keys(addedAddressMethods),
    ]),
  );
  const mismatches = addresses
    .filter((address) => !address.startsWith("^"))
    .flatMap((address) =>
      methodMismatches(
        address.replaceAll(":id", id).replaceAll(":n", "1"),
        addedAddressMethods[address] ?? methodsAtFrontDoor(address),
      ),
    );
  expect(mismatches).toEqual([]);
});

it("serves every script and stylesheet Authoring's pages load", () => {
  // One refused file stops the whole Authoring page from opening.
  const files = addresses.filter((path) => /^\/.*\.(?:js|css)$/u.test(path));
  expect(files).toContain("/contracts/browser/graphic-background-effect.js");
  expect(
    files.filter(
      (path) => matchAuthoringAddress("GET", path)?.kind !== "asset",
    ),
  ).toEqual([]);
  for (const path of [
    "/contracts/browser/graphic-background-effect.d.ts",
    "/contracts/browser/other/file.js",
    "/contracts/browser/../secret.js",
    "/contracts/package.json",
    "/contracts/src/authoring-v2-rows.js",
  ])
    expect(matchAuthoringAddress("GET", path), path).toBeUndefined();
});

it("serves the YouTube logo and no other picture from Authoring's files", () => {
  expect(matchAuthoringAddress("GET", "/next/youtube-logo.svg")).toEqual({
    kind: "asset",
    path: "/next/youtube-logo.svg",
  });
  for (const path of [
    "/next/other.svg",
    "/next/youtube-logo.svg.bak",
    "/next/fonts/youtube-logo.svg",
    "/youtube-logo.svg",
  ])
    expect(matchAuthoringAddress("GET", path), path).toBeUndefined();
});

it("checks every retained Authoring pattern against the front door", () => {
  expect(Object.keys(patternCases).sort()).toEqual(
    addresses.filter((address) => address.startsWith("^")),
  );
  const mismatches = Object.entries(patternCases).flatMap(
    ([pattern, samples]) =>
      samples.flatMap(([path, expected]) => {
        expect(path, pattern).toMatch(new RegExp(pattern, "u"));
        return methodMismatches(path, expected);
      }),
  );
  expect(mismatches).toEqual([]);
});

it("admits only the named YouTube SVG as a page asset", () => {
  const path = "/next/youtube-logo.svg";
  expect(matchAuthoringAddress("GET", path)).toEqual({ kind: "asset", path });
  for (const refused of [
    "/next/other.svg",
    "/next/youtube-logo-copy.svg",
    "/next/icons/youtube-logo.svg",
    "/next/%79outube-logo.svg",
    "/youtube-logo.svg",
  ]) {
    expect(methodMismatches(refused, [])).toEqual([]);
  }
});

it("keeps cached preview plans and both narration audio paths project-scoped", () => {
  for (const suffix of [
    "preview-plan/cached",
    `preview-plan/cached/audio/generated/${id}`,
    `preview-plan/cached/audio/computer/${"a".repeat(64)}`,
    `preview-narration/generated/${id}`,
    `preview-narration/computer/${"a".repeat(64)}`,
  ]) {
    const path = `/authoring/projects/${id}/${suffix}`;
    expect(matchAuthoringAddress("GET", path)).toEqual({
      kind: "data",
      project: id,
      path,
    });
    expect(methodMismatches(path, dataMethods)).toEqual([]);
    expect(
      methodMismatches(`/authoring/projects/not-a-project/${suffix}`, []),
    ).toEqual([]);
  }
});

it("keeps intro and outro data and pictures project-scoped", () => {
  for (const suffix of [
    "intro-outro",
    "intro-outro/version-one/bubble",
    "intro-outro/version-one/second",
    "intro-outro/version-one/closing",
    "intro-picture",
    `intro-picture/${id}`,
  ]) {
    const path = `/authoring/projects/${id}/${suffix}`;
    expect(matchAuthoringAddress("GET", path)).toEqual({
      kind: "data",
      project: id,
      path,
    });
    expect(methodMismatches(path, dataMethods)).toEqual([]);
    expect(
      methodMismatches(`/authoring/projects/not-a-project/${suffix}`, []),
    ).toEqual([]);
    expect(methodMismatches(`/projects/${id}/${suffix}`, [])).toEqual([]);
    expect(methodMismatches(`/v1/projects/${id}/${suffix}`, [])).toEqual([]);
  }
});

it("serves the list of Authoring files to fetch ahead as a page file", () => {
  // Research reads it while idle (#1317). A page file is not activity and
  // spends no usage place.
  const path = "/next/bundle-files.js";
  expect(matchAuthoringAddress("GET", path)).toEqual({ kind: "asset", path });
  expect(methodMismatches(path, ["GET"])).toEqual([]);
});

it("admits the bundled preview font by exact GET path", () => {
  const font = "/next/saira-extra-condensed-semibold.ttf";
  expect(matchAuthoringAddress("GET", font)).toEqual({
    kind: "asset",
    path: font,
  });
  expect(methodMismatches(font, ["GET"])).toEqual([]);
  for (const other of [
    "/next/saira-extra-condensed-bold.ttf",
    "/next/saira-extra-condensed-semibold.woff2",
    "/next/nested/saira-extra-condensed-semibold.ttf",
  ]) {
    expect(methodMismatches(other, [])).toEqual([]);
  }
});

it("keeps article raster requests scoped to their Authoring project", () => {
  const suffix = "document/page-authoring/article-raster";
  const path = `/authoring/projects/${id}/${suffix}`;
  expect(matchAuthoringAddress("POST", path)).toEqual({
    kind: "data",
    project: id,
    path,
  });
  expect(methodMismatches(path, dataMethods)).toEqual([]);
  for (const other of [
    `/authoring/projects/not-a-project/${suffix}`,
    `/projects/${id}/${suffix}`,
    `/v1/projects/${id}/${suffix}`,
  ]) {
    expect(methodMismatches(other, [])).toEqual([]);
  }
});

const script = fileURLToPath(
  new URL(
    "../../../../scripts/front-door/authoring-routes.mjs",
    import.meta.url,
  ),
);
function readInventory(checkout: string): string[] {
  return JSON.parse(
    execFileSync(process.execPath, [script, checkout], { encoding: "utf8" }),
  ) as string[];
}

function drift(snapshot: readonly string[], live: readonly string[]): string[] {
  const previous = new Set(snapshot);
  const current = new Set(live);
  return [
    ...live
      .filter((address) => !previous.has(address))
      .map((address) => `New in Authoring: ${address}`),
    ...snapshot
      .filter((address) => !current.has(address))
      .map((address) => `Missing from Authoring: ${address}`),
  ];
}

const checkout = process.env.VERA_AUTHORING_CHECKOUT;
// Authoring adds this one with vera-script-to-timeline#2605. Either side may
// land first, so the snapshot must hold it whether or not Authoring has it yet.
const aheadList = "/next/bundle-files.js";
it.skipIf(!checkout)(
  "names every address added to or missing from the Authoring snapshot",
  () => {
    const live = new Set([...readInventory(checkout!), aheadList]);
    expect(drift(addresses, [...live])).toEqual([]);
  },
);

it.skipIf(!checkout)(
  "names additions and removals in Authoring's served files",
  () => {
    const scratch = mkdtempSync(join(tmpdir(), "vera-authoring-inventory-"));
    try {
      symlinkSync(
        resolve(checkout!, "node_modules"),
        join(scratch, "node_modules"),
        "dir",
      );
      const host = "packages/project-service-host";
      const next = join(scratch, host, "browser/next");
      mkdirSync(next, { recursive: true });
      symlinkSync(
        resolve(checkout!, host, "src"),
        join(scratch, host, "src"),
        "dir",
      );
      for (const name of [
        "project-documents",
        "project-builds",
        "project-collaboration",
      ]) {
        const relative = join("packages", name);
        symlinkSync(
          resolve(checkout!, relative),
          join(scratch, relative),
          "dir",
        );
      }
      writeFileSync(join(next, "before.js"), "export {};\n");
      writeFileSync(join(next, "index.html"), "<!doctype html>\n");
      const before = readInventory(scratch);
      expect(before).toContain("/next");

      rmSync(join(next, "before.js"));
      rmSync(join(next, "index.html"));
      writeFileSync(join(next, "after.js"), "export {};\n");
      writeFileSync(join(next, "private.txt"), "not served\n");
      symlinkSync("after.js", join(next, "linked.js"));
      const after = readInventory(scratch);
      expect(after).not.toContain("/next/private.txt");
      expect(after).not.toContain("/next/linked.js");
      expect(drift(before, after)).toEqual([
        "New in Authoring: /next/after.js",
        "Missing from Authoring: /next/",
        "Missing from Authoring: /next/before.js",
      ]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
