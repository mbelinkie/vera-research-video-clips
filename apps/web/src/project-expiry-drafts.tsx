import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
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

  private readonly listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private notify() {
    for (const listener of this.listeners) listener();
  }
  hasUnsaved = () => {
    for (const entry of this.live.values()) if (entry.label) return true;
    for (const entry of this.pending.values()) if (entry.label) return true;
    return false;
  };
  // Capture before navigation unmounts the editors. Unlabelled companions
  // (selection anchors, editor identity and retry keys) travel with the text.
  // Ordinary cleanup after Save, Cancel or reverting a field stays destructive.
  retainForNavigation(...prefixes: string[]) {
    const leaving = [...this.live].filter(
      ([key]) =>
        !prefixes.length || prefixes.some((prefix) => key.startsWith(prefix)),
    );
    if (!leaving.some(([, entry]) => entry.label)) return;
    for (const [key, entry] of leaving) this.pending.set(key, entry);
  }
  // Some owners (e.g. the bulk editor) stay mounted across a tab change.
  // Only detached owners need a pending copy after React commits navigation.
  finishNavigation() {
    for (const [key, entry] of this.live)
      if (this.pending.get(key) === entry) this.pending.delete(key);
  }
  constructor(snapshot?: ProjectDraftSnapshot) {
    this.pending = new Map(snapshot);
  }
  pendingVersion(prefix: string) {
    return Array.from(this.pending.keys()).find((key) =>
      key.startsWith(prefix),
    );
  }
  peek<T>(key: string): { value: T } | undefined {
    const entry = this.pending.get(key);
    return entry ? { value: copy(entry.value) as T } : undefined;
  }
  consume(key: string) {
    if (this.pending.delete(key)) this.notify();
  }
  discardPending() {
    this.pending.clear();
    this.notify();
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
    this.pending.delete(key);
    this.live.set(key, entry);
    this.notify();
    return () => {
      if (this.live.get(key) !== entry) return;
      this.live.delete(key);
      this.notify();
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

const clean = () => false;
const noSubscription = () => () => {};
export function useUnsavedDrafts(registry: ProjectDraftRegistry | undefined) {
  return useSyncExternalStore(
    registry?.subscribe ?? noSubscription,
    registry?.hasUnsaved ?? clean,
    clean,
  );
}

export function useDraftWarning(
  registry: ProjectDraftRegistry | undefined,
  retained: boolean,
) {
  useLayoutEffect(() => registry?.finishNavigation());
  useLayoutEffect(() => {
    function warn(event: BeforeUnloadEvent) {
      if (!retained && !registry?.hasUnsaved()) return;
      event.preventDefault();
      event.returnValue = true;
    }
    function update() {
      if (retained || registry?.hasUnsaved())
        window.addEventListener("beforeunload", warn);
      else window.removeEventListener("beforeunload", warn);
    }
    update();
    const unsubscribe = registry?.subscribe(update);
    return () => {
      unsubscribe?.();
      window.removeEventListener("beforeunload", warn);
    };
  }, [registry, retained]);
}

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
  label?: string | ((value: T) => string | undefined),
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
  // A saved range can stay in the player as context for the next edit.
  const dirtyLabel = typeof label === "function" ? label(value) : label;
  useLayoutEffect(() => {
    if (!registry || !enabled || origin.current?.key !== key) return;
    registry.consume(key);
    // Defaults don't describe an unsaved edit, nor need to be retained.
    if (!always && JSON.stringify(value) === JSON.stringify(baseline)) return;
    return registry.bind(key, value, dirtyLabel);
  }, [registry, key, enabled, dirtyLabel, value, baseline, always]);
  return [value, setValue];
}
