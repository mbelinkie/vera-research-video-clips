import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type {
  CreateSourceRequest,
  ImportWebPageRequest,
  WebPageExtraction,
} from "@research-video/contracts";
import { inspectPublicUrl } from "./public-egress.ts";

type Metadata = Extract<
  ImportWebPageRequest,
  { mode: "extension" }
>["metadata"];
type Bibliography = CreateSourceRequest["bibliography"];

export function safePageUrl(raw: string): string | undefined {
  try {
    return inspectPublicUrl(raw).canonicalUrl;
  } catch {
    return undefined;
  }
}

function canonical(value: string | undefined, base: string | undefined) {
  if (!value || !base) return undefined;
  try {
    const candidate = safePageUrl(new URL(value, base).href);
    if (!candidate) return undefined;
    // The citation URL also identifies a source. A page cannot claim another site's source.
    const host = (url: string) => new URL(url).hostname.replace(/^www\./u, "");
    return host(candidate) === host(base) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || Array.isArray(value) || typeof value !== "object") return;
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number) {
  if (typeof value !== "string") return undefined;
  const clean = value.trim().replace(/\s+/gu, " ");
  return clean.length && clean.length <= max && !clean.includes("\0")
    ? clean
    : undefined;
}

function articleSchema(document: Document) {
  for (const script of [
    ...document.querySelectorAll('script[type="application/ld+json"]'),
  ].slice(0, 20)) {
    try {
      const data: unknown = JSON.parse(script.textContent ?? "");
      const graph = record(data)?.["@graph"];
      const candidates: unknown[] = Array.isArray(data)
        ? data
        : Array.isArray(graph)
          ? [data, ...graph.slice(0, 100)]
          : [data];
      const nodes = candidates.slice(0, 100);
      for (const entry of nodes) {
        const item = record(entry);
        const types = item?.["@type"];
        if (
          (Array.isArray(types) ? types : [types]).some(
            (type) =>
              typeof type === "string" &&
              /^(?:(?:https?:\/\/schema\.org\/))?(?:Article|NewsArticle|BlogPosting|Report|ScholarlyArticle)$/u.test(
                type,
              ),
          )
        ) {
          const namesById = new Map<string, string>();
          for (const node of nodes) {
            const candidate = record(node);
            const id = candidate?.["@id"];
            const name = text(candidate?.name, 500);
            if (typeof id === "string" && name && !namesById.has(id))
              namesById.set(id, name);
          }
          return { item, namesById };
        }
      }
    } catch {
      // A malformed metadata block does not invalidate the article.
    }
  }
}

export function extractArticle(
  html: string,
  base: string | undefined,
  supplied: Metadata = {},
  publicFetch = false,
): { bibliography: Bibliography; extraction: WebPageExtraction } {
  const { document } = parseHTML(html);
  const schema = articleSchema(document);
  const article = schema?.item;
  // Resolve only direct references within the selected metadata block.
  const schemaName = (value: unknown) => {
    const node = record(value);
    const id = node?.["@id"];
    return (
      node?.name ??
      (typeof id === "string" ? schema?.namesById.get(id) : undefined)
    );
  };
  const meta = (key: string) =>
    document
      .querySelector(`meta[property="${key}"], meta[name="${key}"]`)
      ?.getAttribute("content");
  const authors = (values: unknown[]) => [
    ...new Set(
      values.slice(0, 50).flatMap((value) => {
        const author = text(schemaName(value) ?? value, 300);
        return author ? [author] : [];
      }),
    ),
  ];
  const pageAuthors = authors(
    Array.isArray(article?.author) ? article.author : [article?.author],
  );
  const byline =
    supplied.authors ??
    (pageAuthors.length
      ? pageAuthors
      : authors(
          [...document.querySelectorAll("meta")].flatMap((node) => {
            // LinkeDOM also preserves the original casing of attribute names.
            const attribute = (key: string) =>
              [...node.attributes].find(
                (attr) => attr.name.toLowerCase() === key,
              )?.value;
            return attribute("name")?.toLowerCase() === "author"
              ? [attribute("content")]
              : [];
          }),
        ));
  const title =
    supplied.title ??
    text(meta("og:title"), 500) ??
    text(article?.headline, 500) ??
    text(document.querySelector("title")?.textContent, 500);
  const publication =
    supplied.publication ??
    text(meta("og:site_name"), 500) ??
    text(schemaName(article?.publisher), 500);
  const date =
    supplied.date ??
    text(meta("article:published_time"), 100) ??
    text(article?.datePublished, 100);
  const url =
    canonical(supplied.url, base) ??
    canonical(
      document
        .querySelector('link[rel~="canonical" i]')
        ?.getAttribute("href") ?? undefined,
      base,
    ) ??
    canonical(meta("og:url") ?? undefined, base);
  const automatic = <T>(value: T) => ({ value, state: "automatic" as const });
  const bibliography: Bibliography = {
    ...(title && { title: automatic(title) }),
    ...(byline.length && { authors: automatic(byline) }),
    ...(publication && { publication: automatic(publication) }),
    ...(date && { date: automatic(date) }),
    ...(url && { url: automatic(url) }),
  };
  if (
    publicFetch &&
    (article?.isAccessibleForFree === false ||
      article?.isAccessibleForFree === "false")
  ) {
    return {
      bibliography,
      extraction: { status: "failed", reason: "blocked" },
    };
  }
  document
    .querySelectorAll(
      "script, style, nav, footer, aside, form, template, noscript, iframe, [hidden], [aria-hidden=true]",
    )
    .forEach((node) => node.remove());
  let extracted: string | undefined;
  const images: { url: string; caption: string; after: number }[] = [];
  try {
    extracted = new Readability(document, {
      maxElemsToParse: 15_000,
      serializer: (node) => {
        const article = node as HTMLElement;
        const content = article.innerText;
        if (!base) return content;
        // Readability has removed navigation and other unrelated content. Do
        // not request resources here, particularly for extension submissions.
        let previousParagraph = "";
        for (const element of article.querySelectorAll("p, img")) {
          if (element.localName === "p") {
            previousParagraph = (element as HTMLElement).innerText.trim();
            continue;
          }
          const src = element.getAttribute("src");
          if (!src || images.length >= 8) continue;
          let url: string | undefined;
          try {
            url = safePageUrl(new URL(src, base).href);
          } catch {
            continue;
          }
          if (
            !url ||
            url.length > 4096 ||
            images.some((image) => image.url === url)
          )
            continue;
          const caption =
            text(
              element.closest("figure")?.querySelector("figcaption")
                ?.textContent,
              500,
            ) ??
            text(element.getAttribute("alt"), 500) ??
            "";
          const clean = content.replace(/\0/gu, "").trim();
          const at = previousParagraph ? clean.indexOf(previousParagraph) : -1;
          images.push({
            url,
            caption,
            after: at < 0 ? clean.length : at + previousParagraph.length,
          });
        }
        return content;
      },
    })
      .parse()
      ?.content?.replace(/\0/gu, "")
      .trim();
  } catch {
    // Keep bibliographic details even when the reader cannot process the DOM.
  }
  return {
    bibliography,
    extraction: !extracted
      ? { status: "failed", reason: "no_article" }
      : extracted.length > 100_000
        ? { status: "failed", reason: "too_large" }
        : {
            status: "ready",
            text: extracted,
            ...(images.length && { images }),
          },
  };
}
