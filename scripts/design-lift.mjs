#!/usr/bin/env node
/**
 * Design lift (RS-DF-03, #251): copies a region's markup, styles and value code
 * out of a locked Claude Design file into generated app code, so the app renders
 * what the design renders instead of a hand-made copy.
 *
 *   node scripts/design-lift.mjs           write the generated files
 *   node scripts/design-lift.mjs --check   fail if they are stale
 *
 * The design file must match its locked hash in design/fidelity/references.json.
 * The design's template language: {{ expr }} fills, <sc-if value>, inline
 * style strings, and style-hover / style-focus, which its runtime turns into
 * `:hover` / `:focus` rules marked !important, and every text fill wrapped in
 * <span class="sc-interp">. The lift reproduces each of these.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import prettier from "prettier";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const LIFTS = [
  {
    id: "sources-row",
    design: "research-r14",
    file: "Research App r14.dc.html",
    // The row inside <sc-for list="{{ srows }}" as="r">.
    start: '<div role="listitem" data-srow="{{ r.id }}"',
    component: "LiftedSourceRow",
    props: { r: "LiftedSourceRowValues", sWide: "boolean", sNarrow: "boolean" },
    valuesModule: "./sources-row-values.ts",
    // Value code the template's fills come from, copied verbatim.
    code: [
      { name: "ACC", start: "const ACC = " },
      { name: "thumb", start: "function thumb(" },
      { name: "sKey", start: "const sKey = " },
      { name: "stStyle", start: "const stStyle = " },
      {
        name: "rowStyle",
        start: 'style: "display:grid;grid-template-columns:',
        expression: "x",
      },
    ],
    codeParameters: ["sWide"],
    out: "apps/web/src/lifted/sources-row",
  },
];

const EXPRESSION = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const FILL = /\{\{\s*(.*?)\s*\}\}/g;
const VOID = new Set(["img", "input", "br", "hr"]);
const DROPPED = new Set(["hint-placeholder-val", "hint-placeholder-count"]);
const RENAMED = { class: "className", for: "htmlFor", tabindex: "tabIndex" };

function fail(message) {
  throw new Error(`design-lift: ${message}`);
}

function expression(text, where) {
  if (!EXPRESSION.test(text))
    fail(`${where}: only plain value paths can be lifted, not "${text}"`);
  return text;
}

/** The whole-value fill of an attribute ("{{ r.style }}"), or null. */
function wholeFill(value) {
  const match = /^\{\{\s*(.*?)\s*\}\}$/.exec(value);
  return match ? match[1] : null;
}

/** Tokenize the region: the start tag through its matching close tag. */
export function regionTokens(html, start) {
  const at = html.indexOf(start);
  if (at < 0) fail(`region start not found: ${start}`);
  if (html.indexOf(start, at + 1) >= 0) fail(`region start is not unique`);
  const pattern =
    /<!--[\s\S]*?-->|<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[\w:.-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gy;
  pattern.lastIndex = at;
  const tokens = [];
  let depth = 0;
  for (;;) {
    const match = pattern.exec(html);
    if (!match) fail(`unreadable markup near ${pattern.lastIndex}`);
    const [, close, open, attributes, selfClosing, text] = match;
    if (text !== undefined) tokens.push({ type: "text", text });
    else if (open) {
      const attrs = [...attributes.matchAll(/([\w:.-]+)(?:="([^"]*)")?/g)].map(
        ([, name, value]) => ({ name, value: value ?? "" }),
      );
      const isVoid = VOID.has(open) || selfClosing === "/";
      tokens.push({ type: "open", tag: open, attrs, isVoid });
      if (!isVoid) depth += 1;
    } else if (close) {
      tokens.push({ type: "close", tag: close });
      depth -= 1;
    }
    if (depth === 0) return tokens;
  }
}

/** Build a tree from the tokens. */
export function tree(tokens) {
  const root = { tag: "#root", attrs: [], children: [] };
  const stack = [root];
  for (const token of tokens) {
    const parent = stack.at(-1);
    if (token.type === "text") parent.children.push(token);
    else if (token.type === "open") {
      const node = { tag: token.tag, attrs: token.attrs, children: [] };
      parent.children.push(node);
      if (!token.isVoid) stack.push(node);
    } else {
      const node = stack.pop();
      if (node.tag !== token.tag) fail(`</${token.tag}> closes <${node.tag}>`);
    }
  }
  return root.children[0];
}

function jsxText(text, where) {
  // Whitespace that only lays out the template's source lines renders nothing.
  if (!text.trim() && text.includes("\n")) return [];
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(FILL)) {
    if (match.index > last)
      parts.push(`{${JSON.stringify(text.slice(last, match.index))}}`);
    parts.push(
      `<span className="sc-interp">{${expression(match[1], where)}}</span>`,
    );
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(`{${JSON.stringify(text.slice(last))}}`);
  return parts;
}

function emit(node, rules, where) {
  if (node.type === "text") return jsxText(node.text, where).join("");
  const children = node.children.map((child) => emit(child, rules, where));
  if (node.tag === "sc-if") {
    const value = node.attrs.find((attr) => attr.name === "value");
    const test = expression(wholeFill(value?.value ?? "") ?? "", where);
    return `{${test} ? (<>${children.join("")}</>) : null}`;
  }
  if (node.tag.startsWith("sc-"))
    fail(`${where}: <${node.tag}> is not liftable`);
  const attributes = [];
  const classes = [];
  for (const { name, value } of node.attrs) {
    if (DROPPED.has(name)) continue;
    const fill = wholeFill(value);
    if (name === "style-hover" || name === "style-focus") {
      if (fill) fail(`${where}: ${name} must be static`);
      const className = `lift-${rules.prefix}-${rules.list.length}`;
      const pseudo = name === "style-hover" ? "hover" : "focus";
      rules.list.push(`.${className}:${pseudo} { ${important(value)} }`);
      classes.push(className);
    } else if (name === "style") {
      attributes.push(
        `style={css(${fill ? expression(fill, where) : JSON.stringify(value)})}`,
      );
    } else if (/^on[A-Z]/.test(name)) {
      if (!fill) fail(`${where}: ${name} must be a fill`);
      attributes.push(`${name}={${expression(fill, where)}}`);
    } else {
      const jsxName = RENAMED[name] ?? name;
      if (fill) attributes.push(`${jsxName}={${expression(fill, where)}}`);
      else if (value.includes("{{")) fail(`${where}: partial fill in ${name}`);
      else attributes.push(`${jsxName}=${JSON.stringify(value)}`);
    }
  }
  if (classes.length) attributes.push(`className="${classes.join(" ")}"`);
  const open = `<${node.tag}${attributes.map((attr) => ` ${attr}`).join("")}`;
  if (VOID.has(node.tag)) return `${open} />`;
  return `${open}>${children.join("")}</${node.tag}>`;
}

/** The design runtime's rule body: each declaration marked !important. */
function important(declarations) {
  return declarations
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `${part} !important;`)
    .join(" ");
}

/** One JavaScript statement or expression, scanned to its end. */
export function scanCode(source, startText, { expression: asExpression } = {}) {
  const at = source.indexOf(startText);
  if (at < 0) fail(`code not found: ${startText}`);
  if (source.indexOf(startText, at + 1) >= 0)
    fail(`code start is not unique: ${startText}`);
  let index = asExpression ? at + startText.indexOf('"') : at;
  const begin = index;
  const closers = [];
  for (; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"' || char === "'" || char === "`") {
      for (index += 1; source[index] !== char; index += 1)
        if (source[index] === "\\") index += 1;
      continue;
    }
    if ("([{".includes(char)) closers.push(")]}"["([{".indexOf(char)]);
    else if (")]}".includes(char)) {
      if (!closers.length) {
        if (asExpression) return source.slice(begin, index).trim();
        fail(`unbalanced code: ${startText}`);
      }
      if (closers.pop() !== char) fail(`mismatched code: ${startText}`);
      if (!closers.length && char === "}" && startText.startsWith("function"))
        return source.slice(begin, index + 1);
    } else if (
      !closers.length &&
      (char === ";" || (asExpression && char === ","))
    )
      return source.slice(begin, asExpression ? index : index + 1).trim();
  }
  fail(`code never ends: ${startText}`);
}

async function lockedDesign(lift) {
  const references = JSON.parse(
    await readFile(path.join(ROOT, "design/fidelity/references.json"), "utf8"),
  );
  const design = references.designs.find(({ id }) => id === lift.design);
  if (!design) fail(`unknown design ${lift.design}`);
  const locked = design.source.files[lift.file];
  if (!locked) fail(`${lift.file} is not a locked file of ${lift.design}`);
  const relative = path.join(design.source.root, lift.file);
  const bytes = await readFile(path.join(ROOT, relative));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== locked.sha256) fail(`${relative} does not match its lock`);
  return { html: bytes.toString("utf8"), relative, sha256 };
}

function lineOf(html, text) {
  return html.slice(0, html.indexOf(text)).split("\n").length;
}

export async function liftFiles(lift) {
  const { html, relative, sha256 } = await lockedDesign(lift);
  const source = `${relative} (sha256 ${sha256.slice(0, 12)})`;
  const tokens = regionTokens(html, lift.start);
  const rules = { prefix: lift.id, list: [] };
  const jsx = emit(tree(tokens), rules, lift.id);
  const header = (what) =>
    `// GENERATED by scripts/design-lift.mjs from ${what}. Do not edit: run \`npm run design:lift\`.\n`;
  const props = Object.entries(lift.props);
  const component = `${header(`${source}, line ${lineOf(html, lift.start)}`)}
import type { CSSProperties } from "react";

import type { ${[...new Set(props.map(([, type]) => type))].filter((type) => /^[A-Z]/.test(type)).join(", ")} } from "${lift.valuesModule}";
import "./${path.basename(lift.out)}.generated.css";

const parsed = new Map<string, CSSProperties>();

/** The design's inline style string as a React style (values stay strings). */
function css(text: string): CSSProperties {
  let style = parsed.get(text);
  if (!style) {
    style = {};
    for (const declaration of text.split(";")) {
      const colon = declaration.indexOf(":");
      if (colon < 0) continue;
      const name = declaration.slice(0, colon).trim();
      const key = name.startsWith("--")
        ? name
        : name
            .replace(/^-(webkit|moz|ms)-/, (_, vendor: string) => \`\${vendor.charAt(0).toUpperCase()}\${vendor.slice(1)}-\`)
            .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
      (style as Record<string, string>)[key] = declaration.slice(colon + 1).trim();
    }
    parsed.set(text, style);
  }
  return style;
}

export function ${lift.component}({ ${props.map(([name]) => name).join(", ")} }: { ${props.map(([name, type]) => `${name}: ${type}`).join("; ")} }) {
  return (${jsx});
}
`;
  const styles = `/* GENERATED by scripts/design-lift.mjs from ${source}. Do not edit. */\n${rules.list.join("\n")}\n`;
  const pieces = lift.code.map(({ name, start, expression: parameter }) => {
    const code = scanCode(html, start, { expression: Boolean(parameter) });
    const line = lineOf(html, start);
    return parameter
      ? `  // line ${line}\n  const ${name} = (${parameter}) => ${code};`
      : `  // line ${line}\n  ${code}`;
  });
  const code = `${header(source)}// @ts-nocheck -- the design's own code, copied verbatim; ${lift.valuesModule} types it.
export function liftedCode(${lift.codeParameters.join(", ")}) {
${pieces.join("\n")}
  return { ${lift.code.map(({ name }) => name).join(", ")} };
}
`;
  const config = await prettier.resolveConfig(
    path.join(ROOT, `${lift.out}.tsx`),
  );
  return [
    [
      `${lift.out}.generated.tsx`,
      await prettier.format(component, { ...config, parser: "typescript" }),
    ],
    [
      `${lift.out}.generated.css`,
      await prettier.format(styles, { ...config, parser: "css" }),
    ],
    [
      `${lift.out}-code.generated.ts`,
      await prettier.format(code, { ...config, parser: "typescript" }),
    ],
  ];
}

async function main() {
  const check = process.argv.includes("--check");
  const stale = [];
  for (const lift of LIFTS) {
    for (const [file, content] of await liftFiles(lift)) {
      const target = path.join(ROOT, file);
      const current = await readFile(target, "utf8").catch(() => null);
      if (current === content) continue;
      if (check) stale.push(file);
      else {
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content);
        console.log(`wrote ${file}`);
      }
    }
  }
  if (stale.length) {
    console.error(
      `design-lift: stale generated files (run npm run design:lift):\n  ${stale.join("\n  ")}`,
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
