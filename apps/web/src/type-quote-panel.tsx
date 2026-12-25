import {
  describeOff,
  offReason,
  viewerReason,
  waitReason,
} from "./off-reason.ts";
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import type { LibrarySource } from "@research-video/contracts";
import { emptyOfflineDraft, saveAddTyped } from "./add-source-dialog.tsx";
import type { ResearchRequest } from "./research-library-data.ts";
import type { QuoteItem } from "./typed-quote-model.ts";
import {
  picturePath,
  uploadPicture,
  validatePictureFile,
  type PictureAuth,
} from "./typed-quote-pictures.tsx";
import { LiftedTypeQuotePanel } from "./lifted/type-quote-panel.generated.tsx";
import {
  emptyTypeQuote,
  nextTypeQuoteDraft,
  typeQuotePanelValues,
  typeQuoteRequestDraft,
  type TypeQuoteDraft,
} from "./lifted/type-quote-panel-values.ts";
import "./offline-source-workspace.css";

/** Save one typed quote to an existing offline source. */
export async function saveTypeQuote({
  request,
  source,
  canWrite,
  draft,
  quoteKey,
  signal,
}: {
  request: ResearchRequest;
  source: Pick<LibrarySource, "id" | "projectId">;
  canWrite: boolean;
  draft: TypeQuoteDraft;
  quoteKey: string;
  signal: AbortSignal;
}): Promise<QuoteItem | undefined> {
  return saveAddTyped({
    request,
    projectId: source.projectId,
    canWrite,
    source: emptyOfflineDraft(),
    quote: typeQuoteRequestDraft(draft),
    sourceKey: "",
    quoteKey,
    existingSourceId: source.id,
    signal,
    onSource: () => {},
  });
}

export type TypeQuoteContinuation = { item: QuoteItem; more: boolean };

/** The saved item is the only permitted attachment owner. Publish its receipt
 * before attempting the picture write so a failure cannot create a second quote. */
export async function saveTypeQuoteWithPicture({
  pending,
  file,
  more,
  upload,
  onPersisted,
  ...args
}: Parameters<typeof saveTypeQuote>[0] & {
  pending?: TypeQuoteContinuation | undefined;
  file?: File | undefined;
  more: boolean;
  upload(path: string, file: File, signal: AbortSignal): Promise<void>;
  onPersisted(receipt: TypeQuoteContinuation): void;
}): Promise<TypeQuoteContinuation | undefined> {
  if (!args.canWrite || args.signal.aborted) return;
  if (file) validatePictureFile(file);
  const item = pending?.item ?? (await saveTypeQuote(args));
  if (!item || args.signal.aborted) return;
  if (
    item.kind !== "quote" ||
    item.projectId !== args.source.projectId ||
    item.sourceId !== args.source.id
  )
    throw new Error("Saved quote did not match the open source.");
  const receipt = pending ?? { item, more };
  if (!pending) onPersisted(receipt);
  if (args.signal.aborted) return;
  if (file)
    await upload(
      picturePath(item.projectId, "quote", item.id),
      file,
      args.signal,
    );
  if (!args.signal.aborted) return receipt;
}

const textField = '[data-f="tq-text"]';

/** r14's "Type a quote" panel (`data-f="tq"`) for an offline source. */
export function TypeQuotePanel({
  request,
  source,
  canWrite,
  currentUserId,
  pictureAuth,
  onPersisted,
  receipt = "",
  onSaved,
  onClose,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  currentUserId?: string | undefined;
  pictureAuth: PictureAuth;
  onPersisted(): void;
  /** Shown on open, as after a typed Add's Save and add another. */
  receipt?: string;
  onSaved(item: QuoteItem, more: boolean): void;
  onClose(): void;
}) {
  const registry = useContext(ProjectDraftContext);
  const key = `type-quote:${source.id}:${source.version}`;
  const draftOrigin = useRef(key);
  const saved = canWrite
    ? registry?.peek<{ draft: TypeQuoteDraft; intent: string }>(key)?.value
    : undefined;
  const [draft, setDraft] = useState(() =>
    saved ? { ...saved.draft, receipt } : emptyTypeQuote(receipt),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [picture, setPicture] = useState<File>();
  const [pending, setPending] = useState<TypeQuoteContinuation>();
  const pendingRef = useRef<TypeQuoteContinuation | undefined>(undefined);
  const picker = useRef<HTMLInputElement>(null);
  const quoteKey = useRef(saved?.intent ?? crypto.randomUUID());
  useLayoutEffect(() => {
    if (!registry || !canWrite || draftOrigin.current !== key) return;
    registry.consume(key);
    if (pendingRef.current) return;
    const { receipt: _receipt, ...fields } = draft;
    const empty = emptyTypeQuote();
    const dirty =
      fields.text ||
      fields.who ||
      fields.role ||
      fields.loc ||
      fields.topics ||
      fields.note ||
      fields.locKind !== empty.locKind;
    if (dirty)
      return registry.bind(
        key,
        { draft: { ...fields, receipt: "" }, intent: quoteKey.current },
        "Typed quote",
      );
  });
  const operation = useRef<AbortController | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const focusText = () =>
    root.current?.querySelector<HTMLElement>(textField)?.focus();

  useLayoutEffect(() => {
    focusText();
    return () => operation.current?.abort();
  }, []);
  useLayoutEffect(() => {
    if (!canWrite) operation.current?.abort();
    const locked = busy || !!pending || !canWrite;
    for (const field of root.current?.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement
    >('input:not([type="file"]), textarea') ?? [])
      field.readOnly = locked;
    for (const field of root.current?.querySelectorAll<HTMLSelectElement>(
      "select",
    ) ?? [])
      field.disabled = locked;
    const control =
      root.current?.querySelector<HTMLButtonElement>('[data-f="tq-pic"]');
    if (control) control.disabled = busy || !canWrite;
    describeOff(
      control,
      offReason([!canWrite, viewerReason], [busy, waitReason]),
    );
    for (const button of root.current?.querySelectorAll<HTMLButtonElement>(
      'button[data-f="tq-close"], button:not([data-f])',
    ) ?? []) {
      if (
        button.dataset.f === "tq-close" ||
        button.textContent?.trim() === "Cancel"
      )
        button.disabled = busy;
    }
    for (const more of [false, true]) {
      const save = root.current?.querySelector<HTMLButtonElement>(
        more ? '[data-f="tq-save-more"]' : '[data-f="tq-save"]',
      );
      if (save)
        save.disabled =
          busy ||
          !canWrite ||
          (!pending && !draft.text.trim()) ||
          (!!pending && pending.more !== more);
      describeOff(
        save,
        offReason(
          [!save?.disabled, ""],
          [!canWrite, viewerReason],
          [busy, waitReason],
          [pending, "Finish saving with the other Save button."],
          [true, "Type the quote first."],
        ),
      );
    }
  }, [busy, pending, canWrite, draft.text]);
  useLayoutEffect(
    () => () => operation.current?.abort(),
    [request, source.id, source.projectId],
  );

  async function save(more: boolean) {
    if (!canWrite || operation.current) return;
    if (!pendingRef.current && !draft.text.trim()) {
      setDraft({ ...draft, bad: true });
      focusText();
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await saveTypeQuoteWithPicture({
        pending: pendingRef.current,
        file: picture,
        more,
        upload: (path, file, signal) =>
          uploadPicture(path, file, pictureAuth, signal),
        onPersisted: (saved) => {
          pendingRef.current = saved;
          setPending(saved);
          if (picture) onPersisted();
        },
        request,
        source,
        canWrite,
        draft,
        quoteKey: quoteKey.current,
        signal: controller.signal,
      });
      if (!saved || controller.signal.aborted) return;
      pendingRef.current = undefined;
      setPending(undefined);
      setPicture(undefined);
      quoteKey.current = crypto.randomUUID();
      if (saved.more) setDraft(nextTypeQuoteDraft(source, saved.item, draft));
      onSaved(saved.item, saved.more);
      if (saved.more) queueMicrotask(focusText);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          (pendingRef.current
            ? "Quote saved. Retry the picture with Save, or remove it and Save to continue. Cancel closes without the picture. "
            : "") +
            (cause instanceof Error
              ? cause.message
              : "Unable to save; retry the same quote."),
        );
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  const values = typeQuotePanelValues({
    source,
    draft,
    busy,
    canWrite,
    error,
    currentUserId,
    pictureName: picture?.name,
    picturePending: !!pending,
    pendingMore: pending?.more,
    onPicture: () => {
      if (!canWrite || operation.current) return;
      if (picture) setPicture(undefined);
      else picker.current?.click();
    },
    onDraft: (next) => {
      if (!canWrite || operation.current || pendingRef.current) return;
      setDraft(next);
      // A changed quote is a new save intent.
      quoteKey.current = crypto.randomUUID();
    },
    onSave: (more) => {
      if (pendingRef.current && pendingRef.current.more !== more) return;
      void save(more);
    },
    onClose: () => {
      if (operation.current) return;
      const saved = pendingRef.current;
      if (saved) onSaved(saved.item, false);
      else onClose();
    },
  });

  // Escape closes the panel only while there is nothing to lose. The location
  // menu uses Escape itself.
  const untouched =
    !busy &&
    !pending &&
    !picture &&
    ![draft.text, draft.who, draft.role, draft.loc, draft.note].some((field) =>
      field.trim(),
    );

  return (
    <div
      ref={root}
      className="type-quote-panel"
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          !untouched ||
          event.nativeEvent.isComposing ||
          event.target instanceof HTMLSelectElement
        )
          return;
        event.preventDefault();
        onClose();
      }}
    >
      <LiftedTypeQuotePanel {...values} />
      <input
        ref={picker}
        type="file"
        aria-label="Quote picture"
        accept="image/jpeg,image/png,image/webp"
        hidden
        disabled={busy || !canWrite}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!canWrite || operation.current || !file) return;
          try {
            validatePictureFile(file);
            setPicture(file);
            if (!pendingRef.current) setError(undefined);
          } catch (cause) {
            setError(
              cause instanceof Error ? cause.message : "Invalid picture.",
            );
          }
        }}
      />
      {error && (
        <p role="alert" className="visually-hidden">
          {error}
        </p>
      )}
    </div>
  );
}
