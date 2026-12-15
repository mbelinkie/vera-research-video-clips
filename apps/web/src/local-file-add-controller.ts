import {
  LibrarySourceSchema,
  LocalFileSelectionReceiptSchema,
  type LocalFileSelectionReceipt,
} from "@research-video/contracts";
import type { DesktopBridge } from "./api-client.ts";
import { verifySource } from "./research-library-data.ts";

type Picker = Pick<
  DesktopBridge,
  "pickLocalFile" | "commitLocalFile" | "discardLocalFile"
>;

export function stagedFilePicker(
  bridge: DesktopBridge | undefined,
): Picker | undefined {
  return bridge &&
    typeof bridge.pickLocalFile === "function" &&
    typeof bridge.commitLocalFile === "function" &&
    typeof bridge.discardLocalFile === "function"
    ? bridge
    : undefined;
}

type State = {
  selection?: LocalFileSelectionReceipt | undefined;
  pending?: "pick" | "commit";
  error: string;
};

/** One dialog/context. Synchronous operation guards also cover clicks before React rerenders. */
export class LocalFileAddController {
  private state: State = { error: "" };
  private generation = 0;
  private listeners = new Set<() => void>();

  constructor(
    private readonly projectId: string,
    private readonly picker: Picker | undefined,
  ) {}

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private update(state: State) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  private async discard(selection: LocalFileSelectionReceipt) {
    try {
      await this.picker?.discardLocalFile({
        projectId: this.projectId,
        token: selection.token,
      });
    } catch {
      // Best effort; main scopes and expires receipts independently.
    }
  }

  reset() {
    this.generation++;
    const selection = this.state.selection;
    this.update({ error: "" });
    if (selection) void this.discard(selection);
  }

  async pick() {
    if (!this.picker || this.state.pending) return;
    const generation = this.generation;
    this.update({ ...this.state, pending: "pick", error: "" });
    try {
      const raw = await this.picker.pickLocalFile({
        projectId: this.projectId,
      });
      const selection =
        raw === null ? null : LocalFileSelectionReceiptSchema.parse(raw);
      if (generation !== this.generation) {
        if (selection) await this.discard(selection);
        return;
      }
      // Main retires the previous receipt only after a successful replacement.
      this.update({ selection: selection ?? this.state.selection, error: "" });
    } catch (cause) {
      if (generation === this.generation)
        this.update({
          selection: this.state.selection,
          error:
            cause instanceof Error
              ? cause.message
              : "Unable to choose a file. Choose it again.",
        });
    }
  }

  async commit(onSaved: (id: string) => void) {
    const selection = this.state.selection;
    if (!this.picker || !selection || this.state.pending) return;
    const generation = this.generation;
    this.update({ selection, pending: "commit", error: "" });
    let received = false;
    try {
      const raw = await this.picker.commitLocalFile({
        projectId: this.projectId,
        token: selection.token,
      });
      received = true;
      if (generation !== this.generation) return;
      const source = verifySource(
        LibrarySourceSchema.parse(raw),
        this.projectId,
      );
      if (!("localFile" in source.details) || !source.details.localFile)
        throw new Error("Expected a registered local file.");
      this.update({ error: "" });
      onSaved(source.id);
    } catch (cause) {
      if (generation === this.generation)
        this.update({
          // A resolved commit has consumed its receipt, even if its response is invalid.
          selection: received ? undefined : selection,
          error:
            cause instanceof Error
              ? cause.message
              : "Unable to add this file. Choose it again or retry.",
        });
    }
  }
}
