/**
 * Structure check for lifted regions (RS-DF-04, #252): proves a generated
 * component renders the design's page structure. The design side expands the
 * template with every <sc-if> true and every <sc-for> once; the app side is the
 * generated component rendered to static markup with matching sample values.
 * Both become the same canonical lines: tags, attributes (not class or style,
 * which the pixel gate covers) and text. Repository-neutral, like core.mjs.
 */
import { decode, keepsText, regionTokens, tree } from "./core.mjs";

const BOOLEAN = new Set(
  "disabled checked selected hidden readonly required multiple autofocus open".split(
    " ",
  ),
);
const DROPPED = /^(hint-|style|on[A-Z]|ref$|class$)/;

/** Values for a lifted shape: lists of one, conditions true, text "x". */
export function sampleValues(shape) {
  const value = (node) => {
    if (node.item) return [value(node.item)];
    if (node.fields.size)
      return Object.fromEntries(
        [...node.fields].map(([name, field]) => [name, value(field)]),
      );
    const leaves = [...node.leaves].join(" ");
    if (/\["on[A-Z]/.test(leaves)) return () => {};
    if (leaves.includes('["ref"]')) return undefined;
    return leaves === "unknown" || leaves === "" ? true : "x";
  };
  return Object.fromEntries(
    [...shape.fields].map(([name, field]) => [name, value(field)]),
  );
}

function element(tag, attrs = {}, children = []) {
  return { tag, attrs, children };
}

function fillText(text) {
  return text
    .split(/\{\{\s*.*?\s*\}\}/)
    .flatMap((part, index) => [
      ...(index ? [element("span", {}, ["x"])] : []),
      decode(part),
    ]);
}

function expand(node, slots) {
  if (node.type === "text")
    return keepsText(node.text) ? fillText(node.text) : [];
  if (slots.has(node.at))
    return [element("lift-slot", { name: slots.get(node.at) })];
  const children = () => node.children.flatMap((child) => expand(child, slots));
  if (["x-dc", "sc-if", "sc-for"].includes(node.tag)) return children();
  const name = node.attrs.find((attr) => attr.name === "name")?.value;
  if (node.tag === "dc-import")
    return [element("div", { "data-sc-name": name }, [element("lift-import")])];
  const attrs = {};
  for (const { name: attr, value } of node.attrs)
    if (!DROPPED.test(attr))
      attrs[attr] = decode(value.replace(/\{\{\s*.*?\s*\}\}/g, "x"));
  return [element(node.tag, attrs, children())];
}

/** The design region's canonical structure, every branch shown once. */
export function designStructure(html, region) {
  const slots = new Map(
    Object.entries(region.slots ?? {}).map(([name, start]) => [
      html.indexOf(start),
      name,
    ]),
  );
  return lines(expand(tree(regionTokens(html, region.start)), slots));
}

/** The canonical structure of rendered static markup. */
export function markupStructure(markup) {
  const toNode = (node) => {
    if (node.type === "text") return [decode(node.text)];
    // React's server renderer adds image preloads; the browser DOM has none.
    if (node.tag === "link") return [];
    const attrs = Object.fromEntries(
      node.attrs.map(({ name, value }) => [name, decode(value)]),
    );
    let children = node.children.flatMap(toNode);
    if (node.tag === "textarea" && !("value" in attrs) && children.length) {
      attrs.value = children.join("");
      children = [];
    }
    return [element(node.tag, attrs, children)];
  };
  return lines(
    toNode(tree(regionTokens(`<x-dc>${markup}</x-dc>`, "<x-dc>"))).flatMap(
      (root) => root.children,
    ),
  );
}

function lines(nodes, depth = 0, out = []) {
  let text = "";
  const flush = () => {
    if (text) out.push(`${"  ".repeat(depth)}${JSON.stringify(text)}`);
    text = "";
  };
  for (const node of nodes) {
    if (typeof node === "string") {
      text += node;
      continue;
    }
    flush();
    const attrs = Object.entries(node.attrs)
      .filter(([name]) => !DROPPED.test(name))
      .filter(([name]) => !(node.tag === "select" && name === "value"))
      .filter(([name]) => !(node.tag === "option" && name === "selected"))
      // The HTML parser lowercases attribute names (React writes inputMode).
      .map(([name, value]) => [name.toLowerCase(), value])
      .map(([name, value]) =>
        BOOLEAN.has(name) ? name : `${name}=${JSON.stringify(value)}`,
      )
      .sort();
    out.push(`${"  ".repeat(depth)}<${[node.tag, ...attrs].join(" ")}>`);
    lines(node.children, depth + 1, out);
  }
  flush();
  return out;
}
