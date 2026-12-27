// How much one signed-in person can take from everyone else (#890), over both real
// services and one throwaway PostgreSQL. Synthetic only.
//   npm run front-door:busy-person              512 requests at once
//   npm run front-door:busy-person -- --no-limit   the same without the usage limits
// Needs what `front-door:live-edit` needs.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Browser } from "@playwright/test";
import { UsageControl } from "../../apps/cloud-api/src/usage-control.ts";
import { usageLimits } from "../../apps/cloud-api/src/usage-limits.ts";
import { startStack, type Stack } from "./stack.ts";

const middle = (values: number[]) =>
  Math.round(values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? -1);

/** Opens one script page and counts its Authoring requests that are not files.
 * A request the browser itself still holds back counts as well, because through
 * the tunnel (HTTP/2) it would not be held back. */
export async function openPage(
  browser: Browser,
  stack: Stack,
  who: Stack["next"]["who"],
  project = stack.projectId,
) {
  stack.next.who = who;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  try {
    const page = await context.newPage();
    const now = new Set<unknown>();
    const result = { total: 0, most: 0, pictures: 0, refused: 0 };
    const counted = (url: string) =>
      /^\/authoring\/|^\/p\/[^/]+\/authoring$/u.test(new URL(url).pathname);
    page.on("request", (request) => {
      if (!counted(request.url())) return;
      result.total++;
      if (request.url().endsWith("/authoring/research-media"))
        result.pictures++;
      now.add(request);
      result.most = Math.max(result.most, now.size);
    });
    page.on("requestfinished", (request) => now.delete(request));
    page.on("requestfailed", (request) => now.delete(request));
    page.on("response", (response) => {
      if (counted(response.url()) && response.status() === 429)
        result.refused++;
    });
    await page.goto(`${stack.origin}/p/${project}/authoring`);
    await page.locator('#next-frame[data-state="ready"]').waitFor();
    // Until the page has asked for everything it asks for by itself.
    for (let quiet = 0, seen = -1; quiet < 5; quiet++) {
      if (seen !== result.total || now.size) quiet = 0;
      seen = result.total;
      await delay(200);
    }
    return result;
  } finally {
    await context.close();
  }
}

const floodProgram = `
import { Agent, get } from "node:http";
const { url, cookie, csrf, atOnce, seconds } = JSON.parse(process.env.FLOOD);
const agent = new Agent({ keepAlive: true });
const answers = {};
const until = Date.now() + seconds * 1000;
console.log("started");
await Promise.all(Array.from({ length: atOnce }, async () => {
  while (Date.now() < until) {
    const answer = await new Promise((done) => {
      get(url, { agent, headers: { cookie, "x-vera-csrf": csrf, "x-vera-authoring": "1", "sec-fetch-site": "same-origin" } },
        (response) => response.resume().on("end", () => done(response.statusCode)))
        .on("error", () => done("no answer"));
    });
    answers[answer] = (answers[answer] ?? 0) + 1;
    // Asked again soon after a refusal, but not in an empty loop.
    if (answer !== 200) await new Promise((next) => setTimeout(next, 250));
  }
}));
console.log(JSON.stringify(answers));
process.exit();
`;

/** One person sends `atOnce` requests, over and over; another, in a different
 * project, opens a script and types meanwhile. */
export async function busyPerson(stack: Stack, atOnce: number, seconds = 6) {
  const attacker = await stack.signIn("editor");
  const neighbour = await stack.signIn("owner");
  const elsewhere = await stack.addProject(neighbour);
  const typist = await stack.edit(neighbour, elsewhere);
  const watcher = await stack.edit(neighbour, elsewhere);
  // In a process of its own, or its work would slow the services by itself.
  const flood = spawn(
    process.execPath,
    ["--input-type=module", "--eval", floodProgram],
    {
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH,
        FLOOD: JSON.stringify({
          url: `${stack.origin}/authoring/projects/${stack.projectId}/document`,
          cookie: attacker.cookie,
          csrf: attacker.csrf,
          atOnce,
          seconds,
        }),
      },
    },
  );
  let counted = "";
  flood.stdout.on("data", (part: Buffer) => (counted += part.toString()));
  const flooded = once(flood, "close");
  await once(flood.stdout, "data");
  const until = Date.now() + seconds * 1_000;
  await delay(500);
  const opening: number[] = [];
  const typing: number[] = [];
  let failed = 0;
  const reading = (async () => {
    while (Date.now() < until) {
      const at = Date.now();
      const { status } = await stack.call(
        neighbour,
        "GET",
        `/authoring/projects/${elsewhere}/document`,
      );
      if (status !== 200) failed++;
      opening.push(Date.now() - at);
      await delay(100);
    }
  })();
  const writing = (async () => {
    for (let n = 0; Date.now() < until; n++) {
      const word = `<${n}>`;
      const at = Date.now();
      typist.type(word);
      while (!watcher.text().includes(word) && Date.now() - at < 10_000)
        await delay(2);
      typing.push(Date.now() - at);
      await delay(100);
    }
  })();
  // Joining a script is what could not be done at all before the limit.
  const joiningFrom = Date.now();
  const joined = await stack.edit(neighbour, elsewhere).then(
    (tab) => {
      tab.close();
      return Date.now() - joiningFrom;
    },
    () => undefined,
  );
  await Promise.all([flooded, reading, writing]);
  const closedEarly = [typist.closedWith(), watcher.closedWith()];
  typist.close();
  watcher.close();
  return {
    answers: JSON.parse(counted.split("\n")[1]!) as Record<string, number>,
    openingMs: { middle: middle(opening), slowest: Math.max(...opening) },
    typingMs: { middle: middle(typing), slowest: Math.max(...typing) },
    joinedMs: joined,
    failed,
    closedEarly,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const none = { perPerson: 1e9, perProject: 1e9 };
  const stack = await startStack(
    undefined,
    process.argv.includes("--no-limit")
      ? new UsageControl({ ...usageLimits.writes, inFlight: none })
      : undefined,
  );
  try {
    for (const atOnce of [1, 20, 512])
      console.log(atOnce, JSON.stringify(await busyPerson(stack, atOnce)));
  } finally {
    await stack.stop();
  }
  process.exit();
}
