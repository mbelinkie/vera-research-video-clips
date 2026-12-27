import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { z } from "zod";
import {
  LibraryItemSchema,
  type LibraryItem,
  type LibrarySource,
} from "@research-video/contracts";
import { useExpiryField } from "./project-expiry-drafts.tsx";
import { researchError, useResearchMutation } from "./research-catalog.tsx";
import {
  jsonWrite,
  readResearch,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";

type Quote = Extract<LibraryItem, { kind: "quote" }>;

/** Logs text selected on a PDF page or a saved web page. */
export function SelectedQuoteForm<Body>({
  name,
  request,
  path,
  source,
  fieldKey,
  text,
  place,
  read,
  onClose,
  onSaved,
  pdfRail,
}: {
  /** What it logs, such as "PDF quote". */
  name: string;
  request: ResearchRequest;
  path: string;
  source: LibrarySource;
  /** Names this selection, so its unsaved fields survive a sign-in. */
  fieldKey: string;
  text: string;
  place?: string;
  /** Builds the request body, or says what is wrong with the fields. */
  read(fields: {
    idempotencyKey: string;
    speaker: string;
    speakerTitle: string;
    notes: FormDataEntryValue | null;
    topics: string[];
  }): z.ZodSafeParseResult<Body>;
  onClose(): void;
  onSaved(quote: Quote): void;
  pdfRail?: {
    hasSelection: boolean;
    confirming?: boolean;
    onStage(): void;
    preflight?(proceed: () => void): void;
    copyAction: ReactNode;
  };
}) {
  const title = name[0]!.toUpperCase() + name.slice(1);
  const [key, setKey] = useExpiryField(
    fieldKey + ":intent",
    () => crypto.randomUUID(),
    true,
    undefined,
    true,
  );
  const [speaker, setSpeaker] = useExpiryField(
    fieldKey + ":speaker",
    "",
    true,
    `${title} speaker`,
  );
  const [speakerTitle, setSpeakerTitle] = useExpiryField(
    fieldKey + ":speaker-title",
    "",
    true,
    `${title} speaker`,
  );
  const [topics, setTopics] = useExpiryField(
    fieldKey + ":topics",
    "",
    true,
    `${title} Topics`,
  );
  const [notes, setNotes] = useExpiryField(
    fieldKey + ":notes",
    "",
    true,
    `${title} note`,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const write = useResearchMutation();
  const speakerInput = useRef<HTMLInputElement>(null);
  const isPdfRail = Boolean(pdfRail);
  useEffect(() => {
    if (!isPdfRail) speakerInput.current?.focus();
  }, [isPdfRail]);
  const [more, setMore] = useState(false);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      write.current ||
      (pdfRail && (!pdfRail.hasSelection || pdfRail.confirming))
    )
      return;
    const fields = new FormData(event.currentTarget);
    const proceed = () => void save(fields);
    if (pdfRail?.preflight) pdfRail.preflight(proceed);
    else proceed();
  }
  async function save(fields: FormData) {
    if (write.current) return;
    pdfRail?.onStage();
    const body = read({
      idempotencyKey: key,
      speaker: String(fields.get("speaker")).trim(),
      speakerTitle: String(fields.get("speakerTitle")).trim(),
      notes: fields.get("notes"),
      topics: String(fields.get("topics"))
        .split(",")
        .map((topic) => topic.trim())
        .filter(Boolean),
    });
    if (!body.success) {
      setError(body.error.issues[0]?.message ?? "Check the quote fields.");
      return;
    }
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const item = verifyItem(
        await readResearch(request, path, LibraryItemSchema, {
          ...jsonWrite("POST", body.data),
          signal: controller.signal,
        }),
        source.projectId,
        source.id,
      );
      if (item.kind !== "quote")
        throw new Error("The server did not return a quote.");
      if (!controller.signal.aborted) onSaved(item);
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, `The ${name} could not be saved.`));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      write.current = null;
    }
  }
  return (
    <form
      className={`research-quote-form pdf-quote-form${pdfRail ? " pdf-rail-form" : ""}`}
      onFocusCapture={(event) => {
        if (
          pdfRail &&
          event.target instanceof HTMLElement &&
          event.target.matches("input, textarea")
        )
          pdfRail.onStage();
      }}
      onPointerDownCapture={(event) => {
        if (
          pdfRail &&
          event.target instanceof HTMLElement &&
          event.target.matches("input, textarea")
        )
          pdfRail.onStage();
      }}
      aria-label={`Log ${name}`}
      onChange={() => setKey(crypto.randomUUID())}
      onSubmit={submit}
    >
      {pdfRail && (
        <div className="pdf-rail-heading">
          <h3>Quote</h3>
          <button
            type="button"
            disabled={
              busy ||
              (!pdfRail.hasSelection &&
                !speaker &&
                !speakerTitle &&
                !topics &&
                !notes &&
                !more)
            }
            onPointerDown={(event) => event.preventDefault()}
            onClick={onClose}
          >
            Clear
          </button>
        </div>
      )}
      {pdfRail && !pdfRail.hasSelection ? (
        <p className="pdf-rail-hint">
          Select text on a page to quote it. With the pages focused, Shift and
          the arrow keys select by word.
        </p>
      ) : (
        <blockquote>{text}</blockquote>
      )}
      {place && <p>{place}</p>}
      <fieldset disabled={busy || pdfRail?.confirming}>
        {pdfRail && (
          <span className="pdf-rail-field-heading">
            Who is quoted <small>· optional</small>
          </span>
        )}
        <div className={pdfRail ? "pdf-rail-speaker" : "selected-quote-fields"}>
          <label>
            {pdfRail ? (
              <span className="pdf-rail-sr-only">Quoted person</span>
            ) : (
              "Speaker name "
            )}
            <input
              ref={speakerInput}
              name="speaker"
              placeholder={pdfRail ? "Name" : undefined}
              maxLength={300}
              value={speaker}
              onChange={(event) => setSpeaker(event.target.value)}
            />
          </label>
          <label>
            {pdfRail ? (
              <span className="pdf-rail-sr-only">Role or title</span>
            ) : (
              "Speaker title "
            )}
            <input
              name="speakerTitle"
              placeholder={pdfRail ? "Role or title" : undefined}
              maxLength={300}
              value={speakerTitle}
              onChange={(event) => setSpeakerTitle(event.target.value)}
            />
          </label>
        </div>
        {pdfRail && !(more || topics || notes) && (
          <button
            type="button"
            className="pdf-rail-more"
            aria-expanded={false}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              pdfRail.onStage();
              setMore(true);
            }}
          >
            Add topics or note
          </button>
        )}
        <div
          className={pdfRail ? "pdf-rail-extra" : "selected-quote-fields"}
          hidden={Boolean(pdfRail && !(more || topics || notes))}
        >
          <label>
            Topics{" "}
            <input
              name="topics"
              placeholder="Comma-separated Topics"
              value={topics}
              onChange={(event) => setTopics(event.target.value)}
            />
          </label>
          <label>
            Note{" "}
            <textarea
              name="notes"
              maxLength={20_000}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
            />
          </label>
        </div>
        <div className="research-toolbar">
          <button
            type="submit"
            disabled={Boolean(pdfRail && !pdfRail.hasSelection)}
            aria-keyshortcuts={pdfRail ? "Q" : undefined}
            onPointerDown={
              pdfRail ? (event) => event.preventDefault() : undefined
            }
          >
            {busy ? "Saving…" : pdfRail ? "Log quote · Q" : "Save quote"}
          </button>
          {pdfRail?.copyAction}
          {!pdfRail && (
            <button type="button" onClick={onClose}>
              Cancel
            </button>
          )}
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
