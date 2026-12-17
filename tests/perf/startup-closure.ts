import { z } from "zod";

const chunkSchema = z.object({
  file: z.string().min(1),
  isEntry: z.boolean().optional(),
  isDynamicEntry: z.boolean().optional(),
  imports: z.array(z.string().min(1)).optional(),
  dynamicImports: z.array(z.string().min(1)).optional(),
});
const manifestSchema = z.record(z.string().min(1), chunkSchema);

const DISPATCHER_KEY = "index.html";
export const BOOT_KEYS = [
  "src/hosted-main.tsx",
  "src/desktop-main.tsx",
] as const;

function safeOutputPath(file: string): boolean {
  return (
    !file.includes("\\") &&
    !file.includes(":") &&
    !file.includes("\0") &&
    file
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/**
 * Conservative startup union across both runtime modes and all JS entries.
 * The inventory must contain actual regular .js outputs, not manifest guesses.
 */
export function startupJsFiles(
  raw: unknown,
  emittedJs: ReadonlySet<string>,
): Set<string> {
  const manifest = new Map(Object.entries(manifestSchema.parse(raw)));
  const dispatcher = manifest.get(DISPATCHER_KEY);
  if (!dispatcher?.isEntry || !dispatcher.file.endsWith(".js")) {
    throw new Error("Missing JavaScript dispatcher entry: " + DISPATCHER_KEY);
  }

  const files = new Set<string>();
  const seen = new Set<string>();
  const dispatcherDynamic = new Set<string>();

  function walk(roots: readonly string[], collectBootEdges = false) {
    const todo = [...roots];
    while (todo.length) {
      const key = todo.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      const chunk = manifest.get(key);
      if (!chunk) throw new Error("Missing build manifest chunk: " + key);
      if (
        !safeOutputPath(chunk.file) ||
        !chunk.file.endsWith(".js") ||
        !emittedJs.has(chunk.file)
      ) {
        throw new Error("Invalid or missing startup JS output: " + chunk.file);
      }
      // Manifest identity and physical file identity are distinct: an alias
      // may contribute additional static dependencies, but never extra bytes.
      files.add(chunk.file);
      for (const dependency of chunk.imports ?? []) todo.push(dependency);
      if (collectBootEdges) {
        for (const dependency of chunk.dynamicImports ?? [])
          dispatcherDynamic.add(dependency);
      }
    }
  }

  walk([DISPATCHER_KEY], true);
  // main.tsx immediately imports one of these runtime alternatives. Only the
  // dispatcher's static closure can establish their boot relationship.
  for (const key of BOOT_KEYS) {
    if (!manifest.has(key) || (!seen.has(key) && !dispatcherDynamic.has(key))) {
      throw new Error("Missing or disconnected runtime boot entry: " + key);
    }
  }
  walk(BOOT_KEYS);
  walk(
    [...manifest]
      .filter(([, chunk]) => chunk.isEntry && chunk.file.endsWith(".js"))
      .map(([key]) => key),
  );
  return files;
}
