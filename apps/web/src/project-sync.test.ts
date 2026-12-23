import { describe, expect, it } from "vitest";
import { watchReads, type ProjectSync } from "./project-sync.ts";
import {
  ResearchRequestError,
  ResearchScopeError,
} from "./research-library-data.ts";

/** Runs the reads in order and lists what the header was told after each. */
async function told(...reads: (Error | "ok")[]) {
  const reports: ProjectSync[] = [];
  let next: Error | "ok" = "ok";
  const read = watchReads(
    async () => {
      if (next !== "ok") throw next;
      return next;
    },
    (sync) => reports.push(sync),
  );
  const after: (ProjectSync | undefined)[] = [];
  for (next of reads) {
    await read(new AbortController().signal).catch((error) =>
      expect(error).toBe(next),
    );
    after.push(reports.at(-1));
  }
  return after;
}

const dropped = new Error("Failed to fetch");
const refused = (status: number) => new ResearchRequestError(status, "No");

describe("watchReads (#819)", () => {
  it("reports a failure only at the second failed read in a row", async () => {
    expect(await told("ok", dropped, "ok", dropped, dropped, dropped)).toEqual([
      "synced",
      "synced",
      "synced",
      "synced",
      "failed",
      "failed",
    ]);
  });

  it("goes back after one read that succeeds", async () => {
    expect(await told(dropped, dropped, "ok", dropped)).toEqual([
      undefined,
      "failed",
      "synced",
      "synced",
    ]);
  });

  it("counts a server error and an answer it cannot use", async () => {
    expect(await told(refused(503), refused(500))).toEqual([
      undefined,
      "failed",
    ]);
    expect(
      await told(new ResearchScopeError("Other project"), dropped),
    ).toEqual([undefined, "failed"]);
  });

  it.each([401, 403, 404])(
    "does not count a %s, which VERA answered",
    async (status) => {
      expect(await told("ok", refused(status), refused(status))).toEqual([
        "synced",
        "synced",
        "synced",
      ]);
      expect(await told(dropped, refused(status), dropped)).toEqual([
        undefined,
        "synced",
        "synced",
      ]);
    },
  );

  it("ignores a read that was cancelled", async () => {
    const reports: ProjectSync[] = [];
    const controller = new AbortController();
    const read = watchReads(
      async () => {
        controller.abort();
        throw new Error("Aborted");
      },
      (sync) => reports.push(sync),
    );
    for (let i = 0; i < 3; i += 1)
      await expect(read(controller.signal)).rejects.toThrow("Aborted");
    expect(reports).toEqual([]);
  });
});
