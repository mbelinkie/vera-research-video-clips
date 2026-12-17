/**
 * Design lift core (RS-DF-04, #252). Turns a region of a locked Claude Design
 * file (`.dc.html`) into a React component the app fills with real data, so the
 * app renders what the design renders instead of a hand-made copy.
 *
 * Repository-neutral: every path and region comes from the caller's config
 * (see scripts/design-lift.mjs and design/lift.json in the Research repo), so
 * another repo (Timeline, milestone 3) can reuse this file unchanged.
 *
 * It reproduces the design runtime (support.js) construct by construct:
 * - `{{ path }}` text fills: a string or number becomes <span class="sc-interp">,
 *   null and booleans render nothing, a React node renders as itself (a fill-in
 *   slot the app can put any component into);
 * - attribute fills, whole (`{{ x }}`) or partial (`a {{ x }} b`);
 * - inline style strings, and `style-hover` / `style-focus` (any `style-*`),
 *   which become generated CSS rules marked !important, never runtime styles;
 * - <sc-if value>, <sc-for list as> (with $index);
 * - <dc-import name> (an imported component): the design's host <div> with its
 *   position style, and inside it the component the app passes in;
 * - per-region `slots`: a subtree replaced by a ReactNode prop.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import prettier from "prettier";

const EXPRESSION = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const FILL = /\{\{\s*(.*?)\s*\}\}/g;
const VOID = new Set(["img", "input", "br", "hr", "meta", "link", "source"]);
const RENAMED = {
  class: "className",
  for: "htmlFor",
  tabindex: "tabIndex",
  inputmode: "inputMode",
};
// Typed as numbers in React; a static "-1" renders the same as {-1}.
const NUMERIC = new Set(
  "tabIndex rows cols size maxLength aria-level aria-valuemin aria-valuemax aria-valuenow".split(
    " ",
  ),
);
// The runtime's host-position props of an imported component's style.
const HOST_STYLE = new Set(
  "position left right top bottom inset width height z-index transform".split(
    " ",
  ),
);
const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function fail(message) {
  throw new Error(`design-lift: ${message}`);
}

export function decode(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] !== "#")
      return ENTITIES[name] ?? fail(`unknown entity ${whole}`);
    return String.fromCodePoint(
      name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1)),
    );
  });
}

/** The whole-value fill of an attribute ("{{ r.style }}"), or null. */
function wholeFill(value) {
  const match = /^\{\{\s*(.*?)\s*\}\}$/.exec(value);
  return match ? match[1] : null;
}

/** Tokenize the region: the start tag through its matching close tag. */
export function regionTokens(html, start) {
  const at = uniqueIndex(html, start, "region start");
  const pattern =
    /<!--[\s\S]*?-->|<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[\w:.-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gy;
  pattern.lastIndex = at;
  const tokens = [];
  let depth = 0;
  for (;;) {
    const from = pattern.lastIndex;
    const match = pattern.exec(html);
    if (!match) fail(`unreadable markup near ${pattern.lastIndex}`);
    const [, close, open, attributes, selfClosing, text] = match;
    if (text !== undefined) tokens.push({ type: "text", text });
    else if (open) {
      const attrs = [...attributes.matchAll(/([\w:.-]+)(?:="([^"]*)")?/g)].map(
        ([, name, value]) => ({ name, value: value ?? "" }),
      );
      const isVoid = VOID.has(open) || selfClosing === "/";
      tokens.push({ type: "open", tag: open, attrs, isVoid, at: from });
      if (!isVoid) depth += 1;
    } else if (close) {
      // HTML ignores an explicit close tag on a void element (`</input>`,
      // which TL1104 r2 writes); so does the lift.
      if (VOID.has(close)) continue;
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
      const { tag, attrs, at } = token;
      const node = { tag, attrs, at, children: [] };
      parent.children.push(node);
      if (!token.isVoid) stack.push(node);
    } else {
      const node = stack.pop();
      if (node.tag !== token.tag) fail(`</${token.tag}> closes <${node.tag}>`);
    }
  }
  return root.children[0];
}

function uniqueIndex(text, needle, what) {
  const at = text.indexOf(needle);
  if (at < 0) fail(`${what} not found: ${needle}`);
  if (text.indexOf(needle, at + 1) >= 0)
    fail(`${what} is not unique: ${needle}`);
  return at;
}

/** Whether the runtime keeps a text node: whitespace without a space is dropped. */
export function keepsText(text) {
  return Boolean(text.trim()) || text.includes(" ") || text.includes("{{");
}

export function pascal(name) {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join("");
}

// ---- value shape: what the template reads, typed by how it reads it --------

function shapeNode() {
  return { leaves: new Set(), fields: new Map(), item: null };
}

function shapeAt(context, path) {
  const [root, ...rest] = path.split(".");
  const scope = context.scopes.findLast((entry) => entry.name === root);
  let node = scope ? scope.item : context.root.fields.get(root);
  if (!scope && !node) context.root.fields.set(root, (node = shapeNode()));
  for (const field of rest) {
    if (!node.fields.has(field)) node.fields.set(field, shapeNode());
    node = node.fields.get(field);
  }
  return node;
}

function use(context, text, leaf) {
  if (!EXPRESSION.test(text))
    fail(
      `${context.where}: only plain value paths can be lifted, not "${text}"`,
    );
  if (text === "$index" || text.startsWith("$index.")) {
    context.scopes.at(-1).index = true;
    return text;
  }
  const node = shapeAt(context, text);
  if (leaf) node.leaves.add(leaf);
  return text;
}

export function shapeType(node) {
  const parts = [...node.leaves].filter((leaf) => leaf !== "unknown");
  if (node.item) parts.push(`readonly (${shapeType(node.item)})[]`);
  if (node.fields.size)
    parts.push(
      `{ ${[...node.fields].map(([name, field]) => `${name}: ${shapeType(field)}`).join("; ")} }`,
    );
  return parts.length ? parts.join(" & ") : "unknown";
}

// ---- markup -------------------------------------------------------------------

function jsxText(text, context) {
  if (!keepsText(text)) return [];
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(FILL)) {
    if (match.index > last)
      parts.push(`{${JSON.stringify(decode(text.slice(last, match.index)))}}`);
    parts.push(`{fill(${use(context, match[1], "ReactNode")})}`);
    last = match.index + match[0].length;
  }
  if (last < text.length)
    parts.push(`{${JSON.stringify(decode(text.slice(last)))}}`);
  return parts;
}

/** An attribute value as a JSX expression: a fill, a template, or a string. */
function attributeValue(value, context, leaf) {
  const fill = wholeFill(value);
  if (fill) return use(context, fill, leaf);
  if (!value.includes("{{")) return JSON.stringify(decode(value));
  const parts = value.split(/\{\{\s*(.*?)\s*\}\}/);
  return `\`${parts
    .map((part, index) =>
      index % 2
        ? `\${${use(context, part, "string | number")} ?? ""}`
        : decode(part).replace(/[`\\$]/g, "\\$&"),
    )
    .join("")}\``;
}

function emitChildren(node, context) {
  return node.children.map((child) => emit(child, context)).join("");
}

function emit(node, context) {
  if (node.type === "text") return jsxText(node.text, context).join("");
  const slot = context.slots.get(node.at);
  if (slot) {
    slot.used = true;
    return `{${slot.name}}`;
  }
  const attr = (name) => node.attrs.find((entry) => entry.name === name);
  if (node.tag === "x-dc") return `<>${emitChildren(node, context)}</>`;
  if (node.tag === "sc-if") {
    const test = wholeFill(attr("value")?.value ?? "");
    if (!test) fail(`${context.where}: <sc-if> needs value="{{ path }}"`);
    use(context, test, "unknown");
    return `{${test} ? (<>${emitChildren(node, context)}</>) : null}`;
  }
  if (node.tag === "sc-for") {
    const list = wholeFill(attr("list")?.value ?? "");
    if (!list) fail(`${context.where}: <sc-for> needs list="{{ path }}"`);
    const as = attr("as")?.value || "item";
    const owner = shapeAt(context, use(context, list));
    owner.item ??= shapeNode();
    const scope = { name: as, item: owner.item, index: false };
    context.scopes.push(scope);
    const children = emitChildren(node, context);
    const field = context.listKeys[list];
    const key = field
      ? use(context, `${as}.${field}`, "string | number")
      : undefined;
    // A React record key cannot be boolean, even if the same value is also
    // emitted as a data attribute (which permits booleans).
    if (key) shapeAt(context, key).leaves.delete("string | number | boolean");
    context.scopes.pop();
    const index = scope.index ? "$index" : "index";
    return `{list(${list}).map((${as}${!key || scope.index ? `, ${index}` : ""}) => (<Fragment key={${key ?? index}}>${children}</Fragment>))}`;
  }
  if (node.tag === "dc-import") return emitImport(node, context);
  if (node.tag.startsWith("sc-") || node.tag.includes("-"))
    fail(`${context.where}: <${node.tag}> is not liftable`);
  const children = node.children.map((child) => emit(child, context));
  const attributes = [];
  const classes = [];
  for (const { name, value } of node.attrs) {
    if (name.startsWith("hint-")) continue;
    if (name.startsWith("style-")) {
      if (value.includes("{{"))
        fail(`${context.where}: ${name} must be static`);
      classes.push(pseudoRule(name.slice(6), value, context));
    } else if (name === "style")
      attributes.push(
        `style={css(${attributeValue(value, context, "string")})}`,
      );
    else if (/^on[A-Z]/.test(name) || name === "ref") {
      const fill = wholeFill(value);
      if (!fill) fail(`${context.where}: ${name} must be a fill`);
      attributes.push(
        `${name}={${use(context, fill, domType(node.tag, name))}}`,
      );
    } else {
      const jsxName = RENAMED[name] ?? name;
      const fill = wholeFill(value);
      const fallback = { value: ' ?? ""', checked: " ?? false" }[name] ?? "";
      const expression = attributeValue(
        value,
        context,
        domType(node.tag, jsxName),
      );
      const numeric = NUMERIC.has(jsxName) && /^-?\d+(\.\d+)?$/.test(value);
      attributes.push(
        fill || value.includes("{{")
          ? `${jsxName}={${expression}${fill ? fallback : ""}}`
          : numeric
            ? `${jsxName}={${value}}`
            : `${jsxName}=${expression}`,
      );
    }
  }
  if (classes.length) attributes.push(`className="${classes.join(" ")}"`);
  const open = `<${node.tag}${attributes.map((entry) => ` ${entry}`).join("")}`;
  if (VOID.has(node.tag)) return `${open} />`;
  return `${open}>${children.join("")}</${node.tag}>`;
}

function domType(tag, name) {
  return name.startsWith("data-")
    ? "string | number | boolean"
    : `ComponentProps<"${tag}">["${name}"]`;
}

/** The runtime's pseudo-class sheet: `.cls:hover { decl !important; }`. */
function pseudoRule(pseudo, declarations, context) {
  const className = `lift-${context.id}-${context.rules.length}`;
  const element = pseudo === "before" || pseudo === "after";
  const body = declarations
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `${part}${element ? "" : " !important"};`)
    .join(" ");
  context.rules.push(
    `.${className}:${element ? ":" : ""}${pseudo} { ${body} }`,
  );
  return className;
}

/** An imported design component: its host <div>, then the app's component. */
function emitImport(node, context) {
  const name = node.attrs.find((entry) => entry.name === "name")?.value;
  if (!name) fail(`${context.where}: <dc-import> needs a name`);
  const prop = context.imports[name] ?? pascal(name);
  const used = context.used.get(prop) ?? new Map();
  context.used.set(prop, used);
  let hostStyle = "";
  const props = [];
  for (const { name: attrName, value } of node.attrs) {
    if (attrName === "name" || attrName.startsWith("hint-")) continue;
    if (attrName === "style") {
      if (value.includes("{{"))
        fail(`${context.where}: import style must be static`);
      hostStyle = value
        .split(";")
        .filter((part) => HOST_STYLE.has(part.split(":")[0].trim()))
        .join(";");
      continue;
    }
    const key = attrName.replace(/-([a-z])/g, (_, letter) =>
      letter.toUpperCase(),
    );
    props.push(`${key}={${attributeValue(value, context, "unknown")}}`);
    used.set(
      key,
      (used.get(key) ?? new Set()).add(wholeFill(value) ? "unknown" : "string"),
    );
  }
  const children = emitChildren(node, context);
  const style = hostStyle ? ` style={css(${JSON.stringify(hostStyle)})}` : "";
  return `<div className="sc-host" data-sc-name=${JSON.stringify(name)}${style}><${prop} ${props.join(" ")}${children ? `>${children}</${prop}>` : " />"}</div>`;
}

// ---- value code ---------------------------------------------------------------

/** One JavaScript statement or expression, scanned to its end. */
export function scanCode(
  source,
  startText,
  { expression: asExpression, from = '"' } = {},
) {
  const at = uniqueIndex(source, startText, "code start");
  // An expression begins at its first string, or at `from` when it starts
  // with a condition (`ok ? GOLD : OFF`).
  let index = asExpression ? at + startText.indexOf(from) : at;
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

// ---- files --------------------------------------------------------------------

/** A design file's text, refused unless it matches its lock in references.json. */
export async function lockedDesign(root, referencesPath, designId, file) {
  const references = JSON.parse(
    await readFile(path.join(root, referencesPath), "utf8"),
  );
  const design = references.designs.find(({ id }) => id === designId);
  if (!design) fail(`unknown design ${designId}`);
  const locked = design.source.files[file];
  if (!locked) fail(`${file} is not a locked file of ${designId}`);
  const relative = path.join(design.source.root, file);
  const bytes = await readFile(path.join(root, relative));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== locked.sha256) fail(`${relative} does not match its lock`);
  return { html: bytes.toString("utf8"), relative, sha256 };
}

function lineOf(html, text) {
  return html.slice(0, html.indexOf(text)).split("\n").length;
}

/** Lift one region of `html`: the component source, its CSS rules, its shape. */
export function liftRegion(design, region) {
  // A fill for a value the design hard-codes (its video's length, say): the
  // unique literal markup is lifted as the same markup with a {{ fill }}.
  let html = design;
  for (const [literal, filled] of Object.entries(region.fills ?? {})) {
    const at = uniqueIndex(html, literal, "fill");
    html = html.slice(0, at) + filled + html.slice(at + literal.length);
  }
  const context = {
    id: region.id,
    where: region.id,
    rules: [],
    root: shapeNode(),
    scopes: [],
    used: new Map(),
    imports: region.imports ?? {},
    listKeys: region.listKeys ?? {},
    slots: new Map(
      Object.entries(region.slots ?? {}).map(([name, start]) => [
        uniqueIndex(html, start, "slot start"),
        { name, used: false },
      ]),
    ),
  };
  const root = emit(tree(regionTokens(html, region.start)), context);
  // A region that starts at an <sc-if> renders its blocks as one fragment.
  const jsx = root.startsWith("{") ? `<>${root}</>` : root;
  for (const [, slot] of context.slots)
    if (!slot.used)
      fail(`${region.id}: slot ${slot.name} is outside the region`);
  const given = region.props ?? {};
  const props = [...context.root.fields]
    .filter(([name]) => !(name in given))
    .map(([name, node]) => [name, shapeType(node)]);
  for (const { name } of context.slots.values())
    props.push([name, "ReactNode"]);
  for (const [name, used] of context.used)
    props.push([
      name,
      `ComponentType<{ ${[...used].map(([key, types]) => `${key}: ${[...types].includes("unknown") ? "unknown" : "string"}`).join("; ")} }>`,
    ]);
  for (const [name, type] of Object.entries(given)) props.push([name, type]);
  return { jsx, rules: context.rules, props, shape: context.root };
}

async function format(text, parser, config) {
  return prettier.format(text, { ...config, parser });
}

/** The shared runtime every lifted component imports (one per output folder). */
export const RUNTIME = `import { isValidElement, type CSSProperties, type ReactNode } from "react";

const parsed = new Map<string, CSSProperties>();

/** The design's inline style string as a React style (values stay strings). */
export function css(text: string): CSSProperties {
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

/** A {{ fill }} as the design runtime renders it. */
export function fill(value: ReactNode): ReactNode {
  if (isValidElement(value) || Array.isArray(value)) return value;
  if (value === null || value === undefined || typeof value === "boolean") return null;
  return <span className="sc-interp">{String(value)}</span>;
}

/** An <sc-for> list: anything that is not an array renders nothing. */
export function list<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? value : [];
}
`;

/** Every generated file of a lift config, as [relative path, content] pairs. */
export async function liftFiles(root, config) {
  const files = [];
  const header = (what) =>
    `// GENERATED by the design lift from ${what}. Do not edit: run \`${config.command}\`.\n`;
  const prettierConfig = await prettier.resolveConfig(
    path.join(root, config.outDir, "x.tsx"),
  );
  const runtimeFile = path.join(config.outDir, "lift-runtime.generated.tsx");
  files.push([
    runtimeFile,
    await format(
      `${header("scripts/design-lift/core.mjs")}${RUNTIME}`,
      "typescript",
      prettierConfig,
    ),
  ]);
  for (const region of config.regions) {
    const { html, relative, sha256 } = await lockedDesign(
      root,
      region.references ?? config.references,
      region.design,
      region.file,
    );
    const source = `${relative} (sha256 ${sha256.slice(0, 12)})`;
    const out = path.join(config.outDir, region.out ?? region.id);
    const base = path.basename(out);
    const lifted = liftRegion(html, region);
    const typeImports = Object.entries(region.types ?? {})
      .map(
        ([module, names]) =>
          `import type { ${names.join(", ")} } from "${module}";\n`,
      )
      .join("");
    // An opening-tag fill may replace the region marker itself. Attribute
    // adaptations still originate at the original literal in the locked design.
    const sourceStart = html.includes(region.start)
      ? region.start
      : (Object.entries(region.fills ?? {}).find(([, filled]) =>
          filled.startsWith(region.start),
        )?.[0] ?? region.start);
    const component = `${header(`${source}, line ${lineOf(html, sourceStart)}`)}
import { Fragment, type ComponentProps, type ComponentType, type ReactNode } from "react";

${typeImports}import { css, fill, list } from "./lift-runtime.generated.tsx";
import "./${base}.generated.css";

export type ${region.component}Props = { ${lifted.props.map(([name, type]) => `${name}: ${type}`).join(";\n")} };

export function ${region.component}({ ${lifted.props.map(([name]) => name).join(", ")} }: ${region.component}Props) {
  return (${lifted.jsx});
}
`;
    files.push([
      `${out}.generated.tsx`,
      await format(component, "typescript", prettierConfig),
    ]);
    const styles = `/* GENERATED by the design lift from ${source}. Do not edit. */\n${lifted.rules.join("\n")}\n`;
    files.push([
      `${out}.generated.css`,
      await format(styles, "css", prettierConfig),
    ]);
    if (region.code) {
      const pieces = region.code.map(
        ({ name, start, expression: parameter, from }) => {
          const code = scanCode(html, start, {
            expression: Boolean(parameter),
            ...(from ? { from } : {}),
          });
          const line = lineOf(html, start);
          return parameter
            ? `  // line ${line}\n  const ${name} = (${parameter}) => ${code};`
            : `  // line ${line}\n  ${code}`;
        },
      );
      const code = `${header(source)}// @ts-nocheck -- the design's own code, copied verbatim; the region's values module types it.
export function liftedCode(${(region.codeParameters ?? []).join(", ")}) {
${pieces.join("\n")}
  return { ${region.code.map(({ name }) => name).join(", ")} };
}
`;
      files.push([
        `${out}-code.generated.ts`,
        await format(code, "typescript", prettierConfig),
      ]);
    }
  }
  return files;
}

/** Write the generated files, or with `check` list the stale ones. */
export async function runLift(root, config, { check = false } = {}) {
  const stale = [];
  for (const [file, content] of await liftFiles(root, config)) {
    const target = path.join(root, file);
    const current = await readFile(target, "utf8").catch(() => null);
    if (current === content) continue;
    stale.push(file);
    if (!check) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
  }
  return stale;
}
