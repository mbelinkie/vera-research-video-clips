import { describe, expect, it } from "vitest";
import { BrowserSessionSchema } from "./account-state.ts";
import {
  memberProjectId,
  ownerAuthoringAddress,
  libraryAddress,
  libraryInAddress,
  projectAddress,
  projectInAddress,
  signInReturnTo,
  sourceInAddress,
} from "./project-address.ts";

import { accountReviewInAddress } from "./account-registration-address.ts";

const project = "11111111-1111-4111-8111-111111111111";
const source = "22222222-2222-4222-8222-222222222222";
const at = (pathname: string, search = "") => ({ pathname, search });

describe("Research addresses", () => {
  it("reads a project and its source from the path", () => {
    expect(projectInAddress(at(`/p/${project}/research`))).toBe(project);
    expect(
      sourceInAddress(at(`/p/${project}/research`, `?sourceId=${source}`)),
    ).toEqual({ projectId: project, sourceId: source });
    expect(sourceInAddress(at(`/p/${project}/research`))).toBeUndefined();
    // The path decides; a query can never point at another project.
    expect(
      sourceInAddress(
        at(`/p/${project}/research`, `?projectId=${source}&sourceId=${source}`),
      )?.projectId,
    ).toBe(project);
    for (const path of [
      "/",
      `/p/${project}`,
      `/p/${project}/authoring`,
      "/p/x/research",
      `/p/${project}/research/more`,
    ])
      expect(projectInAddress(at(path)), path).toBeUndefined();
  });

  it("preserves only a canonical review target through sign-in", () => {
    const address = at("/", "?account-review=" + project + "&returnTo=//evil");
    expect(accountReviewInAddress(address)).toBe(project);
    expect(signInReturnTo(address)).toBe("/?account-review=" + project);
    expect(
      accountReviewInAddress(
        at("/", "?account-review=" + project + "&account-review=" + source),
      ),
    ).toBeUndefined();
    expect(signInReturnTo(at("/", "?account-review=//evil"))).toBe("/");
    expect(
      accountReviewInAddress(
        at("/p/" + project + "/research", "?account-review=" + source),
      ),
    ).toBeUndefined();
  });

  it("still reads the old address", () => {
    expect(
      sourceInAddress(at("/", `?projectId=${project}&sourceId=${source}`)),
    ).toEqual({ projectId: project, sourceId: source });
  });

  it("writes addresses and comes back to them after sign-in", () => {
    expect(projectAddress(project)).toBe(`/p/${project}/research`);
    const full = projectAddress(project, source);
    expect(full).toBe(`/p/${project}/research?sourceId=${source}`);
    expect(
      signInReturnTo(
        at(`/p/${project}/research`, `?sourceId=${source}&returnTo=//evil`),
      ),
    ).toBe(full);
    expect(signInReturnTo(at(`/p/${project}/research`))).toBe(
      projectAddress(project),
    );
    expect(signInReturnTo(at("/", "?signin=failed"))).toBe("/");
  });
});

it("offers the canonical Authoring address only for a configured owner session and admitted project", () => {
  const session = BrowserSessionSchema.parse({
    authenticated: true,
    registered: true,
    user: { id: "owner", displayName: "Fixture" },
    csrfToken: "a".repeat(43),
    authoringAvailable: true,
    authoringGated: false,
  });
  expect(ownerAuthoringAddress(true, session, project)).toBe(
    `/p/${project}/authoring`,
  );
  for (const authoringGated of [true, undefined]) {
    const gated = BrowserSessionSchema.parse({ ...session, authoringGated });
    expect(ownerAuthoringAddress(true, gated, project)).toBeUndefined();
  }
  expect(ownerAuthoringAddress(false, session, project)).toBeUndefined();
  expect(ownerAuthoringAddress(true, session, undefined)).toBeUndefined();
  expect(
    ownerAuthoringAddress(true, session, "//outside.invalid/"),
  ).toBeUndefined();
  expect(
    ownerAuthoringAddress(
      true,
      BrowserSessionSchema.parse({
        ...session,
        authoringAvailable: false,
      }),
      project,
    ),
  ).toBeUndefined();
  expect(
    ownerAuthoringAddress(
      true,
      BrowserSessionSchema.parse({
        ...session,
        authoringAvailable: undefined,
      }),
      project,
    ),
  ).toBeUndefined();
  expect(
    ownerAuthoringAddress(
      true,
      { authenticated: false, registered: false },
      project,
    ),
  ).toBeUndefined();
});

it("preserves an exact Library intent across sign-in, without accepting an alternate project or redirect (#293)", () => {
  const intent = { projectId: project, itemId: source };
  const path = `/p/${project}/research`;
  const url = libraryAddress(intent);
  expect(url).toBe(path + "?libraryItemId=" + source);
  const address = at(
    path,
    `?libraryItemId=${source}&projectId=${source}&returnTo=//evil`,
  );
  expect(libraryInAddress(address)).toEqual(intent);
  expect(sourceInAddress(address)).toBeUndefined();
  expect(signInReturnTo(address)).toBe(url);
  for (const search of [
    "?libraryItemId=//evil",
    `?libraryItemId=${source}&libraryItemId=${source}`,
    `?libraryItemId=${source}&sourceId=${project}`,
  ])
    expect(libraryInAddress(at(path, search))).toBeUndefined();
  expect(
    libraryInAddress(at("/", `?projectId=${project}&libraryItemId=${source}`)),
  ).toBeUndefined();
  expect(() => libraryAddress({ ...intent, itemId: "//evil" })).toThrow();
  expect(() => libraryAddress({ ...intent, projectId: "//evil" })).toThrow();
});

it("1191 enables the header only for a verified named outside session with an admitted project", () => {
  const session = {
    authenticated: true,
    registered: true,
    user: { id: "editor", displayName: "Fixture" },
    csrfToken: "a".repeat(43),
    authoringGated: false,
    namedAuthoringAccess: true,
  };
  const named = BrowserSessionSchema.parse(session);
  expect(ownerAuthoringAddress(false, named, project)).toBe(
    `/p/${project}/authoring`,
  );
  expect(ownerAuthoringAddress(false, named, undefined)).toBeUndefined();
  expect(
    ownerAuthoringAddress(false, named, "//outside.invalid/"),
  ).toBeUndefined();
  for (const authoringGated of [true, undefined])
    expect(
      ownerAuthoringAddress(
        false,
        BrowserSessionSchema.parse({ ...session, authoringGated }),
        project,
      ),
    ).toBeUndefined();
  expect(
    ownerAuthoringAddress(
      false,
      BrowserSessionSchema.parse({
        ...session,
        namedAuthoringAccess: undefined,
      }),
      project,
    ),
  ).toBeUndefined();
});

it("1191 offers a listed Administrator no Authoring link in a project they haven't joined", () => {
  const session = BrowserSessionSchema.parse({
    authenticated: true,
    registered: true,
    user: { id: "administrator", displayName: "Fixture" },
    csrfToken: "a".repeat(43),
    authoringGated: false,
    authoringAvailable: true,
    namedAuthoringAccess: true,
  });
  for (const ownerEntry of [false, true]) {
    const offered = (administratorAccess?: { membershipRole: unknown }) =>
      ownerAuthoringAddress(
        ownerEntry,
        session,
        memberProjectId({ id: project, administratorAccess }),
      );
    expect(offered({ membershipRole: null })).toBeUndefined();
    expect(offered({ membershipRole: "editor" })).toBe(
      `/p/${project}/authoring`,
    );
    expect(offered()).toBe(`/p/${project}/authoring`);
  }
});
