import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import {
  liftFiles,
  liftRegion,
  lockedDesign,
  regionTokens,
  scanCode,
  tree,
} from "./design-lift/core.mjs";
import { liftConfig, ROOT } from "./design-lift.mjs";

const lift = (html, extra = {}) =>
  liftRegion(html, { id: "t", start: "<x-dc>", ...extra });

test("the generated lift files match the locked design", async () => {
  for (const [file, content] of await liftFiles(ROOT, await liftConfig()))
    assert.equal(
      await readFile(path.join(ROOT, file), "utf8"),
      content,
      `${file} is stale: run npm run design:lift`,
    );
});

test("every Research app design file lifts whole", async () => {
  const files = [
    ["research-r14", "Research App r14.dc.html"],
    ["research-r14", "Capture Frame r13.dc.html"],
    ["research-pages-r5", "Pages Spotlight Research App r5.dc.html"],
    ["research-pages-r5", "Pages Spotlight Page workspace r5.dc.html"],
  ];
  const config = await liftConfig();
  for (const [design, file] of files) {
    const { html } = await lockedDesign(ROOT, config.references, design, file);
    assert.ok(lift(html).jsx.length > 10_000, file);
  }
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

test("fills, partial fills, entities and whitespace follow the runtime", () => {
  const { jsx, props } = lift(
    '<x-dc><p title="a {{ t }}" style="width:{{ w }}px">\n<b>{{ v.n }}</b> &nbsp;x\n</p></x-dc>',
  );
  assert.match(jsx, /title=\{`a \$\{t \?\? ""\}`\}/);
  assert.match(jsx, /style=\{css\(`width:\$\{w \?\? ""\}px`\)\}/);
  assert.match(jsx, /<b>\{fill\(v\.n\)\}<\/b>\{" \u00a0x\\n"\}/);
  assert.equal(
    jsx.includes('{"\\n"}'),
    false,
    "a bare newline renders nothing",
  );
  assert.deepEqual(Object.fromEntries(props).v, "{ n: ReactNode }");
});

test("sc-if, sc-for and $index lift to typed props", () => {
  const { jsx, props } = lift(
    '<x-dc><sc-if value="{{ on }}"><sc-for list="{{ rows }}" as="r"><i data-i="{{ $index }}" onClick="{{ r.go }}">{{ r.t }}</i></sc-for></sc-if></x-dc>',
  );
  assert.match(
    jsx,
    /\{on \? \(<>\{list\(rows\)\.map\(\(r, \$index\) => \(<Fragment key=\{\$index\}>/,
  );
  assert.deepEqual(Object.fromEntries(props), {
    on: "unknown",
    rows: 'readonly ({ t: ReactNode; go: ComponentProps<"i">["onClick"] })[]',
  });
});

test("configured record lists preserve identity across insertion", () => {
  const { jsx, props } = lift(
    '<x-dc><sc-for list="{{ rows }}" as="r"><i>{{ r.t }}</i></sc-for></x-dc>',
    { listKeys: { rows: "id" } },
  );
  assert.match(jsx, /list\(rows\)\.map\(\(r\) => \(<Fragment key=\{r.id\}>/);
  assert.match(Object.fromEntries(props).rows, /id: string \| number/);
});

test("style-hover and style-focus become generated !important rules", () => {
  const { jsx, rules } = lift(
    '<x-dc><a style-hover="color:red;top:1px" style-focus="outline:0">x</a></x-dc>',
  );
  assert.match(jsx, /className="lift-t-0 lift-t-1"/);
  assert.deepEqual(rules, [
    ".lift-t-0:hover { color:red !important; top:1px !important; }",
    ".lift-t-1:focus { outline:0 !important; }",
  ]);
});

test("an imported component keeps its host div and comes from a prop", () => {
  const { jsx, props } = lift(
    '<x-dc><dc-import name="Capture Frame r13" kind="video" on-back="{{ back }}" style="width:100%;min-height:0" hint-size="1,1"></dc-import></x-dc>',
  );
  assert.match(
    jsx,
    /<div className="sc-host" data-sc-name="Capture Frame r13" style=\{css\("width:100%"\)\}><CaptureFrameR13 kind=\{"video"\} onBack=\{back\} \/><\/div>/,
  );
  assert.equal(
    Object.fromEntries(props).CaptureFrameR13,
    "ComponentType<{ kind: string; onBack: unknown }>",
  );
});

test("a configured slot replaces its subtree with a ReactNode prop", () => {
  const html =
    '<x-dc><ul><sc-for list="{{ rows }}" as="r"><li>{{ r }}</li></sc-for></ul></x-dc>';
  const { jsx, props } = lift(html, {
    slots: { items: '<sc-for list="{{ rows }}"' },
  });
  assert.match(jsx, /<ul>\{items\}<\/ul>/);
  assert.deepEqual(props, [["items", "ReactNode"]]);
});

test("a configured fill replaces a value the design hard-codes", () => {
  const html =
    '<x-dc><div aria-valuemax="862"><span> / 14:22</span></div><i> / 14:22</i></x-dc>';
  const { jsx, props } = lift(html, {
    fills: {
      'aria-valuemax="862"': 'aria-valuemax="{{ max }}"',
      "<span> / 14:22</span>": "<span>{{ total }}</span>",
    },
  });
  assert.match(jsx, /aria-valuemax=\{max\}/);
  assert.match(
    jsx,
    /<span>\{fill\(total\)\}<\/span><\/div><i>\{" \/ 14:22"\}<\/i>/,
  );
  assert.deepEqual(props, [
    ["total", "ReactNode"],
    ["max", 'ComponentProps<"div">["aria-valuemax"]'],
  ]);
  assert.throws(
    () => lift(html, { fills: { " / 14:22": "{{ total }}" } }),
    /not unique/,
  );
});

test("the article's per-card app action adds only one scoped interpolation", async () => {
  const config = await liftConfig();
  const region = config.regions.find((r) => r.id === "web-page-body");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const fills = Object.fromEntries(
    Object.entries(region.fills).filter(
      ([, value]) => !value.includes("{{ l.personAction }}"),
    ),
  );
  const baseline = liftRegion(html, { ...region, fills });
  const extended = liftRegion(html, region);
  assert.match(extended.jsx, /<\/div>\{fill\(l\.personAction\)\}\{l\.long \?/);
  assert.equal(
    extended.jsx.replace("{fill(l.personAction)}", ""),
    baseline.jsx,
  );
  assert.deepEqual(extended.rules, baseline.rules);
  assert.match(
    Object.fromEntries(extended.props).logged,
    /personAction: ReactNode/,
  );
});

test("a region may start at an <sc-if> holding several blocks", () => {
  const { jsx } = liftRegion(
    '<sc-if value="{{ on }}"><p>a</p><p>b</p></sc-if>',
    {
      id: "t",
      start: "<sc-if",
    },
  );
  assert.equal(jsx, '<>{on ? (<><p>{"a"}</p><p>{"b"}</p></>) : null}</>');
});

test("unknown constructs and computed fills are refused", () => {
  assert.throws(() => lift("<x-dc><sc-else></sc-else></x-dc>"), /not liftable/);
  assert.throws(
    () => lift("<x-dc><b>{{ a + b }}</b></x-dc>"),
    /plain value paths/,
  );
  assert.throws(
    () => lift('<x-dc><b style-hover="{{ s }}"></b></x-dc>'),
    /static/,
  );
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

test("an expression can begin before its first string, at `from` (RS-DF-16)", () => {
  const source = '{ off: ok ? "a" : OFF, next: 2 }';
  assert.equal(
    scanCode(source, "off: ok ?", { expression: true, from: "ok" }),
    'ok ? "a" : OFF',
  );
});

test("an explicit close tag on a void element is ignored, as HTML does (RS-DF-10)", () => {
  const html =
    '<label data-x="1"><input type="checkbox" checked="{{ on }}"></input><span>Text</span></label>';
  const root = tree(regionTokens(html, '<label data-x="1">'));
  assert.equal(root.tag, "label");
  assert.deepEqual(
    root.children.map((child) => child.tag),
    ["input", "span"],
  );
  assert.throws(
    () => tree(regionTokens("<div><span></div></span>", "<div>")),
    /closes/,
  );
});
