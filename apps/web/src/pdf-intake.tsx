import { useExpiryField } from "./project-expiry-drafts.tsx";
import { useRef, useState, type FormEvent } from "react";
import {
  LibrarySourceSchema,
  MaxPdfBytes,
  PdfFileImportSchema,
  PdfUrlImportSchema,
} from "@research-video/contracts";
import { researchError, useResearchMutation } from "./research-catalog.tsx";
import {
  jsonWrite,
  projectPath,
  readResearch,
  verifySource,
  type ResearchRequest,
} from "./research-library-data.ts";

export function PdfIntake({
  request,
  projectId,
  initialUrl = "",
  onCreated,
  onCancel,
}: {
  request: ResearchRequest;
  projectId: string;
  initialUrl?: string;
  onCreated(id: string): void;
  onCancel(): void;
}) {
  const [mode, setMode] = useExpiryField<"url" | "file">(
    "intake:pdf:mode",
    initialUrl ? "url" : "file",
  );
  const [file, setFile] = useState<File>();
  const [url, setUrl] = useExpiryField(
    "intake:pdf:url",
    initialUrl,
    true,
    "PDF address",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const write = useResearchMutation();
  const [intent, setIntent] = useExpiryField(
    "intake:pdf:intent",
    () => crypto.randomUUID(),
    mode === "url",
    undefined,
    true,
  );
  const key = useRef(intent);

  function changed() {
    key.current = crypto.randomUUID();
    setIntent(key.current);
    setError(undefined);
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (write.current) return;
    let init: RequestInit;
    if (mode === "file") {
      if (!file || file.size > MaxPdfBytes) {
        setError("Choose a PDF file up to 20 MiB.");
        return;
      }
      const metadata = PdfFileImportSchema.safeParse({
        title: file.name,
        idempotencyKey: key.current,
      });
      if (!metadata.success) {
        setError("Choose a PDF with a valid file name.");
        return;
      }
      const body = new FormData();
      body.append("metadata", JSON.stringify(metadata.data));
      body.append("pdf", file);
      init = { method: "POST", body };
    } else {
      const body = PdfUrlImportSchema.safeParse({
        url: url.trim(),
        idempotencyKey: key.current,
      });
      if (!body.success) {
        setError("Enter a public HTTP or HTTPS PDF URL.");
        return;
      }
      init = jsonWrite("POST", body.data);
    }
    const controller = new AbortController();
    write.current = controller;
    setError(undefined);
    setBusy(true);
    try {
      const source = verifySource(
        await readResearch(
          request,
          `${projectPath(projectId)}/pdfs/from-${mode}`,
          LibrarySourceSchema,
          {
            ...init,
            signal: controller.signal,
          },
        ),
        projectId,
      );
      if (!controller.signal.aborted) onCreated(source.id);
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "The PDF could not be added."));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      write.current = null;
    }
  }

  return (
    <form
      className="research-detail research-intake"
      onSubmit={(event) => void add(event)}
    >
      <h2>Add PDF</h2>
      <label>
        Import from{" "}
        <select
          value={mode}
          disabled={busy}
          onChange={(event) => {
            setMode(event.target.value === "url" ? "url" : "file");
            changed();
          }}
        >
          <option value="file">File</option>
          <option value="url">Public URL</option>
        </select>
      </label>
      {mode === "file" ? (
        <label>
          PDF file{" "}
          <input
            type="file"
            accept="application/pdf,.pdf"
            required
            disabled={busy}
            onChange={(event) => {
              setFile(event.target.files?.[0]);
              changed();
            }}
          />
        </label>
      ) : (
        <label>
          PDF URL{" "}
          <input
            type="url"
            value={url}
            required
            disabled={busy}
            onChange={(event) => {
              setUrl(event.target.value);
              changed();
            }}
          />
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="research-toolbar">
        <button type="submit" disabled={busy}>
          {busy ? "Adding PDF…" : "Add PDF"}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
