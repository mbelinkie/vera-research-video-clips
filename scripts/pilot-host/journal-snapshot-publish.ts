// #1238: one run of the journal copies, in a process of its own (startPublisher).
import { join } from "node:path";
import { publishQueued } from "./journal-snapshot.ts";
import { checkEnvironment } from "./testing/mac-check-safety.ts";
import { readSnapshotRehearsal } from "./testing/mac-check-snapshot-root.ts";

const [independent, folder, deployment, mode, ...extra] = process.argv.slice(2);
if (
  !independent ||
  !folder ||
  !deployment ||
  extra.length ||
  (mode && mode !== "--rehearsal")
)
  process.exit(2);
const check = checkEnvironment();
if (check || mode === "--rehearsal") {
  const rehearsal = check && (await readSnapshotRehearsal(check));
  if (
    mode !== "--rehearsal" ||
    !check ||
    rehearsal?.folder !== folder ||
    independent !== join(check.root, "journal-second")
  )
    throw new Error("Mac check refused: foreign journal publication");
}
await publishQueued(independent, folder, deployment);
