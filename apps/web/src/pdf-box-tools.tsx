import { useExpiryField } from "./project-expiry-drafts.tsx";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  LibraryItemSchema,
  PdfCropRequestSchema,
  PdfTypedQuoteRequestSchema,
  StillAssetManifestSchema,
  type LibraryItem,
  type LibrarySource,
} from "@research-video/contracts";
import {
  initialPdfBox,
  matchesPdfCropReceipt,
  matchesTypedPdfReceipt,
  nudgePdfBox,
  pdfBoxBetween,
  pdfBoxEdge,
  pdfPoint,
  type PdfBox,
  type PdfPoint,
} from "./pdf-box-model.ts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";
import { researchError } from "./research-refresh.ts";

export function PdfBoxOverlay({
  box,
  onBox,
  onConfirm,
  onCancel,
}: {
  box: PdfBox | undefined;
  onBox(box: PdfBox): void;
  onConfirm(): void;
  onCancel(): void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const anchor = useRef<PdfPoint | undefined>(undefined);
  const start = useRef<PdfPoint | undefined>(undefined);
  const [preview, setPreview] = useState<PdfBox>();
  // The corner the last key moved. It is kept in view, so a box can be taken
  // anywhere on a page larger than the window.
  const edge = useRef<HTMLSpanElement>(null);
  const [moved, setMoved] = useState<{ x: number; y: number }>();
  useLayoutEffect(() => {
    if (moved)
      edge.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [moved]);
  const place = (next: PdfBox, key: string, resize = false) => {
    onBox(next);
    setMoved(pdfBoxEdge(next, key, resize));
  };
  useEffect(() => {
    element.current?.focus({ preventScroll: true });
  }, []);
  const shown = preview ?? box;
  return (
    <div
      ref={element}
      className="pdf-box-overlay"
      role="group"
      tabIndex={0}
      aria-label="Draw a PDF still box"
      aria-description="Click two corners or drag. Enter places a box; arrows move, Shift arrows resize, Enter continues, Escape cancels."
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.focus({ preventScroll: true });
        start.current = pdfPoint(
          e.clientX,
          e.clientY,
          e.currentTarget.getBoundingClientRect(),
        );
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const from = anchor.current ?? start.current;
        if (from)
          setPreview(
            pdfBoxBetween(
              from,
              pdfPoint(
                e.clientX,
                e.clientY,
                e.currentTarget.getBoundingClientRect(),
              ),
            ),
          );
      }}
      onPointerUp={(e) => {
        const end = pdfPoint(
          e.clientX,
          e.clientY,
          e.currentTarget.getBoundingClientRect(),
        );
        const from = anchor.current ?? start.current;
        const next = from && pdfBoxBetween(from, end);
        if (next) {
          onBox(next);
          anchor.current = undefined;
        } else anchor.current = end;
        start.current = undefined;
        setPreview(undefined);
      }}
      onPointerCancel={() => {
        start.current = undefined;
        anchor.current = undefined;
        setPreview(undefined);
      }}
      onKeyDown={(e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing)
          return;
        if (
          e.key === "Escape" ||
          e.key === "Enter" ||
          e.key.startsWith("Arrow")
        ) {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") onCancel();
          else if (e.key === "Enter") {
            if (box) onConfirm();
            else place(initialPdfBox, "ArrowUp");
          } else
            place(
              nudgePdfBox(box ?? initialPdfBox, e.key, e.shiftKey),
              e.key,
              e.shiftKey,
            );
        } else if (e.key === "PageUp" || e.key === "PageDown") {
          // The page being boxed stays; only the view of it moves.
          e.preventDefault();
          e.stopPropagation();
          const reader =
            e.currentTarget.closest<HTMLElement>(".pdf-reader-window");
          reader?.scrollBy({
            top: reader.clientHeight * (e.key === "PageUp" ? -0.8 : 0.8),
          });
        }
      }}
    >
      {moved && (
        <span
          ref={edge}
          className="pdf-box-edge"
          style={{ left: `${moved.x * 100}%`, top: `${moved.y * 100}%` }}
        />
      )}
      {shown && (
        <span
          className="pdf-box-outline"
          style={{
            left: `${shown.x * 100}%`,
            top: `${shown.y * 100}%`,
            width: `${shown.width * 100}%`,
            height: `${shown.height * 100}%`,
          }}
        />
      )}
    </div>
  );
}

export function PdfCaptureForm({
  mode,
  request,
  source,
  digest,
  page,
  box,
  preview,
  onCancel,
  onSaved,
  onBusy,
}: {
  mode: "box" | "typed";
  request: ResearchRequest;
  source: LibrarySource;
  digest: string;
  page: number;
  box: PdfBox | undefined;
  preview: string | undefined;
  onCancel(): void;
  onSaved(item: LibraryItem): void;
  onBusy(value: boolean): void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = `pdf-capture:${source.id}:${source.version}:${digest}:${page}:${mode}`;
  const [fields, setFields] = useExpiryField<Record<string, string>>(
    key,
    {},
    true,
    mode === "typed" ? "Typed quote" : "Still metadata",
  );
  function field(name: string) {
    return {
      name,
      value: fields[name] ?? "",
      onChange(
        event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
      ) {
        const value = event.currentTarget.value;
        setFields((previous) => {
          const next = { ...previous };
          if (value) next[name] = value;
          else delete next[name];
          return next;
        });
      },
    };
  }
  const [more, setMore] = useState(Boolean(fields.topics || fields.notes));
  const write = useRef<AbortController | undefined>(undefined);
  const [attempt, setAttempt] = useExpiryField<
    { body: string; key: string } | undefined
  >(key + ":attempt", undefined);
  useLayoutEffect(
    () => () => write.current?.abort(),
    [request, source.id, source.version, digest, page, mode],
  );
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (write.current) return;
    const fields = new FormData(e.currentTarget);
    const get = (name: string) => String(fields.get(name) ?? "").trim();
    const topics = get("topics")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const text = get("text");
    const title = get("caption");
    const credit = get("credit");
    const metadata =
      mode === "typed"
        ? {
            content: {
              text,
              ...(get("speaker") ? { speaker: get("speaker") } : {}),
            },
            notes: get("notes"),
            topics,
          }
        : {
            crop: box,
            ...(title ? { title } : {}),
            ...(credit ? { credit } : {}),
            topics,
          };
    const body = { ...metadata, page, documentSha256: digest };
    const serialized = JSON.stringify(body);
    const idempotencyKey =
      attempt?.body === serialized ? attempt.key : crypto.randomUUID();
    const parsed = (
      mode === "typed" ? PdfTypedQuoteRequestSchema : PdfCropRequestSchema
    ).safeParse({ ...body, idempotencyKey });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Check the fields.");
      return;
    }
    setAttempt({ body: serialized, key: idempotencyKey });
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const base = projectPath(source.projectId);
      const item = verifyItem(
        await readResearch(
          request,
          `${base}/pdfs/${source.id}/${mode === "typed" ? "typed-quotes" : "stills"}`,
          LibraryItemSchema,
          { ...jsonWrite("POST", parsed.data), signal: controller.signal },
        ),
        source.projectId,
        source.id,
      );
      if (mode === "typed") {
        if (!matchesTypedPdfReceipt(item, page, text))
          throw new Error("The saved quote does not match this PDF page.");
      } else {
        if (
          item.kind !== "still" ||
          (item.content.title ?? "") !== title ||
          !box
        )
          throw new Error("The saved still does not match this PDF page.");
        const manifest = await readResearch(
          request,
          `${base}/stills/${item.id}/assets`,
          StillAssetManifestSchema,
          { signal: controller.signal },
        );
        if (!matchesPdfCropReceipt(manifest, page, digest, box))
          throw new Error("The saved still does not match this PDF box.");
      }
      if (!controller.signal.aborted) onSaved(item);
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "Could not save from this PDF."));
    } finally {
      if (write.current === controller) {
        write.current = undefined;
        if (!controller.signal.aborted) {
          setBusy(false);
          onBusy(false);
        }
      }
    }
  }
  return (
    <form
      className="pdf-capture-form"
      onSubmit={(e) => void save(e)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <h3>{mode === "box" ? "Box a still" : "Type a quote"}</h3>
      <p>PDF page {page}</p>
      <fieldset disabled={busy}>
        {mode === "box" ? (
          <>
            <p>
              {box
                ? "Adjust the box, then save its picture."
                : "Drag or click two corners on the page. Enter places a box; arrows move it and Shift+arrows resize."}
            </p>
            {preview && (
              <img
                className="pdf-crop-preview"
                src={preview}
                alt="Selected still preview"
              />
            )}
            <label>
              <span className="pdf-rail-field-heading">
                Caption <small>· optional</small>
              </span>
              <input
                {...field("caption")}
                aria-label="Caption"
                maxLength={500}
              />
            </label>
            <label>
              <span className="pdf-rail-field-heading">
                Credit <small>· optional</small>
              </span>
              <input
                {...field("credit")}
                aria-label="Credit"
                maxLength={2000}
              />
            </label>
          </>
        ) : (
          <>
            <p>
              Type the words from the page. No text highlight will be saved.
            </p>
            <label>
              Quote
              <textarea {...field("text")} required maxLength={100000} />
            </label>
            <label>
              Who is quoted
              <input {...field("speaker")} />
            </label>
          </>
        )}
        {!more && (
          <button
            type="button"
            className="pdf-capture-more"
            onClick={() => setMore(true)}
          >
            {mode === "typed" ? "Add topics or note" : "Add topics"}
          </button>
        )}
        {more && (
          <label>
            Topics
            <input {...field("topics")} autoFocus />
          </label>
        )}
        {more && mode === "typed" && (
          <label>
            Note
            <textarea {...field("notes")} />
          </label>
        )}
        <div className="research-toolbar">
          <button type="submit" disabled={mode === "box" && !box}>
            {busy ? "Saving…" : mode === "box" ? "Save still" : "Log quote"}
          </button>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
