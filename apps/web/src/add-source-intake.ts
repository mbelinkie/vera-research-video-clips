/** What Add a source saves for a web page, image, audio or PDF (#815). Each
 * call is one write; the caller keeps the key until the entry changes, so a
 * retry cannot add the source twice. */
import {
  AudioFileImportSchema,
  AudioUrlImportSchema,
  CreateSourceRequestSchema,
  ImportWebPageRequestSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  MaxPdfBytes,
  PdfFileImportSchema,
  PdfUrlImportSchema,
  StillUploadSchema,
  StillUrlImportSchema,
} from "@research-video/contracts";
import { originalChecksum } from "./audio-original.ts";
import {
  createResearchSource,
  jsonWrite,
  projectPath,
  readResearch,
  ResearchRequestError,
  verifySource,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  attachSourceReason,
  verifyAddedWebPage,
  type PendingSourceReason,
} from "./source-reason.ts";
import { verifyStillReceipt } from "./still-workspace-values.ts";

export type AddWrite = {
  request: ResearchRequest;
  projectId: string;
  key: string;
  signal: AbortSignal;
};

export type AddedSource = {
  id: string;
  /** The page was already in the project; this is the address as submitted. */
  reusedUrl?: string | undefined;
  /** A Why note that did not save, kept for the opened source. */
  note?: PendingSourceReason | undefined;
  /** The original, so this device can play it at once. */
  audioFile?: File | undefined;
};

export type AddDetails = {
  title: string;
  topics: string;
  credit: string;
  licence: string;
  altText: string;
  pageUrl: string;
  originalUrl: string;
  usageNote: string;
};

export function emptyAddDetails(): AddDetails {
  return {
    title: "",
    topics: "",
    credit: "",
    licence: "",
    altText: "",
    pageUrl: "",
    originalUrl: "",
    usageNote: "",
  };
}

/** The kinds of file VERA keeps a copy or a preview of. */
export function copyKind(
  file: Pick<File, "name" | "type">,
): "image" | "audio" | undefined {
  if (
    /^image\/(?:jpeg|png|webp)$/u.test(file.type) ||
    (!file.type && /\.(?:jpe?g|png|webp)$/iu.test(file.name))
  )
    return "image";
  if (
    file.type.startsWith("audio/") ||
    /\.(?:wav|mp3|m4a|ogg|flac|webm)$/iu.test(file.name)
  )
    return "audio";
  return undefined;
}

/** A source name to start from, as the audio form always offered. */
export function fileTitle(file: Pick<File, "name">) {
  return file.name.replace(/\.[^.]+$/u, "").slice(0, 500);
}

export async function addWebPage(
  { request, projectId, key, signal }: AddWrite,
  submitted: string,
  why: string,
  localImport: boolean,
): Promise<AddedSource> {
  const body = ImportWebPageRequestSchema.safeParse({
    mode: "public_url",
    url: submitted.trim(),
    idempotencyKey: key,
  });
  if (
    !body.success ||
    body.data.mode !== "public_url" ||
    new URL(body.data.url).username ||
    new URL(body.data.url).password
  )
    throw new Error(
      "Enter a public HTTP or HTTPS page address without credentials.",
    );
  const { url } = body.data;
  const path = projectPath(projectId);
  const { source, reused } = localImport
    ? await createResearchSource(
        request,
        `${path}/web-page-sources`,
        { ...jsonWrite("POST", body.data), signal },
        "local",
      )
    : await createResearchSource(request, `${path}/sources`, {
        ...jsonWrite(
          "POST",
          CreateSourceRequestSchema.parse({
            kind: "web_page",
            idempotencyKey: key,
            bibliography: { url: { value: url, state: "confirmed" } },
            details: {
              submittedUrl: url,
              extraction: { status: "failed", reason: "unavailable" },
            },
          }),
        ),
        signal,
      });
  verifySource(source, projectId);
  if (source.kind !== "web_page")
    throw new Error("The added source is not a web page.");
  if (why) verifyAddedWebPage(source, projectId, url);
  const note = await attachSourceReason(
    request,
    projectId,
    source.id,
    why,
    signal,
  );
  return { id: source.id, note, reusedUrl: reused ? url : undefined };
}

const pdfTooLarge = "This PDF is too large. VERA takes PDFs up to 20 MB.";

/** A PDF refusal as its card shows it: what is wrong, then what to do. */
export function readPdfRefusal(error: string) {
  const [, title, advice] =
    /^(This PDF is too large|Too many pages|This PDF is password-protected|This PDF can’t be opened|This is not a PDF)\. (.+)$/su.exec(
      error,
    ) ?? [];
  return title && advice
    ? { title, advice, notPdf: title === "This is not a PDF" }
    : undefined;
}

/** Translate only known bounded importer refusals, not arbitrary parser output. */
export function pdfImportRefusal(error: unknown): string | undefined {
  if (!(error instanceof ResearchRequestError)) return undefined;
  if (error.status === 413) return pdfTooLarge;
  if (error.code === "invalid_pdf") {
    switch (error.message) {
      case "Password-protected PDFs cannot be imported.":
        return "This PDF is password-protected. Remove the password and add it again.";
      case "Choose a PDF with 1 to 1,000 pages.":
        return "Too many pages. VERA takes PDFs of 1 to 1,000 pages.";
      case "This PDF is damaged or could not be read.":
        return "This PDF can’t be opened. The file is damaged or incomplete. Save it again from where it came from, then choose it here.";
    }
  }
  if (
    error.code === "pdf_request_failed" &&
    error.message === "Choose a valid PDF file."
  )
    return "This is not a PDF. Choose a PDF file or edit the link.";
  return undefined;
}

export async function addPdf(
  { request, projectId, key, signal }: AddWrite,
  pdf: File | string,
): Promise<AddedSource> {
  let init: RequestInit;
  if (typeof pdf === "string") {
    const body = PdfUrlImportSchema.safeParse({
      url: pdf.trim(),
      idempotencyKey: key,
    });
    if (!body.success) throw new Error("Enter a public HTTP or HTTPS PDF URL.");
    init = jsonWrite("POST", body.data);
  } else {
    if (pdf.size > MaxPdfBytes)
      throw new Error(
        `${pdfTooLarge} This one is ${(pdf.size / 1024 / 1024).toFixed(1)} MB.`,
      );
    const metadata = PdfFileImportSchema.safeParse({
      title: pdf.name,
      idempotencyKey: key,
    });
    if (!metadata.success)
      throw new Error("Choose a PDF with a valid file name.");
    const body = new FormData();
    body.append("metadata", JSON.stringify(metadata.data));
    body.append("pdf", pdf);
    init = { method: "POST", body };
  }
  try {
    const source = verifySource(
      await readResearch(
        request,
        `${projectPath(projectId)}/pdfs/from-${typeof pdf === "string" ? "url" : "file"}`,
        LibrarySourceSchema,
        { ...init, signal },
      ),
      projectId,
    );
    if (typeof pdf === "string" && source.kind !== "pdf")
      throw new Error("The saved PDF could not be verified.");
    return { id: source.id };
  } catch (error) {
    const refusal = pdfImportRefusal(error);
    if (refusal) throw new Error(refusal);
    throw error;
  }
}

function previewBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]!);
    reader.onerror = () =>
      reject(new Error("The audio preview could not be read."));
    reader.readAsDataURL(blob);
  });
}

export async function addAudio(
  { request, projectId, key, signal }: AddWrite,
  audio: File | string,
  details: AddDetails,
): Promise<AddedSource> {
  const fields = {
    title: details.title.trim(),
    idempotencyKey: key,
  };
  let input;
  if (typeof audio === "string") {
    const body = AudioUrlImportSchema.safeParse({
      ...fields,
      url: audio.trim(),
    });
    if (!body.success)
      throw new Error(
        "Check the audio address and source name, then try again.",
      );
    input = body.data;
  } else {
    const originalSha256 = await originalChecksum(audio);
    // Only adding a sound file needs the decoder, so it loads then.
    const { prepareLocalAudio } = await import("./audio-waveform.ts");
    const { preview, ...analysis } = await prepareLocalAudio(audio);
    input = AudioFileImportSchema.parse({
      ...fields,
      ...analysis,
      originalSha256,
      previewBase64: await previewBase64(preview),
    });
  }
  signal.throwIfAborted();
  const source = verifySource(
    await readResearch(
      request,
      `${projectPath(projectId)}/audio/from-${typeof audio === "string" ? "url" : "file"}`,
      LibrarySourceSchema,
      { ...jsonWrite("POST", input), signal },
    ),
    projectId,
  );
  return {
    id: source.id,
    audioFile: typeof audio === "string" ? undefined : audio,
  };
}

const IMAGE_FIELDS: Record<string, string> = {
  url: "Enter a public HTTP or HTTPS image link.",
  title: "Check the title, then try again.",
  topics: "Check the topics, then try again.",
  pageUrl: "Enter the page URL in full, starting with https://.",
  originalUrl: "Enter the original image URL in full, starting with https://.",
};

export async function addImage(
  { request, projectId, key, signal }: AddWrite,
  image: File | string,
  details: AddDetails,
): Promise<AddedSource> {
  const link = typeof image === "string";
  const topics = details.topics
    .split(/[,\n]/u)
    .map((topic) => topic.trim())
    .filter(Boolean);
  const optional = Object.fromEntries(
    (
      [
        "credit",
        "licence",
        "usageNote",
        "pageUrl",
        "altText",
        ...(link ? [] : (["originalUrl"] as const)),
      ] as const
    )
      .map((field) => [field, details[field].trim()])
      .filter(([, value]) => value),
  );
  const metadata = {
    idempotencyKey: key,
    title: details.title.trim(),
    ...(topics.length ? { topics } : {}),
    ...optional,
    ...(link ? { url: image.trim() } : {}),
  };
  const checked = (link ? StillUrlImportSchema : StillUploadSchema).safeParse(
    metadata,
  );
  if (!checked.success)
    throw new Error(
      IMAGE_FIELDS[String(checked.error.issues[0]?.path[0])] ??
        "Check the image details, then try again.",
    );
  let init: RequestInit;
  if (link) init = jsonWrite("POST", metadata);
  else {
    const body = new FormData();
    body.append("metadata", JSON.stringify(metadata));
    body.append("image", image);
    init = { method: "POST", body };
  }
  const item = verifyStillReceipt(
    await readResearch(
      request,
      `${projectPath(projectId)}/stills/from-${link ? "url" : "file"}`,
      LibraryItemSchema,
      { ...init, signal },
    ),
    { projectId, sourceId: undefined },
  );
  return { id: item.sourceId };
}
