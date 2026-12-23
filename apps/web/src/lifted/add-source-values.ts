/** RS-DF-12: adapt controlled intake state to the locked Add overlay.
 * No prototype file fixtures, simulated mutations or network requests.
 */
import { createElement, type ChangeEvent } from "react";
import type {
  OfflineSourceDraft,
  TypedQuoteDraft,
} from "../typed-quote-model.ts";
import type { LiftedAddSourceProps } from "./add-source.generated.tsx";
import {
  LiftedAddSourceLink,
  type LiftedAddSourceLinkProps,
} from "./add-source-link.generated.tsx";
import {
  LiftedAddSourceDesktopFile,
  type LiftedAddSourceDesktopFileProps,
} from "./add-source-desktop-file.generated.tsx";
import {
  LiftedAddSourceWebFile,
  type LiftedAddSourceWebFileProps,
} from "./add-source-web-file.generated.tsx";
import {
  LiftedAddSourceWhy,
  type LiftedAddSourceWhyProps,
} from "./add-source-why.generated.tsx";
import { liftedCode } from "./add-source-code.generated.ts";
import { css } from "./lift-runtime.generated.tsx";

export type AddKind = "link" | "search" | "file" | "typed" | "pdf";
export type AddTypedKind = "article" | "book";
export type AddLocationKind = "Page" | "Section" | "Paragraph" | "Other";
type SourceField = Exclude<keyof OfflineSourceDraft, "subtype">;

const code = liftedCode() as {
  GOLD: string;
  OFF: string;
  LOC_PH: Record<AddLocationKind, string>;
  addBoxStyle(s: { addKind: AddKind }, z: number, cmp: boolean): string;
  addCountStyle(s: { whyOver: boolean }, add: { why: string }): string;
  kindStyle(s: { addKind: AddKind }, i: number, k: AddKind): string;
  fileStyle(s: { addFile: number }, i: number): string;
  typeStyle(T: { type: AddTypedKind }, i: number, k: AddTypedKind): string;
  fieldWrap(wide: boolean, art: boolean, k: string): string;
  requiredStyle(need: string[]): string;
};

// The lift expression scanner cannot extract the string from inside the
// conditional addMoreStyle expression. This is its verbatim enabled branch.
const MORE =
  "height:30px;padding:0 12px;border:1px solid #806a3f;border-radius:6px;background:#262117;color:#f4e1b9;font:600 12.5px/1 Inter,sans-serif;cursor:pointer;white-space:nowrap";

/** Typed's segmented choice and "still needed" line, for the app's own panels. */
export const addChoiceStyle = (on: boolean, index: number) =>
  css(code.typeStyle({ type: on ? "article" : "book" }, index, "article"));
export const addRequiredStyle = (missing: boolean) =>
  css(code.requiredStyle(missing ? ["entry"] : []));

const kinds = [
  ["link", "Link"],
  ["search", "Search YouTube"],
  ["file", "File"],
  ["typed", "Typed"],
  ["pdf", "PDF"],
] as const;
const types = [
  ["article", "Article"],
  ["book", "Book"],
] as const;

type Field = readonly [
  key: string,
  field: SourceField,
  label: string,
  placeholder: string,
  wide: boolean,
];
const articleFields: readonly Field[] = [
  [
    "title",
    "title",
    "Article title · required",
    "Why the cooling centers close at nine",
    true,
  ],
  ["pub", "publication", "Publication or site", "Northfield Ledger", false],
  ["byline", "authors", "Byline", "Sam Okafor", false],
  ["date", "date", "Publication date", "14 Nov 2026", false],
  [
    "url",
    "url",
    "Original URL",
    "northfieldledger.example/2026/11/cooling-hours",
    false,
  ],
];
const bookFields: readonly Field[] = [
  ["title", "title", "Book title · required", "Shade: A Civic History", true],
  ["author", "authors", "Author", "Ana Whitcomb", false],
  ["publisher", "publisher", "Publisher", "Northfield Press", false],
  ["year", "date", "Year", "2023", false],
];

export type AddSourceValuesState = {
  id: string;
  kind: AddKind;
  compact: boolean;
  scale?: number;
  web: boolean;
  canWrite: boolean;
  busy: boolean;
  canChooseFile: boolean;
  url: string;
  why: string;
  whyOver: boolean;
  typedKind: AddTypedKind;
  source: OfflineSourceDraft;
  quote: TypedQuoteDraft;
  locationKind: AddLocationKind;
  desktopNote: string;
  /** Only actual controller-provided choices; never use the design's fixtures. */
  files: readonly { id: string; name: string; meta: string }[];
  selectedFileId: string | null;
  /** What the app's own panels report where the design draws no fields: an
   * image or audio link, a file copy and a PDF (#815). */
  ready?: boolean | undefined;
  onKind(kind: AddKind): void;
  onTypedKind(kind: AddTypedKind): void;
  onUrl(url: string): void;
  onWhy(why: string, overflow: boolean): void;
  onSourceField(field: SourceField, value: string): void;
  onQuoteField(
    field: "text" | "page" | "speaker" | "speakerTitle",
    value: string,
  ): void;
  onLocationKind(kind: AddLocationKind): void;
  onFile(id: string): void;
  onOpenDesktop(): void;
  onClose(): void;
  onSubmit(another: boolean): void;
};

/** The design caps the actual value, not just the counter. */
export function limitAddWhy(value: string) {
  return { why: value.slice(0, 200), overflow: value.length > 200 };
}

export function liftedAddSourceValues(
  state: AddSourceValuesState,
): LiftedAddSourceProps &
  LiftedAddSourceLinkProps &
  LiftedAddSourceDesktopFileProps &
  LiftedAddSourceWebFileProps &
  LiftedAddSourceWhyProps {
  const art = state.typedKind === "article";
  const need = [
    ...(!state.source.title.trim() ? ["title"] : []),
    ...(!state.quote.text.trim() ? ["quote"] : []),
  ];
  const link = state.kind === "link";
  const file = state.kind === "file";
  const typed = state.kind === "typed";
  const pdf = state.kind === "pdf";
  const ok =
    state.canWrite &&
    !state.busy &&
    (link
      ? Boolean(state.url.trim()) && state.ready !== false
      : file
        ? state.web
          ? state.ready === true
          : state.canChooseFile &&
            state.files.some((choice) => choice.id === state.selectedFileId)
        : typed
          ? need.length === 0
          : pdf && state.ready === true);
  const submit = (another: boolean) => {
    if (ok && (!another || typed)) state.onSubmit(another);
  };
  const why = limitAddWhy(state.why).why;
  const whyOver = state.whyOver || state.why.length > 200;
  const changeQuote =
    (field: "text" | "page" | "speaker" | "speakerTitle") =>
    (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      state.onQuoteField(field, event.target.value);
  const values: Omit<
    LiftedAddSourceProps,
    "linkPanel" | "desktopFilePanel" | "webFilePanel" | "whyPanel"
  > &
    LiftedAddSourceLinkProps &
    LiftedAddSourceDesktopFileProps &
    LiftedAddSourceWebFileProps &
    LiftedAddSourceWhyProps = {
    addTitleId: `add-${state.id}`,
    addBoxStyle:
      state.kind === "search"
        ? "width:min(1080px,94%);height:min(760px,calc(100vh - 32px));box-sizing:border-box;display:flex;flex-direction:column;gap:12px;padding:18px 20px;border:1px solid #3f4753;border-radius:10px;background:#171a20"
        : code.addBoxStyle(
            { addKind: state.kind },
            state.scale ?? 1,
            state.compact,
          ),
    addKinds: kinds.map(([kind, label], index) => ({
      key: `addkind-${kind}`,
      label,
      on: state.kind === kind,
      pick: () => state.onKind(kind),
      // The lifted design marked PDF as a later feature; now it is enabled.
      style:
        kind === "pdf"
          ? code
              .kindStyle({ addKind: state.kind }, index, kind)
              .replace("#9aa1ab", state.kind === kind ? "#f2efe8" : "#c3c8d0")
          : code.kindStyle({ addKind: state.kind }, index, kind),
    })),
    addIsLink: link,
    addUrl: state.url,
    setAddUrl: (event) => state.onUrl(event.target.value),
    addKey: (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (link) submit(false);
      }
    },
    addIsFileDesk: file && !state.web,
    addIsFileWeb: file && state.web,
    addFiles: state.files.map((choice, index) => ({
      key: `addfile-${index}`,
      name: choice.name,
      meta: choice.meta,
      on: state.selectedFileId === choice.id,
      pick: () => {
        if (
          state.canWrite &&
          !state.busy &&
          state.canChooseFile &&
          file &&
          !state.web
        )
          state.onFile(choice.id);
      },
      style: code.fileStyle(
        {
          addFile: state.files.findIndex(
            (candidate) => candidate.id === state.selectedFileId,
          ),
        },
        index,
      ),
    })),
    addOpenDesktop: state.onOpenDesktop,
    addDeskNote: state.desktopNote,
    addIsTyped: typed,
    addTypes: types.map(([kind, label], index) => ({
      key: `addtype-${kind}`,
      label,
      on: state.typedKind === kind,
      pick: () => state.onTypedKind(kind),
      style: code.typeStyle({ type: state.typedKind }, index, kind),
    })),
    addTypeHint: art
      ? "For an article you can’t link to, such as a paywalled story read with a subscription, or one in print."
      : "For a printed book. Its page numbers go with each quote.",
    addTypedFields: (art ? articleFields : bookFields).map(
      ([key, field, label, placeholder, wide]) => ({
        key: `addt-${key}`,
        label,
        ph: placeholder,
        value: state.source[field],
        change: (event) => state.onSourceField(field, event.target.value),
        wrap: code.fieldWrap(wide, art, key),
      }),
    ),
    addTText: state.quote.text,
    addTLocKind: state.locationKind,
    addTLoc: state.quote.page,
    addTLocPh: code.LOC_PH[state.locationKind],
    addTWho: state.quote.speaker,
    addTRole: state.quote.speakerTitle,
    addTSet: {
      text: changeQuote("text"),
      loc: changeQuote("page"),
      who: changeQuote("speaker"),
      role: changeQuote("speakerTitle"),
      locKind: (event) => {
        const kind = event.target.value;
        if (
          kind === "Page" ||
          kind === "Section" ||
          kind === "Paragraph" ||
          kind === "Other"
        )
          state.onLocationKind(kind);
      },
    },
    addTWhoHelp: art
      ? "The person speaking in the quote, if any. The article’s author goes in Byline. You can add or change the quoted person after saving."
      : "The person speaking in the quote, if any. The book’s author goes in Author. You can add or change it after saving.",
    addTReq: need.length
      ? `Add the ${need.join(" and ")} to save. The rest of the citation can stay blank.`
      : "Ready to save. Blank citation fields can be filled in later.",
    addTReqStyle: code.requiredStyle(need),
    addIsPdf: pdf,
    addShowWhy: state.kind !== "search" && !pdf && !(file && state.web),
    addWhy: why,
    setAddWhy: (event) => {
      const result = limitAddWhy(event.target.value);
      state.onWhy(result.why, result.overflow);
    },
    addCountId: `addcount-${state.id}`,
    addCount: whyOver
      ? "200-character limit. The extra text wasn’t added."
      : `${why.length} / 200`,
    addCountStyle: code.addCountStyle({ whyOver }, { why }),
    closeAdd: state.onClose,
    submitAdd: () => submit(false),
    submitAddMore: () => submit(true),
    addOff: !ok,
    addGoStyle: ok ? code.GOLD : code.OFF,
    addMoreStyle: ok ? MORE : code.OFF,
    addGoLabel: file
      ? state.web
        ? "Add file"
        : "Add by reference"
      : typed
        ? "Save"
        : "Add source",
    whyHelp: null,
  };
  return {
    ...values,
    linkPanel: createElement(LiftedAddSourceLink, values),
    desktopFilePanel: createElement(LiftedAddSourceDesktopFile, values),
    webFilePanel: createElement(LiftedAddSourceWebFile, values),
    whyPanel: createElement(LiftedAddSourceWhy, values),
  };
}
