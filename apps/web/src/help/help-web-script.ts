/** The web pages' own script (#840): search, Copy link and a Mac's keys. */
import {
  helpExcerpt,
  markWords,
  searchHelp,
  type HelpEntry,
} from "./help-search.ts";

declare const __HELP_INDEX__: HelpEntry[];

const home = document.currentScript?.dataset.home ?? "./";
const get = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T | null;

const make = (
  tag: string,
  props: Partial<HTMLElement> & Record<string, unknown> = {},
  ...children: (Node | string)[]
) => {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
};
const marked = (tag: string, text: string, query: string) =>
  make(
    tag,
    {},
    ...markWords(text, query).map((part) =>
      part.hit ? make("mark", {}, part.text) : part.text,
    ),
  );

if (/Mac|iPhone|iPad/u.test(navigator.platform))
  for (const key of document.querySelectorAll<HTMLElement>("kbd[data-mac]"))
    key.textContent = key.dataset.mac ?? key.textContent;

const search = get<HTMLInputElement>("search");
const page = get("page");
const results = get("results");
if (search && page && results) {
  const show = () => {
    const query = search.value.trim();
    page.hidden = Boolean(query);
    results.hidden = !query;
    if (!query) return results.replaceChildren();
    const found = searchHelp(__HELP_INDEX__, query);
    if (!found.length)
      return results.replaceChildren(
        make(
          "p",
          { role: "status" },
          make("b", {}, `Nothing found for “${query}”`),
        ),
        make("p", {}, "Try one simple word, such as “clip” or “invite”."),
        make("button", { type: "button", onclick: clear }, "Clear search"),
      );
    results.replaceChildren(
      make(
        "p",
        { role: "status" },
        `${found.length} result${found.length === 1 ? "" : "s"}`,
      ),
      make(
        "div",
        { className: "web-links" },
        ...found.map((entry) =>
          make(
            "a",
            {
              href: `${home}${entry.page}/index.html${entry.feature ? `#help-${entry.feature}` : ""}`,
              // A result on this same page only moves within it.
              onclick: clear,
            },
            marked("b", entry.title, query),
            marked("span", helpExcerpt(entry, query), query),
            ...(entry.within ? [make("small", {}, `In ${entry.within}`)] : []),
          ),
        ),
      ),
    );
  };
  const clear = () => {
    search.value = "";
    show();
    search.focus();
  };
  search.hidden = false;
  search.addEventListener("input", show);
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") clear();
  });
  show();
}

const copy = get<HTMLButtonElement>("copy");
const copied = get("copied");
if (copy && copied) {
  copy.hidden = false;
  copy.addEventListener("click", () => {
    const address = location.href.replace(/(?:index\.html)?(?:[?#].*)?$/u, "");
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(address))
      .then(
        () => (copied.textContent = "Link copied"),
        () => (copied.textContent = "Couldn’t copy the link"),
      );
  });
}
