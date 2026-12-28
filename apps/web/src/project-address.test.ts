import { describe, expect, it } from "vitest";
import {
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
