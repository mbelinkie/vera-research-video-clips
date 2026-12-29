import { expect, it } from "vitest";
import { accountReviewInAddress } from "./account-registration-address.ts";

const id = "11111111-1111-4111-8111-111111111111";
it("reads only a single canonical home review target", () => {
  const at = (search: string, pathname = "/") =>
    accountReviewInAddress({ search, pathname });
  expect(at("?account-review=" + id)).toBe(id);
  expect(at("?account-review=" + id + "&returnTo=//other")).toBe(id);
  expect(at("?account-review=" + id + "&account-review=" + id)).toBeUndefined();
  expect(at("?account-review=//other")).toBeUndefined();
  expect(at("?account-review=" + id, "/other")).toBeUndefined();
  expect(at("")).toBeUndefined();
});
