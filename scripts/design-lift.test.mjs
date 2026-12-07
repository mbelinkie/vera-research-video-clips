import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  LIFTS,
  liftFiles,
  regionTokens,
  scanCode,
  tree,
} from "./design-lift.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the generated lift files match the locked design", async () => {
  for (const lift of LIFTS)
    for (const [file, content] of await liftFiles(lift))
      assert.equal(
        await readFile(path.join(ROOT, file), "utf8"),
        content,
        `${file} is stale: run npm run design:lift`,
      );
});

test("a region runs from its start tag to the matching close tag", () => {
  const html =
    '<p>before</p><div role="listitem" a="1"><div><b>{{ r.x }}</b></div></div><p>after</p>';
  const node = tree(regionTokens(html, '<div role="listitem"'));
  assert.equal(node.tag, "div");
  assert.equal(node.children[0].children[0].tag, "b");
  assert.equal(JSON.stringify(node).includes("after"), false);
});

test("a region start must be unique", () => {
  assert.throws(() => regionTokens("<i x></i><i x></i>", "<i x"), /not unique/);
});

test("value code is copied whole, strings and nesting included", () => {
  const source =
    'const A = { k: "a;b", f: (x) => [x, "}"] };\nfunction thumb(a) { if (a) { return "{"; } return a; }\nlet z = 1;';
  assert.equal(
    scanCode(source, "const A = "),
    'const A = { k: "a;b", f: (x) => [x, "}"] };',
  );
  assert.equal(
    scanCode(source, "function thumb("),
    'function thumb(a) { if (a) { return "{"; } return a; }',
  );
});

test("an expression ends at the comma or brace that closes it", () => {
  const source = '{ id: 1, style: "a" + (w ? "b" : "c"), next: 2 }';
  assert.equal(
    scanCode(source, 'style: "a', { expression: true }),
    '"a" + (w ? "b" : "c")',
  );
});
