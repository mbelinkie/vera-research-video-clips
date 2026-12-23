import { expect, it, vi } from "vitest";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import {
  createTypedQuoteRequest,
  typedQuoteDraftFromItem,
} from "../typed-quote-model.ts";
import {
  emptyTypeQuote,
  typedLocation,
  typeQuoteRequestDraft,
  nextTypeQuoteDraft,
  typeQuotePanelValues,
  addAnotherReceipt,
  nextQuoteReceipt,
  type TypeQuotePanelOptions,
} from "./type-quote-panel-values.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee3f";
const userId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const source = LibrarySourceSchema.parse({
  id: sourceId,
  projectId,
  kind: "offline",
  addedBy: userId,
  bibliography: {
    title: { value: "The Ledger" },
    publication: { value: "Metro Weekly" },
    authors: { value: ["Ana", "Bo"] },
    publisher: { value: "Press" },
    date: { value: "2026-11-20" },
    url: { value: "https://example.com/ledger" },
  },
  details: { subtype: "print_article" },
  version: 1,
});

function saved(
  content: { text: string; location?: string | undefined },
  id = "019fbb95-cd76-7920-93fa-e23ba755ee40",
  extra = {},
) {
  const item = LibraryItemSchema.parse({
    id,
    projectId,
    sourceId,
    kind: "quote",
    createdBy: userId,
    createdAt: "2026-11-19T12:00:00.000Z",
    updatedAt: "2026-11-19T12:00:00.000Z",
    version: 1,
    notes: "",
    topics: [],
    content,
    ...extra,
  });
  if (item.kind !== "quote") throw new Error("Invalid quote fixture");
  return item;
}

function values(extra: Partial<TypeQuotePanelOptions> = {}) {
  const handlers = { onDraft: vi.fn(), onSave: vi.fn(), onClose: vi.fn() };
  const props = typeQuotePanelValues({
    source,
    draft: emptyTypeQuote(),
    busy: false,
    canWrite: true,
    ...handlers,
    ...extra,
  });
  return { props, ...handlers };
}

it("creates independent defaults including a supplied receipt", () => {
  const first = emptyTypeQuote("receipt");
  expect(first).toEqual({
    text: "",
    who: "",
    role: "",
    locKind: "Page",
    loc: "",
    topics: "",
    note: "",
    bad: false,
    receipt: "receipt",
  });
  first.text = "changed";
  expect(emptyTypeQuote()).toEqual({ ...first, text: "", receipt: "" });
});

it.each([
  ["Page", "p. iv–v"],
  ["Section", "Section: iv–v"],
  ["Paragraph", "Paragraph: iv–v"],
  ["Other", "Other: iv–v"],
] as const)(
  "round trips %s through the request and stored quote model",
  (locKind, location) => {
    expect(typedLocation(locKind, "iv–v")).toBe(location);
    expect(typedLocation(locKind, "")).toBe("");
    expect(typedLocation(locKind, " \t ")).toBe("");
    const draft = {
      ...emptyTypeQuote(),
      text: "  Exact\nquote ",
      who: "Ana",
      role: "Editor",
      locKind,
      loc: "iv–v",
      topics: "Trees, , Council, ",
      note: "  note  ",
    };
    const request = createTypedQuoteRequest(
      source.id,
      typeQuoteRequestDraft(draft),
      "intent-1",
    );
    expect(request.content).toEqual({
      text: draft.text,
      speaker: "Ana",
      speakerTitle: "Editor",
      location,
    });
    expect(request.topics).toEqual(["Trees", "Council"]);
    expect(request.notes).toBe("note");
    const item = saved(request.content, undefined, {
      topics: request.topics,
      notes: request.notes,
    });
    expect(typedQuoteDraftFromItem(item)).toEqual({
      text: draft.text,
      speaker: "Ana",
      speakerTitle: "Editor",
      page: location,
      topics: ["Trees", "Council"],
      note: "note",
      citationOverride: "",
    });
    const missing = createTypedQuoteRequest(
      source.id,
      typeQuoteRequestDraft({ ...draft, loc: "  " }),
      "intent-2",
    );
    expect(missing.content).not.toHaveProperty("location");
    expect(typedQuoteDraftFromItem(saved(missing.content)).page).toBe("");
  },
);

it("exposes source identity, URL and attribution only for the adding user", () => {
  expect(values({ currentUserId: userId }).props.tq).toEqual({
    title: "The Ledger",
    sub: "Metro Weekly · Ana, Bo · Press · 2026-11-20 · typed by you",
    url: "https://example.com/ledger",
    hasUrl: true,
  });
  expect(values({ currentUserId: projectId }).props.tq.sub).toBe(
    "Metro Weekly · Ana, Bo · Press · 2026-11-20",
  );
  const noUrl = { ...source, bibliography: { title: { value: "No URL" } } };
  expect(values({ source: noUrl }).props.tq).toEqual({
    title: "No URL",
    sub: "",
    url: "",
    hasUrl: false,
  });
});

it("disables read-only saves and blocks all busy field setters", () => {
  const draft = { ...emptyTypeQuote("receipt"), text: "Quote", bad: true };
  expect(values({ draft, canWrite: false }).props.tqOff).toBe(true);
  const { props, onDraft } = values({ draft, busy: true });
  expect(props.tqOff).toBe(true);
  for (const set of Object.values(props.tqSet))
    set?.({ target: { value: "changed" } } as never);
  expect(onDraft).not.toHaveBeenCalled();
  expect(props.tqReceipt).toBe("receipt");
  expect(props.tqHasReceipt).toBe(true);
});

it("exposes a real attachment action and locks the persisted quote draft during retry", () => {
  const onPicture = vi.fn();
  const draft = { ...emptyTypeQuote(), text: "Quote" };
  const { props, onDraft } = values({
    draft,
    pictureName: "page.png",
    picturePending: true,
    pendingMore: true,
    onPicture,
  });
  expect(props.tqPicLabel).toBe("Remove picture");
  expect(props.tqPicNote).toBe("page.png attached");
  expect(props.tqReceipt).toBe(
    "Quote saved. Retry the picture with Save and add another.",
  );
  expect(props.tqHasReceipt).toBe(true);
  props.tqTogglePic?.({} as never);
  expect(onPicture).toHaveBeenCalledOnce();
  props.tqSet.text?.({ target: { value: "different" } } as never);
  expect(onDraft).not.toHaveBeenCalled();
  expect(
    values({ draft, canWrite: false, onPicture }).props.tqTogglePic,
  ).toBeUndefined();
});

it("maps every nontext setter without clearing receipt or error; exposes save failure help", () => {
  const draft = { ...emptyTypeQuote("receipt"), bad: true };
  const { props, onDraft } = values({ draft, error: "Save failed" });
  expect(props.tqTextHelp).toBe("Save failed");
  expect(props.tqHasReceipt).toBe(true);
  for (const key of [
    "who",
    "role",
    "loc",
    "locKind",
    "topics",
    "note",
  ] as const) {
    const value = key === "locKind" ? "Other" : "changed";
    props.tqSet[key]?.({ target: { value } } as never);
    expect(onDraft).toHaveBeenLastCalledWith({ ...draft, [key]: value });
  }
  expect(onDraft).toHaveBeenCalledTimes(6);
  expect(values({ draft: emptyTypeQuote() }).props.tqHasReceipt).toBe(false);
});

it("formats trimmed or absent locations and truncates only titles beyond 48 characters", () => {
  const missing = saved({ text: "Exact" });
  const trimmed = saved({ text: "Exact", location: "  Page 7  " });
  expect(addAnotherReceipt(missing)).toBe(
    "Source added with your quote. Type the next quote.",
  );
  expect(addAnotherReceipt(trimmed)).toBe(
    "Source added with your quote, Page 7. Type the next quote.",
  );
  expect(nextQuoteReceipt(source, missing)).toBe(
    "Logged your quote to “The Ledger”. Type the next quote.",
  );
  for (const length of [48, 49]) {
    const title = "A".repeat(length);
    const titled = { ...source, bibliography: { title: { value: title } } };
    expect(nextQuoteReceipt(titled, trimmed)).toBe(
      `Logged your quote to “${length === 48 ? title : "A".repeat(47) + "…"}”, Page 7. Type the next quote.`,
    );
  }
});

it("resets after each save, keeping the source, location kind and topics but only the latest receipt", () => {
  const previous = {
    ...emptyTypeQuote("old"),
    text: "First",
    who: "Ana",
    role: "Editor",
    locKind: "Section" as const,
    loc: "One",
    topics: "Trees",
    note: "Note",
    bad: true,
  };
  const one = saved({ text: "First", location: "Section: One" });
  const two = saved(
    { text: "Second", location: "Section: Two" },
    "019fbb95-cd76-7920-93fa-e23ba755ee43",
  );
  const next = nextTypeQuoteDraft(source, one, previous);
  expect(next).toEqual({
    ...emptyTypeQuote(
      "Logged your quote to “The Ledger”, Section: One. Type the next quote.",
    ),
    locKind: "Section",
    topics: "Trees",
  });
  const later = nextTypeQuoteDraft(source, two, {
    ...next,
    text: "Second",
    loc: "Two",
  });
  expect(later).toEqual({
    ...next,
    receipt:
      "Logged your quote to “The Ledger”, Section: Two. Type the next quote.",
  });
  expect(later.receipt).not.toContain(two.id);
  expect(previous.text).toBe("First");
  const { props } = values({ draft: later });
  expect(props.tq.title).toBe("The Ledger");
  expect(props.tqOff).toBe(true);
});
