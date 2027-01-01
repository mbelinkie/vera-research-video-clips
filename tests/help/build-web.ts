/** Makes the isolated static hosting bundle from test text only: node … <folder>. */
import { fileURLToPath } from "node:url";
import { buildHelpHosting } from "../../scripts/build-help-hosting.ts";

const site = process.argv[2];
if (!site)
  throw new Error("A dedicated temporary fixture output directory is required");
const count = await buildHelpHosting(
  "https://help.example/",
  site,
  "https://vera.example/",
  fileURLToPath(new URL("../fixtures/help/", import.meta.url)),
);
if (!count) throw new Error("No public fixture Help pages built");
