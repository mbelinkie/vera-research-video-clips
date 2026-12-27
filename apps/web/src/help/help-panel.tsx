/** The Help panel: a column of its own, beside the work (#840). */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { desktopBridge } from "../api-client.ts";
import { HelpBlocks } from "./help-article.tsx";
import {
  helpExcerpt,
  helpIndex,
  markWords,
  searchHelp,
} from "./help-search.ts";
import {
  canOpenAuthoring,
  help,
  helpText,
  useHelp,
  type HelpState,
} from "./help-state.ts";
import { helpScreens, type HelpPage, type HelpText } from "./help-text.ts";
import { fitStylesToWork } from "./work-width.ts";
import "./help-article.css";
import "./help-panel.css";

const NARROW = "(max-width: 1159px)";
const isMac = () => /Mac|iPhone|iPad/u.test(navigator.platform);

/** The panel's top edge follows the header, which can scroll away. */
function useRoomBesideWork() {
  const { width } = useHelp();
  useLayoutEffect(() => {
    const narrow = window.matchMedia(NARROW);
    const measure = () => help.setWidth(narrow.matches ? 320 : 340);
    measure();
    narrow.addEventListener("change", measure);
    return () => {
      narrow.removeEventListener("change", measure);
      help.setWidth(0);
    };
  }, []);
  useLayoutEffect(() => {
    if (!width) return;
    const root = document.documentElement;
    root.dataset.help = width === 320 ? "narrow" : "wide";
    root.style.setProperty("--help-width", `${width}px`);
    const restore = fitStylesToWork(width);
    let watched: Element | null = null;
    const place = () => {
      const header = document.querySelector(
        ".research-frame-header, .vera-header",
      );
      if (header !== watched) {
        if (watched) sizes.unobserve(watched);
        if (header) sizes.observe(header);
        watched = header;
      }
      const bottom = header?.getBoundingClientRect().bottom ?? 0;
      root.style.setProperty("--help-top", `${Math.max(0, bottom)}px`);
    };
    const sizes = new ResizeObserver(place);
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      sizes.disconnect();
      restore();
      delete root.dataset.help;
      root.style.removeProperty("--help-width");
      root.style.removeProperty("--help-top");
    };
  }, [width]);
}

export function HelpPanel() {
  return helpText ? (
    <Panel text={helpText} authoring={canOpenAuthoring} />
  ) : null;
}

function Panel({ text, authoring }: { text: HelpText; authoring: boolean }) {
  const state = useHelp();
  const { focus, query } = state;
  const panel = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState<{ text: string; address: string }>();
  const pages = useMemo(
    () => text.pages.filter(({ area }) => authoring || area === "research"),
    [text, authoring],
  );
  const page = pages.find(({ id }) => id === state.page);
  const searching = Boolean(query.trim());
  useRoomBesideWork();

  useLayoutEffect(() => {
    if (body.current && focus.on !== "none") body.current.scrollTop = 0;
    if (focus.on === "search") search.current?.focus();
    if (focus.on !== "page") return;
    const { feature } = help.now();
    const target =
      (feature &&
        body.current?.querySelector<HTMLElement>(
          `#${CSS.escape(`help-${feature}`)}`,
        )) ||
      body.current?.querySelector<HTMLElement>("h2");
    if (feature) target?.scrollIntoView({ block: "start" });
    target?.focus({ preventScroll: true });
  }, [focus]);

  // Screens listen on the document for their own keys, such as C to log a
  // clip or Escape. A key pressed in Help is Help's.
  useEffect(() => {
    const node = panel.current;
    const keep = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target === search.current && help.now().query)
          help.clearSearch();
        else help.close();
      } else if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
    };
    node?.addEventListener("keydown", keep);
    return () => node?.removeEventListener("keydown", keep);
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(undefined), 6_000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <aside
      ref={panel}
      id="vera-help"
      className="help-panel"
      aria-label="Help"
      data-help-panel="1"
    >
      <div className="help-head">
        <div className="help-head-row">
          {page && !searching ? (
            <button
              type="button"
              className="help-small"
              onClick={() => help.list()}
            >
              ‹ All help
            </button>
          ) : (
            <h2>Help</h2>
          )}
          <span className="help-space"></span>
          <button
            type="button"
            className="help-small"
            aria-label="Close help"
            onClick={() => help.close()}
          >
            Close ✕
          </button>
        </div>
        <div className="help-search">
          <input
            ref={search}
            type="search"
            placeholder="Search help"
            aria-label="Search help"
            autoComplete="off"
            value={query}
            onChange={(event) => {
              if (body.current) body.current.scrollTop = 0;
              help.search(event.target.value);
            }}
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => help.clearSearch()}
            >
              ✕
            </button>
          )}
        </div>
      </div>
      <div
        ref={body}
        className="help-body"
        role="region"
        aria-label="Help page"
        tabIndex={0}
      >
        {searching ? (
          <Results pages={pages} query={query} authoring={authoring} />
        ) : page ? (
          <Article
            page={page}
            pages={pages}
            state={state}
            address={text.address && `${text.address}/${page.id}/`}
            onCopied={(address, done) =>
              setCopied({
                text: done ? "Link copied" : "Couldn’t copy the link",
                address,
              })
            }
          />
        ) : (
          <List pages={pages} state={state} authoring={authoring} />
        )}
      </div>
      {copied && (
        <div className="help-toast" role="status">
          {copied.text}
          <small>{copied.address}</small>
        </div>
      )}
    </aside>
  );
}

function Links({ pages, gold }: { pages: HelpPage[]; gold?: boolean }) {
  return (
    <ul className="help-links">
      {pages.map(({ id, title, summary }) => (
        <li key={id}>
          <button
            type="button"
            className={gold ? "is-start" : undefined}
            onClick={() => help.read(id)}
          >
            <b>{title}</b>
            <span>{summary}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function List({
  pages,
  state: { area, screen },
  authoring,
}: {
  pages: HelpPage[];
  state: HelpState;
  authoring: boolean;
}) {
  const own = pages.filter((page) => page.area === area);
  const here = own
    .filter(({ screens }) => screens[screen] !== undefined)
    .sort((a, b) => a.screens[screen]! - b.screens[screen]!);
  const start = own.filter(
    (page) => page.kind === "quick-start" && !here.includes(page),
  );
  const handy = own.filter(({ kind }) => kind === "handy");
  const section = (title: string, content: ReactNode, shown: boolean) =>
    shown && (
      <>
        <h3>{title}</h3>
        {content}
      </>
    );
  return (
    <>
      {section(
        `On this screen: ${helpScreens[screen]}`,
        <Links pages={here} />,
        area === "research" && here.length > 0,
      )}
      {section("New here?", <Links pages={start} gold />, start.length > 0)}
      {section("Worth knowing", <Links pages={handy} />, handy.length > 0)}
      {section(
        `All ${area === "research" ? "Research" : "Authoring"} help`,
        <ul className="help-all">
          {own.map(({ id, title }) => (
            <li key={id}>
              <button type="button" onClick={() => help.read(id)}>
                {title}
              </button>
            </li>
          ))}
        </ul>,
        true,
      )}
      {authoring && (
        <button
          type="button"
          className="help-link"
          onClick={() =>
            help.list(area === "research" ? "authoring" : "research")
          }
        >
          {area === "research"
            ? "Looking for Authoring help?"
            : "Looking for Research help?"}
        </button>
      )}
    </>
  );
}

function MarkedWords({ text, query }: { text: string; query: string }) {
  return markWords(text, query).map((part, index) =>
    part.hit ? <mark key={index}>{part.text}</mark> : part.text,
  );
}

export function Results({
  pages,
  query,
  authoring,
}: {
  pages: HelpPage[];
  query: string;
  authoring: boolean;
}) {
  const index = useMemo(() => helpIndex(pages), [pages]);
  const found = searchHelp(index, query);
  if (!found.length)
    return (
      <>
        <p role="status" className="help-none">
          Nothing found for “{query.trim()}”
        </p>
        <p className="help-none-tip">
          Try one simple word, such as “clip” or “invite”.
        </p>
        <button
          type="button"
          className="help-small"
          onClick={() => help.clearSearch()}
        >
          Clear search
        </button>
      </>
    );
  return (
    <>
      <p role="status" className="help-count">
        {found.length} result{found.length === 1 ? "" : "s"}
      </p>
      <ul className="help-links">
        {found.map((entry) => (
          <li key={`${entry.page}#${entry.feature ?? ""}`}>
            <button
              type="button"
              onClick={() => help.read(entry.page, entry.feature)}
            >
              <b>
                <MarkedWords text={entry.title} query={query} />
              </b>
              <span>
                <MarkedWords text={helpExcerpt(entry, query)} query={query} />
              </span>
              {entry.within ? (
                <small>In {entry.within}</small>
              ) : authoring && entry.area === "authoring" ? (
                <small>Authoring</small>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function Article({
  page,
  pages,
  state: { openedOn, screen },
  address: link,
  onCopied,
}: {
  page: HelpPage;
  pages: HelpPage[];
  state: HelpState;
  address: string;
  onCopied(address: string, done: boolean): void;
}) {
  const next = page.related.flatMap(
    (id) => pages.find((other) => other.id === id) ?? [],
  );
  const name = helpScreens[screen];
  return (
    <>
      {openedOn && openedOn !== screen && (
        <div className="help-here">
          <span>
            You’re now in{" "}
            {screen === "sources" || screen === "library" ? name : `“${name}”`}
          </span>
          <button
            type="button"
            className="help-small"
            onClick={() => help.list("research")}
          >
            Show its help
          </button>
        </div>
      )}
      <article className="help-article">
        <h2 tabIndex={-1}>{page.title}</h2>
        <HelpBlocks blocks={page.blocks} mac={isMac()} />
        {(next.length > 0 || link) && (
          <div className="help-next">
            {next.length > 0 && (
              <>
                <h3>Next</h3>
                <Links pages={next} />
              </>
            )}
            {link && (
              <div className="help-next-links">
                <button
                  type="button"
                  className="help-small"
                  onClick={() => {
                    void Promise.resolve()
                      .then(() => navigator.clipboard.writeText(link))
                      .then(
                        () => onCopied(link, true),
                        () => onCopied(link, false),
                      );
                  }}
                >
                  Copy link
                </button>
                {/* The Mac app opens no other windows, so there it would do
                    nothing. */}
                {!desktopBridge() && (
                  <a
                    className="help-small"
                    href={link}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open in its own tab ↗
                  </a>
                )}
              </div>
            )}
          </div>
        )}
      </article>
    </>
  );
}
