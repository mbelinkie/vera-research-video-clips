import { createElement, Fragment, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import {
  lockedDesign,
  liftRegion,
} from "../../../../scripts/design-lift/core.mjs";
import {
  designStructure,
  markupStructure,
  sampleValues,
} from "../../../../scripts/design-lift/structure.mjs";
import { liftConfig, ROOT } from "../../../../scripts/design-lift.mjs";
import { ProfileSetup } from "../research-account-pages.tsx";
import { LiftedVeraSignin } from "./vera-signin.generated.tsx";
import { LiftedVeraOnboarding } from "./vera-onboarding.generated.tsx";
import { LiftedVeraProfileSignout } from "./vera-profile-signout.generated.tsx";
import { LiftedVeraFirstProject } from "./vera-first-project.generated.tsx";

for (const [id, component] of [
  ["vera-signin", LiftedVeraSignin],
  ["vera-onboarding", LiftedVeraOnboarding],
  ["vera-first-project", LiftedVeraFirstProject],
] as const) {
  test(id + " preserves the approved shell's structure", async () => {
    const config = await liftConfig();
    const region = config.regions.find((r) => r.id === id);
    if (!region) throw new Error("Missing region");
    const { html } = await lockedDesign(
      ROOT,
      config.references,
      region.design,
      region.file,
    );
    const lifted = liftRegion(html, region);
    const markup = renderToStaticMarkup(
      createElement(
        component as unknown as ComponentType<Record<string, unknown>>,
        {
          ...sampleValues(lifted.shape),
          ...(id === "vera-onboarding"
            ? {
                onbLogo: createElement("lift-slot", { name: "onbLogo" }),
                onbActions: createElement("lift-slot", { name: "onbActions" }),
                onbErrText: createElement(
                  Fragment,
                  null,
                  "Enter the name others will see.",
                ),
              }
            : {}),
        },
      ),
    );
    const expected = designStructure(html, region);
    expect(expected.length).toBeGreaterThan(5);
    expect(markupStructure(markup)).toEqual(expected);
  });
}

test("538 profile renders the lifted alert with invalid-name precedence and native sign out", () => {
  const render = (invalid: boolean, issue: string | undefined, busy: boolean) =>
    renderToStaticMarkup(
      createElement(ProfileSetup, {
        name: "",
        invalid,
        issue,
        busy,
        onName: () => {},
        onSubmit: () => {},
        onSignOut: () => {},
      }),
    );
  const normal = render(false, undefined, false);
  expect(normal).not.toContain('role="alert"');
  expect(normal).toMatch(
    /<button[^>]*data-acct-signout="1"[^>]*aria-label="Sign out"[^>]*>/,
  );
  expect(
    normal.match(/<button[^>]*data-acct-signout="1"[^>]*>/)?.[0],
  ).not.toMatch(/disabled|menuitem/);
  expect(normal).toContain("Signs you out of VERA in this browser.");
  const invalid = render(true, "server issue", false);
  expect(invalid).toContain('aria-describedby="onb-err"');
  expect(invalid).toContain('aria-invalid="true"');
  expect(invalid).toContain("Enter the name others will see.");
  expect(invalid).not.toContain("server issue");
  const failed = render(false, "server issue", true);
  expect(failed).toMatch(
    /<span id="onb-err" role="alert"[^>]*>.*server issue.*<\/span>/,
  );
  expect(failed).not.toContain('aria-describedby="onb-err"');
  expect(failed).toMatch(
    /<button[^>]*data-acct-signout="1"[^>]*disabled=""[^>]*>/,
  );
  expect(failed).toContain("Creating profile…");
});

test("538 standalone sign out preserves the approved account-menu button's content", async () => {
  const config = await liftConfig();
  const region = config.regions.find((r) => r.id === "vera-profile-signout");
  if (!region) throw new Error("Missing region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const expected = designStructure(html, {
    ...region,
    start: '<button type="button" role="menuitem" data-acct-signout="1"',
  });
  expect(expected[0]).toBe(
    '<button data-acct-signout="1" role="menuitem" type="button">',
  );
  expected[0] =
    '<button aria-label="Sign out" data-acct-signout="1" type="button">';
  expect(
    markupStructure(
      renderToStaticMarkup(
        createElement(LiftedVeraProfileSignout, {
          signOutDisabled: false,
          signOut: () => {},
        }),
      ),
    ),
  ).toEqual(expected);
});
