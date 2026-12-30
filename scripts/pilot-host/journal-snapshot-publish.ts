// #1238: one run of the journal copies, in a process of its own (startPublisher).
import { publishQueued } from "./journal-snapshot.ts";

const [independent, folder, deployment] = process.argv.slice(2);
if (!independent || !folder || !deployment) process.exit(2);
await publishQueued(independent, folder, deployment);
