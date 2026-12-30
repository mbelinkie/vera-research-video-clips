// Two people edit one script live through the front door (#287).
//   npm run front-door:live-edit                 ten minutes
//   npm run front-door:live-edit -- --seconds 30
//   npm run front-door:live-edit -- --named-editor --seconds 30
// Needs PostgreSQL 16 server programs, /dev/shm, and VERA_AUTHORING_CHECKOUT set to
// a Script to Timeline checkout. Everything it touches is synthetic and removed afterwards.
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startStack, type Stack } from "./stack.ts";

export type LiveEditResult = {
  seconds: number;
  edits: number;
  editsByPerson: number[];
  missing: string[];
  repeated: string[];
  sameText: boolean;
  savedMatches: boolean;
  closedEarly: (number | undefined)[];
  slowestMs: number;
};

export async function liveEdit(
  stack: Stack,
  seconds: number,
  onMinute: (line: string) => void = () => undefined,
): Promise<LiveEditResult> {
  const signedIn = [await stack.signIn("owner"), await stack.signIn("editor")];
  const editors = await Promise.all(signedIn.map((who) => stack.edit(who)));
  const typed: string[] = [];
  const editsByPerson = [0, 0];
  let slowestMs = 0;
  const started = Date.now();
  const until = started + seconds * 1_000;
  const typing = editors.map(async (editor, person) => {
    for (let n = 0; Date.now() < until; n++) {
      const word = `<${person}.${n}>`;
      editor.type(word);
      typed.push(word);
      editsByPerson[person]!++;
      // Bursts and pauses, as people type: both sometimes write at once.
      await delay(n % 25 === 0 ? 900 : 60 + ((n * 37 + person * 11) % 140));
    }
  });
  const watching = (async () => {
    // Every few seconds: how long until the other person sees this moment?
    for (let n = 1; Date.now() + 5_000 < until; n++) {
      await delay(5_000);
      const before = typed.length;
      while (typed.length === before && Date.now() < until) await delay(1);
      const at = Date.now();
      const latest = typed.at(-1)!;
      while (!editors.every((editor) => editor.text().includes(latest))) {
        if (Date.now() - at > 10_000) break;
        await delay(1);
      }
      slowestMs = Math.max(slowestMs, Date.now() - at);
      if (n % 12 === 0)
        onMinute(
          `${Math.round((Date.now() - started) / 60_000)} min: ${typed.length} edits, slowest arrival ${slowestMs} ms, closed ${JSON.stringify(editors.map((e) => e.closedWith() ?? null))}`,
        );
    }
  })();
  await Promise.all([...typing, watching]);
  const settled = Date.now() + 15_000;
  while (
    Date.now() < settled &&
    (editors.some((editor) => editor.unsynced()) ||
      editors[0]!.text() !== editors[1]!.text())
  )
    await delay(50);
  const closedEarly = editors.map((editor) => editor.closedWith());
  const texts = editors.map((editor) => editor.text());
  // Saved while both are still connected, not only once someone leaves.
  const savedLive = await stack.savedText(signedIn[0]!);
  for (const editor of editors) editor.close();
  await Promise.all(editors.map((editor) => editor.closed));
  // And again after both writers disconnect, through each person's own path.
  const [saved, savedByEditor] = await Promise.all([
    stack.savedText(signedIn[0]!),
    stack.savedText(signedIn[1]!),
  ]);
  const count = (word: string) => savedLive.split(word).length - 1;
  return {
    seconds: Math.round((Date.now() - started) / 1_000),
    edits: typed.length,
    editsByPerson,
    missing: typed.filter((word) => count(word) === 0),
    repeated: typed.filter((word) => count(word) > 1),
    sameText: texts[0] === texts[1],
    savedMatches: [savedLive, saved, savedByEditor].every(
      (text) => text === texts[0],
    ),
    closedEarly,
    slowestMs,
  };
}

export const passed = (result: LiveEditResult) =>
  result.edits > 0 &&
  result.editsByPerson.length === 2 &&
  result.editsByPerson.every((count) => count > 0) &&
  result.missing.length === 0 &&
  result.repeated.length === 0 &&
  result.sameText &&
  result.savedMatches &&
  result.closedEarly.every((code) => code === undefined);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--seconds");
  const seconds = at < 0 ? 600 : Number(process.argv[at + 1]);
  if (!(seconds > 0)) throw new Error("--seconds needs a positive number.");
  const stack = await startStack(undefined, undefined, {
    namedEditor: process.argv.includes("--named-editor"),
  });
  try {
    const result = await liveEdit(stack, seconds, (line) => console.log(line));
    console.log(JSON.stringify(result, null, 2));
    console.log(passed(result) ? "PASS" : "FAIL");
    if (!passed(result)) process.exitCode = 1;
  } finally {
    await stack.stop();
  }
  // The rehearsal's helpers may still hold a timer; everything real has stopped.
  process.exit();
}
