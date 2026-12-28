/** Video capture tools: real draft values, with styles lifted from r13. */
import type { LiftedCaptureFrameToolsProps } from "./capture-frame-tools.generated.tsx";
import { liftedCode } from "./capture-frame-tools-code.generated.ts";
import type { TranscriptText } from "./video-transcript-values.ts";

export type CaptureMarks = Readonly<{
  inMs?: number | undefined;
  outMs?: number | undefined;
}>;

export type CaptureBound = "in" | "out";

/** Accept decimal seconds or minutes:seconds, to millisecond precision. */
export function parseCaptureTime(value: string): number | undefined {
  const match = /^(?:(\d+):)?(\d+)(?:\.(\d{1,3}))?$/u.exec(value.trim());
  if (!match) return undefined;
  const minutes = Number(match[1] ?? "0");
  const seconds = Number(match[2]);
  if (match[1] !== undefined && seconds >= 60) return undefined;
  const fraction = Number((match[3] ?? "").padEnd(3, "0"));
  const ms = (minutes * 60 + seconds) * 1000 + fraction;
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

/** Keep exact milliseconds in editable text, including at minute boundaries. */
export function formatCaptureTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isSafeInteger(ms) || ms < 0) return "";
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const fraction = String(ms % 1000)
    .padStart(3, "0")
    .replace(/0{1,2}$/u, "");
  return `${minutes}:${String(seconds).padStart(2, "0")}.${fraction}`;
}

export function completeCaptureRange(
  marks: CaptureMarks,
  durationMs: number | undefined,
): { startMs: number; endMs: number } | undefined {
  const { inMs, outMs } = marks;
  if (
    durationMs === undefined ||
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0 ||
    inMs === undefined ||
    outMs === undefined ||
    !Number.isSafeInteger(inMs) ||
    !Number.isSafeInteger(outMs) ||
    inMs < 0 ||
    outMs <= inMs ||
    outMs > durationMs
  )
    return undefined;
  return { startMs: inMs, endMs: outMs };
}

/** Commas/newlines separate names; an escaped comma or backslash is literal.
 * This keeps prefilled extension topic names intact and editable. */
export function captureTopics(value: string): string[] {
  const result: string[] = [];
  let tag = "";
  for (let i = 0; i < value.length; i++) {
    const character = value[i]!;
    const next = value[i + 1];
    if (character === "\\" && (next === "," || next === "\\")) {
      tag += next;
      i++;
    } else if (character === "," || character === "\n") {
      if (tag.trim()) result.push(tag.trim());
      tag = "";
    } else tag += character;
  }
  if (tag.trim()) result.push(tag.trim());
  return result;
}

export function formatCaptureTopics(names: readonly string[]): string {
  return names
    .map((name) => name.replaceAll("\\", "\\\\").replaceAll(",", "\\,"))
    .join(", ");
}

/** The word a bound sits on (the design's `wordHint`, r13 line 353). Caption
 * timing is per line, never per word, so it names no word. */
export function captureWordHint(
  text: TranscriptText | undefined,
  ms: number | undefined,
  bound: CaptureBound,
): string {
  if (ms === undefined || !text?.wordTimed) return "\u00a0";
  const t = ms / 1_000;
  const isIn = bound === "in";
  const VW = text.W;
  const on = VW.findIndex(
    (w) => !w.gap && Math.abs((isIn ? w.s : w.e) - t) < 0.06,
  );
  if (on >= 0)
    return (
      (isIn ? "starts at \u201C" : "ends after \u201C") + VW[on]!.t + "\u201D"
    );
  const ins = VW.findIndex((w) => !w.gap && t > w.s && t < w.e);
  if (ins >= 0) return "inside \u201C" + VW[ins]!.t + "\u201D";
  return VW.some((w) => w.gap && t >= w.s - 0.05 && t <= w.e + 0.05)
    ? "in the no-speech stretch"
    : "between words";
}

/** The selected words as the design's excerpt shows them (`exText`). */
export function captureExcerpt(text: string | undefined): string {
  const words = text?.trim();
  return words ? "\u201C" + words + "\u201D" : "";
}

export type CaptureFrameData = {
  marks: CaptureMarks;
  durationMs: number | undefined;
  compact: boolean;
  largeText?: boolean;
  inText: string;
  outText: string;
  inHint?: string;
  outHint?: string;
  excerpt?: string;
  fieldError?: string;
  /** Only the controller may establish an explicit no-speech decision. */
  needsDescription: boolean;
  description: string;
  canLog: boolean;
  saving: boolean;
  previewing: boolean;
};

export type CaptureFrameActions = {
  clear(): void;
  change(bound: CaptureBound, text: string): void;
  commit(bound: CaptureBound): void;
  nudge(bound: CaptureBound, direction: -1 | 1): void;
  describe(text: string): void;
  preview(): void;
  log(): void;
  copy(): void;
};

const design = liftedCode();

export function captureFrameValues(
  data: CaptureFrameData,
  actions: CaptureFrameActions,
): LiftedCaptureFrameToolsProps {
  const { marks, fieldError, saving } = data;
  const range = completeCaptureRange(marks, data.durationMs);
  const valid =
    range !== undefined &&
    !fieldError &&
    parseCaptureTime(data.inText) === range.startMs &&
    parseCaptureTime(data.outText) === range.endMs;
  const cantLog =
    !valid ||
    !data.canLog ||
    saving ||
    (data.needsDescription && !data.description.trim());
  const field = (
    bound: CaptureBound,
  ): LiftedCaptureFrameToolsProps["fields"][number] => {
    const isIn = bound === "in";
    const label = isIn ? "In" : "Out";
    const v = isIn ? marks.inMs : marks.outMs;
    return {
      key: `f-${bound}`,
      label,
      text: isIn ? data.inText : data.outText,
      minusKey: `${bound}-minus`,
      plusKey: `${bound}-plus`,
      off: v === undefined,
      word: (isIn ? data.inHint : data.outHint) ?? "\u00a0",
      nudgeStyle: design.nudgeStyle(v),
      aria: `${label} time. Up and down arrows nudge`,
      minusAria: `${label} earlier`,
      plusAria: `${label} later`,
      inputStyle: design.inputStyle({
        bad: Boolean(fieldError?.startsWith(label)),
        v,
      }),
      change: (event) => actions.change(bound, event.currentTarget.value),
      commit: () => actions.commit(bound),
      keyd: (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          actions.commit(bound);
        } else if (
          v !== undefined &&
          (event.key === "ArrowUp" || event.key === "ArrowDown")
        ) {
          event.preventDefault();
          actions.nudge(bound, event.key === "ArrowUp" ? 1 : -1);
        }
      },
      minus: () => {
        if (v !== undefined) actions.nudge(bound, -1);
      },
      plus: () => {
        if (v !== undefined) actions.nudge(bound, 1);
      },
    };
  };
  return {
    showForm: marks.inMs !== undefined || marks.outMs !== undefined,
    toolHead: "New clip",
    clearDraft: () => actions.clear(),
    hasExcerpt: valid && Boolean(data.excerpt),
    selText: data.excerpt ?? "",
    selTextStyle: design.selTextStyle(true),
    excerptBox: design.excerptBox({
      video: true,
      big: data.largeText ?? false,
      cmp: data.compact,
    }),
    isArticle: false,
    qp: "",
    qr: "",
    setQp: undefined,
    setQr: undefined,
    isVideo: true,
    fields: [field("in"), field("out")],
    fieldErr: Boolean(fieldError),
    fieldErrText: fieldError ?? "",
    needsDesc: range !== undefined && data.needsDescription,
    desc: data.description,
    setDesc: (event) => actions.describe(event.currentTarget.value),
    previewLabel: data.previewing
      ? data.largeText
        ? "■"
        : "■ Stop"
      : data.largeText
        ? "▶"
        : "▶ Preview",
    previewDraft: () => {
      if (valid) actions.preview();
    },
    notValid: !valid,
    secBtn: valid ? design.BTN2 : design.BTN2_OFF,
    logLabel: saving ? "Saving…" : "Log clip · C",
    log: () => {
      if (!cantLog) actions.log();
    },
    cantLog,
    logKeys: "C",
    logStyle: cantLog ? design.LOG_OFF : design.LOG_ON,
    copyLabel: data.largeText ? "Copy" : "Copy with citation",
    copy: () => {
      if (valid) actions.copy();
    },
  };
}
