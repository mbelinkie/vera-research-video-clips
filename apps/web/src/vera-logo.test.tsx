import { existsSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import {
  serveWithFallback,
  unavailablePage,
} from "../../../scripts/pilot-host/off-mac-worker.ts";
import { LiftedVeraSignin } from "./lifted/vera-signin.generated.tsx";
import { signInValues } from "./account-state.ts";
import { VeraLoading, VeraLogo } from "./vera-logo.tsx";
import { WorkspaceShell } from "./workspace-shell.tsx";

const read = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
/** Each side's color and outline, in order. */
const sides = (markup: string) =>
  [...markup.matchAll(/<path fill="([^"]+)" d="([^"]+)"/g)].map((m) => [
    m[1],
    m[2],
  ]);

test("848 every copy of the logo has the approved shape and colors", () => {
  const research = "M4 8H15L27 40H16Z";
  const authoring = "M33 8H44L32 40H29.5L25.25 28.67Z";
  const onDark = [
    ["#c49b50", research],
    ["#76a5dc", authoring],
  ];
  const onLight = [
    ["#a87c2e", research],
    ["#2f6db0", authoring],
  ];
  const signIn = renderToStaticMarkup(
    <LiftedVeraSignin {...signInValues("welcome", () => {})} />,
  );
  for (const markup of [
    read("design/logo/vera-logo-on-dark.svg"),
    read("design/logo/vera-icon.svg"),
    read("apps/web/public/vera-icon.svg"),
    renderToStaticMarkup(<VeraLogo size={26} />),
    renderToStaticMarkup(<VeraLoading>Loading</VeraLoading>),
    signIn,
    unavailablePage,
  ])
    expect(sides(markup)).toEqual(onDark);
  expect(sides(read("design/logo/vera-logo-on-light.svg"))).toEqual(onLight);
  // The full name is on the login page, in the app and when it is offline.
  for (const page of [signIn, unavailablePage])
    expect(page.replace(/<[^>]+>/g, "")).toContain(
      "Video Essay Research and Authoring",
    );
});

test("848 the full name stays out of the older header", () => {
  const nothing = () => {};
  const shell = renderToStaticMarkup(
    <WorkspaceShell
      setup={null}
      accountSettings={null}
      projectContent={null}
      researchContent={null}
      sourceOpen={false}
      projects={[]}
      projectId=""
      destination="videos"
      unreadCount={0}
      onProjectChange={nothing}
      onDestinationChange={nothing}
      onSignOut={nothing}
    />,
  );
  const header = /<header class="vera-header">.*?<\/header>/s.exec(shell)?.[0];
  expect(header).toContain('class="vera-logo"');
  expect(header).not.toMatch(/video essay|authoring/i);
});

test("848 every page links its tab icon", async () => {
  const icons = (page: string) =>
    [...page.matchAll(/<link rel="icon"[^>]*>/g)].map(
      ([link]) => /href="([^"]+)"/.exec(link)![1]!,
    );
  const app = icons(read("apps/web/index.html"));
  expect(app).toEqual(["/vera-icon-32.png", "/vera-icon.svg"]);
  for (const file of app)
    expect(existsSync(new URL(`../public${file}`, import.meta.url))).toBe(true);

  // The offline page can load nothing, so it carries the same icon itself.
  const [offline, ...more] = icons(unavailablePage);
  expect(more).toEqual([]);
  expect(decodeURIComponent(offline!.replace("data:image/svg+xml,", ""))).toBe(
    read("apps/web/public/vera-icon.svg").trim(),
  );
  const response = await serveWithFallback(
    new Request("https://research.example.test/", {
      headers: {
        accept: "text/html",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    }),
    async () => new Response(null, { status: 502 }),
  );
  expect(response.headers.get("content-security-policy")).toContain(
    "img-src data:;",
  );
});
