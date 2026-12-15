import { expect, it } from "vitest";
import { saveIntent } from "./save-intent.ts";

it("replays an unchanged attempted create, rotates changed payloads and allows a fresh identical intentional create", () => {
  let sequence = 0;
  const next = () => String(++sequence);
  const initial = saveIntent(undefined, ["p", "clip", "first"], next);
  expect(saveIntent(initial, ["p", "clip", "first"], next)).toBe(initial);
  const changed = saveIntent(initial, ["p", "clip", "second"], next);
  expect(changed.key).not.toBe(initial.key);
  expect(saveIntent(undefined, ["p", "clip", "first"], next).key).not.toBe(
    initial.key,
  );
});
