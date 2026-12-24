// UNFINISHED (#877): stopped after a design review. Not a security boundary to ship.
/**
 * Starts the capture program behind the barrier (#877) and lets it load a page
 * only once its self-test has shown that nothing gets past.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Canary {
  readonly port: number;
  readonly touches: () => number;
  close(): void;
}

const pause = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * A loopback listener, TCP and UDP on one port, that nothing should reach. It is
 * first reached on purpose, because a deaf canary would pass every self-test.
 */
export async function startCanary(): Promise<Canary> {
  let touches = 0;
  const tcp = createServer((socket) => {
    touches += 1;
    socket.on("error", () => {});
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    tcp.once("error", reject);
    tcp.listen(0, "127.0.0.1", resolve);
  });
  const { port } = tcp.address() as AddressInfo;
  const udp = createSocket("udp4");
  udp.on("message", () => (touches += 1));
  const close = () => {
    tcp.close();
    udp.close();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      udp.once("error", reject);
      udp.bind(port, "127.0.0.1", resolve);
    });
    const knock = connect(port, "127.0.0.1");
    knock.on("error", () => {});
    const packet = createSocket("udp4");
    packet.send("x", port, "127.0.0.1");
    for (let tries = 0; touches < 2 && tries < 40; tries += 1) await pause(25);
    knock.destroy();
    packet.close();
    if (touches !== 2)
      throw new Error("The canary did not hear a test contact");
  } catch (error) {
    close();
    throw error;
  }
  touches = 0;
  return { port, touches: () => touches, close };
}

/**
 * A throwaway certificate that sends whoever checks it to the canary for its
 * issuer. macOS does that fetch in a system process outside the kernel rule.
 */
export function issuerTrap(canary: Canary): string {
  const at = mkdtempSync(join(tmpdir(), "vera-capture-trap-"));
  const ssl = (...args: string[]) =>
    execFileSync("openssl", args, { cwd: at, stdio: "ignore" });
  try {
    const request = (key: string, name: string, ...rest: string[]) =>
      ssl(
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        `/CN=${name}`,
        "-keyout",
        key,
        ...rest,
      );
    // A new issuer name each time, so no earlier answer can be reused.
    request(
      "ca.key",
      `VERA self-test ${canary.port}-${Date.now()}`,
      "-x509",
      "-days",
      "2",
      "-out",
      "ca.pem",
    );
    request("leaf.key", "self-test.invalid", "-out", "leaf.csr");
    writeFileSync(
      join(at, "leaf.ext"),
      `subjectAltName=DNS:self-test.invalid\nextendedKeyUsage=serverAuth\nauthorityInfoAccess=caIssuers;URI:http://127.0.0.1:${canary.port}/issuer\n`,
    );
    ssl(
      "x509",
      "-req",
      "-in",
      "leaf.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-set_serial",
      String(Date.now()),
      "-days",
      "2",
      "-extfile",
      "leaf.ext",
      "-outform",
      "DER",
      "-out",
      "leaf.der",
    );
    return readFileSync(join(at, "leaf.der")).toString("base64");
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
}

/**
 * Answers the program's self-test. "clear" is the only word that lets it load a
 * page; any contact with the canary, an exit or a missing report ends it.
 */
export async function clearAfterSelfTest(
  child: ChildProcess,
  canary: Canary,
  { graceMilliseconds = 500, timeoutMilliseconds = 20_000 } = {},
): Promise<void> {
  let text = "";
  const stop = (reason: string): never => {
    child.kill("SIGKILL");
    throw new Error(`Capture refused: ${reason}`);
  };
  const outcome = await new Promise<"ready" | "ended" | "late">((resolve) => {
    const timer = setTimeout(() => resolve("late"), timeoutMilliseconds);
    const settle = (value: "ready" | "ended") => {
      clearTimeout(timer);
      resolve(value);
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      if (text.length < 1_000_000) text += chunk.toString("latin1");
      if (/^self-test ready$/mu.test(text)) settle("ready");
    });
    child.once("exit", () => settle("ended"));
    child.once("error", () => settle("ended"));
  });
  if (outcome === "ended")
    stop(
      /^barrier-unavailable .*$/mu.exec(text)?.[0] ??
        "the program ended before its self-test",
    );
  if (outcome === "late") stop("the self-test did not finish");
  // A connection made just before the report may still be on its way.
  await pause(graceMilliseconds);
  if (canary.touches() > 0) stop("the self-test reached a private address");
  child.stdin!.write("clear\n");
}

/** The program inside the kernel rule that leaves it only the proxy's port. */
export function spawnBehindBarrier(
  program: string,
  proxyPort: number,
  canary: Canary,
  args: readonly string[],
): ChildProcess {
  return spawn(
    "/usr/bin/sandbox-exec",
    [
      "-D",
      `PROXY=localhost:${proxyPort}`,
      "-f",
      fileURLToPath(new URL("capture.sb", import.meta.url)),
      program,
      "barrier",
      String(proxyPort),
      ...args,
      `canary=${canary.port}`,
      `trap=${issuerTrap(canary)}`,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
}
