/** Makes the web pages from the test text, for web.spec.ts: node … <folder>. */
import { loadHelp } from "../../apps/web/help-source.ts";
import { buildHelpPages } from "../../scripts/build-help-pages.ts";

await buildHelpPages(
  loadHelp("on", "tests/fixtures/help"),
  process.argv[2]!,
  "https://vera.example/",
);
