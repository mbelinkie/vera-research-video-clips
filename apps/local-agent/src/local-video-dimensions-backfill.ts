import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  LibrarySourceSchema,
  LocalVideoDimensionsRepairSchema,
  type LibrarySource,
} from "@research-video/contracts";
import { probeReferenceVideo } from "@research-video/media/local-file-video";
import { OriginalUnavailable, resolveOriginal } from "./local-file-original.ts";
import {
  requestLocalFileCloud,
  type LocalFileDependencies,
} from "./local-files.ts";

export type DimensionBackfillOutcome = {
  sourceId: string;
  status:
    | "skipped"
    | "unchanged"
    | "would_update"
    | "updated"
    | "relink_required"
    | "conflict"
    | "failed";
};

type Options = {
  projectId: string;
  authorization: string;
  apply?: boolean;
  signal: AbortSignal;
};

type Dependencies = Pick<
  LocalFileDependencies,
  "cloudOrigin" | "locations" | "tools" | "fetch"
>;

function statusCode(error: unknown) {
  return error && typeof error === "object" && "statusCode" in error
    ? error.statusCode
    : undefined;
}

export async function backfillLocalVideoDimensions(
  options: Options,
  dependencies: Dependencies,
): Promise<DimensionBackfillOutcome[]> {
  const { signal, authorization } = options;
  const projectId = z.uuid().parse(options.projectId);
  const base = `/api/projects/${projectId}`;
  const fetchCloud = dependencies.fetch ?? globalThis.fetch;
  const cloud = <T>(
    path: string,
    schema: z.ZodType<T>,
    method: "GET" | "HEAD" | "POST" = "GET",
    body?: unknown,
  ) =>
    requestLocalFileCloud(
      dependencies,
      fetchCloud,
      authorization,
      path,
      schema,
      signal,
      method,
      body,
    );

  signal.throwIfAborted();
  const { id: userId } = await cloud(
    "/api/session/profile",
    z.object({ id: z.uuid() }),
  );
  await cloud(base + "/source-write-access", z.undefined(), "HEAD");
  // Complete the stable ID-ordered snapshot before any file reads or writes.
  // Omitting hidden and sort deliberately includes hidden/unknown-date rows.
  const sources: LibrarySource[] = [];
  let lastId = "";
  for (let offset = 0; ; offset += 100) {
    signal.throwIfAborted();
    if (offset > 100_000) throw new Error("Source scan exceeded its limit.");
    const page = await cloud(
      base + `/sources?kind=local_video&limit=100&offset=${offset}`,
      z.array(LibrarySourceSchema).max(100),
    );
    for (const source of page) {
      const id = source.id.toLowerCase();
      if (source.projectId !== projectId || id <= lastId)
        throw new Error("Source scan returned inconsistent results.");
      lastId = id;
      sources.push(source);
    }
    if (page.length < 100) break;
  }

  const outcomes: DimensionBackfillOutcome[] = [];
  for (const source of sources) {
    signal.throwIfAborted();
    let status: DimensionBackfillOutcome["status"];
    try {
      const details = source.details;
      if (
        source.kind !== "local_video" ||
        !("localFile" in details) ||
        !details.localFile
      ) {
        outcomes.push({ sourceId: source.id, status: "skipped" });
        continue;
      }
      const identity = LocalVideoDimensionsRepairSchema.shape.identity.parse(
        details.localFile,
      );
      const expectedVersion =
        LocalVideoDimensionsRepairSchema.shape.expectedVersion.parse(
          source.version,
        );
      const original = await resolveOriginal(
        dependencies.locations.get({ userId, projectId, sourceId: source.id }),
        identity,
        signal,
      );
      let measured: Awaited<ReturnType<typeof probeReferenceVideo>>;
      try {
        measured = await probeReferenceVideo(
          original.file.fd,
          dependencies.tools,
          signal,
        );
        await original.check();
        signal.throwIfAborted();
        if (
          measured.container.startsWith("mov") !==
            ["mp4", "mov"].includes(identity.format) ||
          ("durationMs" in details &&
            details.durationMs !== undefined &&
            details.durationMs !== measured.durationMs)
        )
          throw new Error("Registered video metadata did not match.");
      } finally {
        await original.file.close();
      }
      signal.throwIfAborted();
      const { width, height } = measured;
      const body = LocalVideoDimensionsRepairSchema.parse({
        identity,
        expectedVersion,
        width,
        height,
      });
      if (
        "width" in details &&
        "height" in details &&
        details.width === width &&
        details.height === height
      ) {
        status = "unchanged";
      } else if (options.apply !== true) {
        status = "would_update";
      } else {
        const updated = await cloud(
          base + `/local-files/${source.id}/display-dimensions`,
          LibrarySourceSchema,
          "POST",
          body,
        );
        if (
          !isDeepStrictEqual(updated, {
            ...source,
            version: expectedVersion + 1,
            details: { ...details, width, height },
          })
        )
          throw new Error("Unexpected dimension repair result.");
        status = "updated";
      }
    } catch (error) {
      signal.throwIfAborted();
      if (statusCode(error) === 401 || statusCode(error) === 403)
        throw new Error("Project access was refused during the scan.");
      status =
        error instanceof OriginalUnavailable
          ? "relink_required"
          : statusCode(error) === 409
            ? "conflict"
            : "failed";
    }
    outcomes.push({ sourceId: source.id, status });
  }
  signal.throwIfAborted();
  return outcomes;
}
