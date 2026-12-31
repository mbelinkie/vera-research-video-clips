import { offReason, waitReason } from "./off-reason.ts";
import { useState, type FormEvent } from "react";
import {
  LibrarySourceSchema,
  UpdateSourceRequestSchema,
  type LibrarySource,
} from "@research-video/contracts";
import { useExpiryField } from "./project-expiry-drafts.tsx";
import {
  projectPath,
  jsonWrite,
  readResearch,
  ResearchRequestError,
  verifySource,
  type ResearchRequest,
} from "./research-library-data.ts";
import { researchError, useResearchMutation } from "./research-catalog.tsx";

const fields = {
  title: "Title",
  authors: "Authors",
  publication: "Publication",
  publisher: "Publisher",
  date: "Publication date",
  url: "URL",
  credit: "Credit",
} as const;
const fieldNames = Object.keys(fields) as (keyof typeof fields)[];

function fieldText(source: LibrarySource, field: keyof typeof fields) {
  const value = source.bibliography[field]?.value;
  return Array.isArray(value) ? value.join("\n") : (value ?? "");
}

/**
 * r14's one-line citation (`citeOf`, line 342) and its detail wording (line
 * 519): what is known, then what a full citation still lacks.
 */
export function citationLine(source: LibrarySource): string {
  const { bibliography: b, details } = source;
  const authors = b.authors?.value?.join(", ");
  const title = b.title?.value;
  const article = "subtype" in details && details.subtype === "print_article";
  const parts = article
    ? [
        authors,
        title && `“${title}”`,
        b.publication?.value,
        b.date?.value,
        b.url?.value,
      ]
    : [authors, title, b.publisher?.value, b.date?.value];
  const needed = article
    ? { byline: authors, publication: b.publication, date: b.date, URL: b.url }
    : { author: authors, publisher: b.publisher, year: b.date };
  const missing = Object.entries(needed)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  const known = parts.filter(Boolean).join(", ");
  if (!missing.length) return known;
  return `${known ? `${known}. ` : ""}Incomplete: no ${missing.join(", ")}.`;
}

type CitationProps = {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  onSourceChange(source: LibrarySource): void;
};

/**
 * A picture or a typed source opens on its content, so its citation is one
 * line that opens the fields (#805). The form stays mounted while closed, so
 * closing it keeps what was typed. Other sources show the form as it is.
 */
export function CitationEditor(props: CitationProps) {
  const { source, canWrite } = props;
  if (source.kind !== "image" && source.kind !== "offline")
    return <CitationForm {...props} />;
  const filled = fieldNames.filter((field) => fieldText(source, field));
  return (
    <details className="research-citation-line">
      <summary>
        <strong>Citation</strong> {citationLine(source)}
      </summary>
      {canWrite ? (
        <CitationForm {...props} />
      ) : (
        <dl>
          {filled.map((field) => (
            <div key={field}>
              <dt>{fields[field]}</dt>
              <dd>{fieldText(source, field)}</dd>
            </div>
          ))}
        </dl>
      )}
    </details>
  );
}

function CitationForm({
  request,
  source,
  canWrite,
  onSourceChange,
}: CitationProps) {
  type Values = Partial<Record<keyof typeof fields, string>>;
  const [edit, setEdit] = useExpiryField<
    { version: number; values: Values; original: Values } | undefined
  >(`citation:${source.id}:draft`, undefined, canWrite, "Source citation");
  const draft = edit?.values ?? {};
  const stale = !!edit && edit.version !== source.version;
  const [conflict, setConflict] = useState(stale);
  const [review, setReview] = useState<LibrarySource | undefined>(
    stale ? source : undefined,
  );
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const write = useResearchMutation();
  const path = `${projectPath(source.projectId)}/sources/${source.id}`;
  function change(field: keyof typeof fields, value: string, confirm = false) {
    const initial = edit?.original[field] ?? fieldText(source, field);
    const values = { ...draft };
    const original = { ...edit?.original };
    if (!confirm && value === initial) {
      delete values[field];
      delete original[field];
    } else {
      values[field] = value;
      original[field] = initial;
    }
    if (Object.keys(values).length) {
      setEdit({ version: edit?.version ?? source.version, values, original });
    } else {
      setEdit(undefined);
      setConflict(false);
      setReview(undefined);
      setError(undefined);
    }
    setMessage(undefined);
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canWrite || write.current || conflict || !edit) return;
    const bibliography = Object.fromEntries(
      Object.entries(draft).map(([field, input]) => {
        const value = input.trim();
        return [
          field,
          value
            ? {
                value:
                  field === "authors"
                    ? value
                        .split("\n")
                        .map((author) => author.trim())
                        .filter(Boolean)
                    : value,
                state: "confirmed",
              }
            : null,
        ];
      }),
    );
    const body = UpdateSourceRequestSchema.safeParse({
      expectedVersion: edit.version,
      bibliography,
    });
    if (!body.success) {
      setError(body.error.issues[0]?.message ?? "Check citation fields.");
      return;
    }
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const updated = verifySource(
        await readResearch(request, path, LibrarySourceSchema, {
          ...jsonWrite("PATCH", body.data),
          signal: controller.signal,
        }),
        source.projectId,
        source.id,
      );
      if (controller.signal.aborted) return;
      onSourceChange(updated);
      setEdit(undefined);
      setMessage("Citation saved.");
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (caught instanceof ResearchRequestError && caught.status === 409) {
        try {
          const latest = verifySource(
            await readResearch(request, path, LibrarySourceSchema, {
              signal: controller.signal,
            }),
            source.projectId,
            source.id,
          );
          if (controller.signal.aborted) return;
          onSourceChange(latest);
          setReview(latest);
        } catch {
          if (controller.signal.aborted) return;
        }
        setConflict(true);
        setError(
          caught.message +
            " Your citation draft is retained. Review the saved fields before retrying.",
        );
      } else
        setError(researchError(caught, "The citation could not be saved."));
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  async function reloadCitation() {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    try {
      const latest = verifySource(
        await readResearch(request, path, LibrarySourceSchema, {
          signal: controller.signal,
        }),
        source.projectId,
        source.id,
      );
      if (!controller.signal.aborted) {
        onSourceChange(latest);
        setReview(latest);
      }
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "Could not reload citation."));
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <form className="research-citation" onSubmit={(event) => void save(event)}>
      {fieldNames.map((field) => {
        const value = draft[field] ?? fieldText(source, field);
        const state = source.bibliography[field]?.state;
        return (
          <div key={field}>
            <label>
              {fields[field]}
              {field === "authors" ? (
                <textarea
                  placeholder="One author per line"
                  value={value}
                  readOnly={!canWrite}
                  disabled={busy}
                  onChange={(event) => change(field, event.target.value)}
                />
              ) : (
                <input
                  value={value}
                  type={field === "url" ? "url" : "text"}
                  readOnly={!canWrite}
                  disabled={busy}
                  onChange={(event) => change(field, event.target.value)}
                />
              )}
            </label>
            {conflict && review && draft[field] !== undefined && (
              <p>
                Saved {fields[field]}: {fieldText(review, field) || "(empty)"}
              </p>
            )}
            {draft[field] === undefined && state && (
              <small>
                {state === "automatic" ? "Found automatically" : "Confirmed"}
              </small>
            )}
            {canWrite &&
              state === "automatic" &&
              draft[field] === undefined && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => change(field, value, true)}
                >
                  Confirm {fields[field].toLowerCase()}
                </button>
              )}
          </div>
        );
      })}
      {canWrite && (
        <button
          type="submit"
          disabled={busy || conflict || !edit}
          aria-description={offReason(
            [busy, waitReason],
            [conflict, "Resolve the conflicting change first."],
            [!Object.keys(draft).length, "Change a citation field first."],
          )}
        >
          Save citation
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      {conflict && canWrite && (
        <div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void reloadCitation()}
          >
            Reload saved citation
          </button>
          {review && edit && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setEdit({
                  ...edit,
                  version: review.version,
                  original: Object.fromEntries(
                    fieldNames.map((field) => [
                      field,
                      fieldText(review, field),
                    ]),
                  ),
                });
                setConflict(false);
                setReview(undefined);
                setError(undefined);
              }}
            >
              Keep my draft and edit reviewed version
            </button>
          )}
        </div>
      )}
      {message && <p role="status">{message}</p>}
    </form>
  );
}
