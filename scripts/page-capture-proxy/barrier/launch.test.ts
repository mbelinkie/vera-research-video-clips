import { spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { X509Certificate } from "node:crypto";
import {
  clearAfterSelfTest,
  issuerTrap,
  startCanary,
  type Canary,
} from "./launch.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function canary(): Promise<Canary> {
  const made = await startCanary();
  cleanups.push(() => made.close());
  return made;
}

/** Stands in for the capture program: loads its page only on the word "clear". */
function program(before: string): ChildProcess & { text: () => string } {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `${before};
       process.stdin.once("data", (d) => { console.log(String(d) === "clear\\n" ? "page loaded" : "no"); process.exit(0); });`,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  let text = "";
  child.stdout!.on("data", (chunk) => (text += String(chunk)));
  cleanups.push(() => child.kill("SIGKILL"));
  return Object.assign(child, { text: () => text });
}
const ready = `console.log("self-test ready")`;
const quick = { graceMilliseconds: 200, timeoutMilliseconds: 5_000 };

describe("canary (#877)", () => {
  it("counts TCP and UDP contacts after its own check", async () => {
    const heard = await canary();
    expect(heard.touches()).toBe(0);
    connect(heard.port, "127.0.0.1").on("error", () => {});
    const packet = createSocket("udp4");
    packet.send("x", heard.port, "127.0.0.1", () => packet.close());
    await vi.waitFor(() => expect(heard.touches()).toBe(2));
  });

  it("makes a certificate that names the canary as its issuer's address", async () => {
    const heard = await canary();
    const trap = new X509Certificate(Buffer.from(issuerTrap(heard), "base64"));
    expect(trap.infoAccess).toContain(`http://127.0.0.1:${heard.port}/issuer`);
    expect(heard.touches()).toBe(0);
  });
});

describe("a page loads only after a clean self-test (#877)", () => {
  it("clears a program that reached nothing", async () => {
    const child = program(ready);
    await clearAfterSelfTest(child, await canary(), quick);
    await vi.waitFor(() => expect(child.text()).toContain("page loaded"));
  });

  it("ends a program whose self-test reached the canary", async () => {
    const heard = await canary();
    const child = program(
      `require("net").connect(${heard.port}, "127.0.0.1").on("error", () => {}); ${ready}`,
    );
    await expect(clearAfterSelfTest(child, heard, quick)).rejects.toThrow(
      "reached a private address",
    );
    await vi.waitFor(() => expect(child.signalCode).toBe("SIGKILL"));
    expect(child.text()).not.toContain("page loaded");
  });

  it("ends a program that never reports", async () => {
    const child = program("0");
    await expect(
      clearAfterSelfTest(child, await canary(), {
        ...quick,
        timeoutMilliseconds: 300,
      }),
    ).rejects.toThrow("did not finish");
    await vi.waitFor(() => expect(child.signalCode).toBe("SIGKILL"));
  });

  it("passes on why a program refused to start", async () => {
    const child = program(
      `console.log("barrier-unavailable sandboxOff"); process.exit(5)`,
    );
    await expect(
      clearAfterSelfTest(child, await canary(), quick),
    ).rejects.toThrow("barrier-unavailable sandboxOff");
  });
});
