/**
 * The help pages at their own address (#840): the same text as the panel, as
 * plain pages that need neither VERA nor a sign-in. Built by
 * scripts/build-help-pages.ts; nothing here runs in the app.
 */
import { renderToStaticMarkup } from "react-dom/server";

import { HelpBlocks } from "./help-article.tsx";
import { helpIndex } from "./help-search.ts";
import type { HelpPage, HelpText } from "./help-text.ts";

/** Anyone can read these pages, so they never include Authoring's (#840). */
export const publicPages = (help: HelpText) =>
  help.pages.filter(({ area }) => area === "research");

export const HELP_WEB_POLICY =
  "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'";

function Document({
  page,
  pages,
  vera,
}: {
  page?: HelpPage;
  pages: HelpPage[];
  vera: string;
}) {
  // Relative, so the pages work under any address, or opened from a folder.
  const home = page ? "../" : "./";
  const start = pages.filter(({ kind }) => kind === "quick-start");
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow, noarchive" />
        <meta name="referrer" content="no-referrer" />
        <meta httpEquiv="Content-Security-Policy" content={HELP_WEB_POLICY} />
        <title>{page ? `${page.title} · VERA Help` : "VERA Help"}</title>
        <link rel="stylesheet" href={`${home}help.css`} />
      </head>
      <body>
        <header>
          <a
            className="web-vera"
            href={`${home}index.html`}
            aria-label="VERA Help home"
          >
            VERA
          </a>
          <span className="web-rule"></span>
          <h1>Help</h1>
          <input
            id="search"
            type="search"
            placeholder="Search help"
            aria-label="Search help"
            autoComplete="off"
            hidden
          />
          {vera && (
            <a className="web-open" href={vera}>
              Open VERA
            </a>
          )}
        </header>
        <div className="web-body">
          <nav aria-label="Help pages">
            <h2>Research</h2>
            <ul>
              {pages.map(({ id, title }) => (
                <li key={id}>
                  <a
                    href={`${home}${id}/index.html`}
                    aria-current={id === page?.id ? "page" : undefined}
                  >
                    {title}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <main>
            <article id="page" className="help-article web-sheet">
              {page ? (
                <>
                  <h2>{page.title}</h2>
                  <HelpBlocks blocks={page.blocks} />
                  <div className="web-foot">
                    <button id="copy" type="button" hidden>
                      Copy link
                    </button>
                    <span id="copied" role="status"></span>
                  </div>
                </>
              ) : (
                <>
                  <h2>How can we help?</h2>
                  <p>New to VERA? Start with one of these.</p>
                  <div className="web-links">
                    {(start.length ? start : pages).map(
                      ({ id, title, summary }) => (
                        <a key={id} href={`${home}${id}/index.html`}>
                          <b>{title}</b>
                          <span>{summary}</span>
                        </a>
                      ),
                    )}
                  </div>
                </>
              )}
            </article>
            <section
              id="results"
              className="help-article web-sheet"
              aria-label="Search results"
              hidden
            ></section>
          </main>
        </div>
        <script src={`${home}help.js`} data-home={home}></script>
      </body>
    </html>
  );
}

/** Every file of the web pages but its script and styles, by path. */
export function helpWebFiles(help: HelpText, vera: string) {
  const pages = publicPages(help);
  const document = (page?: HelpPage) =>
    `<!doctype html>\n${renderToStaticMarkup(
      <Document {...(page ? { page } : {})} pages={pages} vera={vera} />,
    )}\n`;
  return new Map([
    ["index.html", document()],
    ...pages.map((page): [string, string] => [
      `${page.id}/index.html`,
      document(page),
    ]),
    // For hosts that read it (Cloudflare Pages does). There is no robots.txt:
    // a search engine told not to read a page never sees "noindex" on it.
    [
      "_headers",
      "/*\n  X-Robots-Tag: noindex, nofollow, noarchive\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n",
    ],
  ]);
}

/** What the pages' own search looks through. */
export const helpWebIndex = (help: HelpText) => helpIndex(publicPages(help));
