import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

// Only explicitly bound, plain data may cross a session-generation boundary.
// In particular no File, URL object, DOM node, request, function or server row.
type DraftValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | DraftValue[]
  | { [key: string]: DraftValue };
type Entry = { value: DraftValue; label?: string };
export type ProjectDraftSnapshot = ReadonlyMap<string, Entry>;
export const SOURCE_ADD_OPEN_DRAFT = "catalog:sources:add-open";
export const SOURCE_BULK_DRAFT = "add:bulk";
export const DESCRIPTION_SAVE_DRAFT = "settings:description-save";

function copy(value: unknown): DraftValue {
  if (
    value === undefined ||
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value as DraftValue;
  if (Array.isArray(value)) return value.map(copy);
  if (
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, field]) => [
        key,
        copy(field),
      ]),
    );
  throw new Error("An expiry draft must contain only plain editor data.");
}

export class ProjectDraftRegistry {
  private readonly pending: Map<string, Entry>;
  private readonly live = new Map<string, Entry>();

  constructor(snapshot?: ProjectDraftSnapshot) {
    this.pending = new Map(snapshot);
  }
  peek<T>(key: string): { value: T } | undefined {
    const entry = this.pending.get(key);
    return entry ? { value: copy(entry.value) as T } : undefined;
  }
  consume(key: string) {
    this.pending.delete(key);
  }
  discardPending() {
    this.pending.clear();
  }
  bind(key: string, value: unknown, label?: string) {
    let entry: Entry;
    try {
      entry = { value: copy(value), ...(label ? { label } : {}) };
      // Limit each adapter independently. No unbounded presentation or
      // browser persistence; a malformed value cannot become a capability.
      if ((JSON.stringify(entry.value)?.length ?? 0) > 256_000) return () => {};
    } catch {
      return () => {};
    }
    if (
      new Set([...this.pending.keys(), ...this.live.keys()]).size >= 128 &&
      !this.live.has(key) &&
      !this.pending.has(key)
    )
      return () => {};
    this.live.set(key, entry);
    return () => {
      if (this.live.get(key) === entry) this.live.delete(key);
    };
  }
  snapshot(): ProjectDraftSnapshot {
    return new Map(
      Array.from(new Map([...this.pending, ...this.live]), ([key, entry]) => [
        key,
        { ...entry, value: copy(entry.value) },
      ]),
    );
  }
}

export const ProjectDraftContext = createContext<
  ProjectDraftRegistry | undefined
>(undefined);

export function projectDraftLabels(snapshot: ProjectDraftSnapshot | undefined) {
  return [
    ...new Set(
      Array.from(snapshot?.values() ?? []).flatMap(({ label }) =>
        label ? [label] : [],
      ),
    ),
  ];
}

/** Explicit state adapter. Callers supply a domain key, never a DOM selector.
 * A fresh owner mounts only after current project/resource admission. A
 * changing identity in the same owner cannot capture an old field under a
 * new key; its existing conflict/navigation policy continues to own state.
 */
export function useExpiryField<T>(
  key: string,
  initial: T | (() => T),
  enabled = true,
  label?: string,
  always = false,
): [T, Dispatch<SetStateAction<T>>] {
  const registry = useContext(ProjectDraftContext);
  const origin = useRef<{ key: string; baseline: T } | undefined>(undefined);
  if (!origin.current)
    origin.current = {
      key,
      baseline:
        typeof initial === "function" ? (initial as () => T)() : initial,
    };
  const { baseline } = origin.current;
  const [value, setValue] = useState<T>(() => {
    const restored = enabled ? registry?.peek<T>(key) : undefined;
    return restored ? restored.value : baseline;
  });
  useLayoutEffect(() => {
    if (!registry || !enabled || origin.current?.key !== key) return;
    registry.consume(key);
    // Defaults don't describe an unsaved edit, nor need to be retained.
    if (!always && JSON.stringify(value) === JSON.stringify(baseline)) return;
    return registry.bind(key, value, label);
  }, [registry, key, enabled, label, value, baseline, always]);
  return [value, setValue];
}
