// Run with a Script to Timeline checkout path. See docs/design/287-front-door.md.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// These packages define the shared browser, agent, and control entry points.
const packages = [
  "project-service-host",
  "project-documents",
  "project-builds",
  "project-collaboration",
];
const address =
  /^\/(?:authoring|api|v1|projects|next|front-door|research|agent)(?:[/?-]|$)|^\/[\w/.-]+\.(?:js|css|ttf|png|svg)$|^\/(?:classic)?$/u;
const plain = /^\/(?:[\w.:-]+\/)*[\w.:-]*$/u;
const pathExpression = /^(?:path|pathname|target|route|\w+\.pathname)$/u;
const uuid =
  /\[(?:0-9a-f(?:A-F)?|a-f(?:A-F)?0-9)\](?:\{8\}\(\?:-\[(?:0-9a-f(?:A-F)?|a-f(?:A-F)?0-9)\]\{4\}\)\{3\}-\[(?:0-9a-f(?:A-F)?|a-f(?:A-F)?0-9)\]\{12\})|\[(?:0-9a-f|a-f(?:A-F)?0-9)-\]\{36\}/gu;

// Expand the finite branches and optional segments used by the route patterns.
// Keep patterns with a more general grammar in the snapshot as written.
function examples(pattern) {
  const parts = pattern
    .slice(1, -1)
    .replaceAll("\\.", ".")
    .replace(uuid, ":id")
    .replaceAll("[^/]+", ":id")
    .replace(/\[1-9\](?:\[0-9\]|\\d)\*|\[0-9\]\+/gu, ":n");
  if (/[^\w./:|()?-]/u.test(parts)) return [];
  let at = 0;
  function alternatives() {
    const result = [];
    for (;;) {
      let paths = [""];
      while (at < parts.length && !")|".includes(parts[at])) {
        let part = [parts[at]];
        if (parts[at] === "(") {
          at += parts.startsWith("(?:", at) ? 3 : 1;
          part = alternatives();
          if (parts[at] !== ")") return [];
        }
        at += 1;
        if (parts[at] === "?") {
          part.push("");
          at += 1;
        }
        paths = paths.flatMap((prefix) =>
          part.map((suffix) => prefix + suffix),
        );
      }
      result.push(...paths);
      if (parts[at] !== "|") return result;
      at += 1;
    }
  }
  const paths = alternatives();
  return at === parts.length && paths.every((path) => plain.test(path))
    ? paths
    : [];
}

function declarations(file) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const constants = new Map();
  function walk(visit, node = source) {
    visit(node);
    node.forEachChild((child) => walk(visit, child));
  }
  walk((node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    )
      constants.set(node.name.text, node.initializer);
  });
  function literal(node, seen = new Set()) {
    if (!node || seen.has(node)) return undefined;
    if (ts.isStringLiteralLike(node)) return node.text;
    seen = new Set(seen).add(node);
    if (ts.isIdentifier(node)) return literal(constants.get(node.text), seen);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const left = literal(node.left, seen),
        right = literal(node.right, seen);
      return left === undefined || right === undefined
        ? undefined
        : left + right;
    }
    if (ts.isTemplateExpression(node)) {
      let result = node.head.text;
      for (const span of node.templateSpans) {
        const value = literal(span.expression, seen);
        if (value === undefined) return undefined;
        result += value + span.literal.text;
      }
      return result;
    }
  }
  const found = new Set();
  walk((node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /_(?:PATH|ROUTE)$/u.test(node.name.text) &&
      ts.isVariableStatement(node.parent.parent) &&
      node.parent.parent.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      )
    ) {
      const path = literal(node.initializer);
      if (path && plain.test(path)) found.add(path);
    }
    if (
      ts.isBinaryExpression(node) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ].includes(node.operatorToken.kind)
    ) {
      for (const [side, value] of [
        [node.left, node.right],
        [node.right, node.left],
      ]) {
        const compared = side.getText(source);
        const path = literal(value);
        // Generated assets have names but no corresponding file in browser/next.
        if (
          file.endsWith("/next-assets.ts") &&
          compared === "name" &&
          path &&
          /^[\w.-]+\.(?:js|css)$/u.test(path)
        )
          found.add(`/next/${path}`);
        if (!pathExpression.test(compared)) continue;
        if (path && plain.test(path)) {
          // The authoring dispatcher compares commands after removing its prefix.
          const prefix =
            file.endsWith("/authoring.ts") &&
            compared === "path" &&
            /^\/[a-z][a-z-]*(?:\/undo)?$/u.test(path)
              ? "/authoring"
              : "";
          found.add(prefix + path);
        }
      }
    }
    let pattern;
    if (ts.isRegularExpressionLiteral(node))
      pattern = node.text.slice(1, node.text.lastIndexOf("/"));
    if (
      ts.isNewExpression(node) &&
      node.expression.getText(source) === "RegExp"
    )
      pattern = literal(node.arguments?.[0]);
    if (pattern?.startsWith("^")) {
      pattern = pattern.replaceAll("\\/", "/");
      if (pattern.startsWith("^/") && !pattern.startsWith("^/activeDraft/")) {
        const paths = pattern.endsWith("$") ? examples(pattern) : [];
        for (const path of paths.length ? paths : [pattern]) found.add(path);
      }
    }
    if (
      ts.isStringLiteralLike(node) &&
      plain.test(node.text) &&
      address.test(node.text)
    )
      found.add(node.text);
  });
  return found;
}

const checkout = process.argv[2] ?? process.env.VERA_AUTHORING_CHECKOUT;
if (!checkout)
  throw new Error(
    "Pass a Script to Timeline checkout or set VERA_AUTHORING_CHECKOUT.",
  );
const require = createRequire(resolve(checkout, "package.json"));
const ts = require("typescript");
const inventory = new Set();
for (const name of packages) {
  const root = resolve(checkout, "packages", name, "src");
  for (const file of readdirSync(root, { recursive: true }).filter((file) =>
    file.endsWith(".ts"),
  )) {
    for (const path of declarations(join(root, file))) {
      // The browser handler removes /authoring. Some of its requests then
      // go to the same dispatchers that own /v1.
      if (/^\/(?:projects|research)\//u.test(path))
        inventory.add("/authoring" + path);
      else inventory.add(path);
      if (path.startsWith("/v1/projects/"))
        inventory.add("/authoring" + path.slice(3));
    }
  }
}

// The next editor serves files by directory lookup. Ask Authoring's actual
// handler which candidates exist, including virtual assets and bundled faces.
const { tsImport } = require("tsx/esm/api");
const host = resolve(checkout, "packages/project-service-host");
const next = join(host, "browser/next");
const directory = pathToFileURL(`${next}/`);
const { serveNextAsset } = await tsImport(
  pathToFileURL(join(host, "src/next-assets.ts")).href,
  import.meta.url,
);
const { INTER_FACES } = await tsImport(
  pathToFileURL(join(host, "src/next-font.ts")).href,
  import.meta.url,
);
const candidates = new Set([
  "/next",
  "/next/",
  ...readdirSync(next, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `/next/${encodeURIComponent(entry.name)}`),
  ...INTER_FACES.map(({ name }) => `/next/fonts/${name}.ttf`),
  ...[...inventory].filter((path) => path.startsWith("/next/")),
]);
for (const path of candidates) {
  const response = await serveNextAsset(
    new Request(`http://127.0.0.1${path}`),
    directory,
  );
  if (response?.ok || response?.status === 308) inventory.add(path);
  else inventory.delete(path);
}
process.stdout.write(JSON.stringify([...inventory].sort(), null, 2) + "\n");
