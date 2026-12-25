import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { unavailablePage } from "../../../scripts/pilot-host/off-mac-worker.ts";
import { LiftedVeraSignin } from "./lifted/vera-signin.generated.tsx";
import { signInValues } from "./account-state.ts";
import { VeraLoading, VeraLogo } from "./vera-logo.tsx";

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
