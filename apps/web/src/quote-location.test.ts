import { expect, it } from "vitest";
import { pageLocation, shownLocation } from "./quote-location.ts";

it.each([
  ["12", "p. 12"],
  [" 3–4 ", "p. 3–4"],
  ["iv–v", "p. iv–v"],
  ["p. 12", "p. 12"],
  ["P.12", "P.12"],
  ["p 12", "p 12"],
  ["pp. 3–4", "pp. 3–4"],
  ["pp 3–4", "pp 3–4"],
  ["page 12", "page 12"],
  ["Pages 12–13", "Pages 12–13"],
  ["pg. 12", "pg. 12"],
  // A word that only starts like "page" is not one.
  ["plate 7", "p. plate 7"],
  ["", ""],
])("stores the page %j as %j", (typed, stored) => {
  expect(pageLocation(typed)).toBe(stored);
  // Saving it again changes nothing.
  expect(pageLocation(stored)).toBe(stored);
});

it.each([
  ["12", "p. 12"],
  [" 12 ", "p. 12"],
  ["12–14", "p. 12–14"],
  ["12-14", "p. 12-14"],
  ["12, 15", "p. 12, 15"],
])("shows the saved bare number %j as %j", (saved, shown) => {
  expect(shownLocation(saved)).toBe(shown);
});

it.each([
  "p. 12",
  "pp. 3–4",
  "page 12",
  "Section: 13",
  "Paragraph: 14",
  "Other: 15",
  "¶4",
  "12:30",
  "113b",
  "Chapter 2",
])("shows the saved location %j as it is", (saved) => {
  expect(shownLocation(saved)).toBe(saved);
});

it("shows nothing for a quote without a location", () => {
  expect(shownLocation(undefined)).toBeUndefined();
});
