/** The fields Add a source asks for when a source needs more than its link
 * (#815). r14 draws none of these states, so they reuse the parts it draws for
 * Typed: the two-column group, its labels and fields, the segmented choice and
 * the line that says what is still needed. */
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import { AudioRoleSchema } from "@research-video/contracts";
import { audioRoles } from "./audio-player.tsx";
import { acceptAudio } from "./audio-workspace.tsx";
import type { AddDetails } from "./add-source-intake.ts";
import {
  addChoiceStyle,
  addRequiredStyle,
} from "./lifted/add-source-values.ts";
import "./add-source-panels.css";

const LABEL: CSSProperties = {
  display: "grid",
  gap: 5,
  minWidth: 0,
  font: "600 12px/1.2 Inter,sans-serif",
  color: "#c3c8d0",
};
const BOX: CSSProperties = {
  minWidth: 0,
  border: "1px solid #2f3540",
  borderRadius: 6,
  background: "#0c0e12",
  color: "#e7e4dd",
  outline: "none",
};
const INPUT: CSSProperties = {
  ...BOX,
  height: 32,
  padding: "0 10px",
  font: "400 13px/1 Inter,sans-serif",
};
const NOTE: CSSProperties = {
  margin: 0,
  font: "400 11.5px/1.4 Inter,sans-serif",
  color: "#9aa1ab",
  textWrap: "pretty",
};
const WIDE: CSSProperties = { gridColumn: "1 / -1" };

function Group({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset
      style={{
        margin: 0,
        padding: 0,
        border: 0,
        minWidth: 0,
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: 8,
      }}
    >
      <legend
        style={{
          padding: "0 0 6px",
          font: "700 10px/1.3 Inter,sans-serif",
          letterSpacing: ".08em",
          textTransform: "uppercase",
          color: "#c3c8d0",
        }}
      >
        {legend}
      </legend>
      {children}
    </fieldset>
  );
}

function Field({
  label,
  name,
  value,
  busy,
  wide,
  type = "text",
  required,
  placeholder,
  maxLength,
  onChange,
  onEnter,
}: {
  label: string;
  name: string;
  value: string;
  busy: boolean;
  wide?: boolean;
  type?: "text" | "url";
  required?: boolean;
  placeholder?: string;
  maxLength?: number;
  onChange(value: string): void;
  onEnter(): void;
}) {
  return (
    <label style={wide ? { ...LABEL, ...WIDE } : LABEL}>
      {required ? `${label} · required` : label}
      <input
        type={type}
        data-f={name}
        className="add-source-field"
        value={value}
        // Not disabled: a disabled field would drop the keyboard's place.
        readOnly={busy}
        aria-required={required || undefined}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          onEnter();
        }}
        style={INPUT}
      />
    </label>
  );
}

function FileField({
  label,
  name,
  accept,
  busy,
  onFile,
}: {
  label: string;
  name: string;
  accept: string;
  busy: boolean;
  onFile(file: File | undefined): void;
}) {
  return (
    <label style={LABEL}>
      {label}
      <input
        type="file"
        data-f={name}
        className="add-source-field"
        accept={accept}
        disabled={busy}
        onChange={(event) => onFile(event.target.files?.[0])}
        style={{ ...BOX, padding: 5, font: "400 13px/1.4 Inter,sans-serif" }}
      />
    </label>
  );
}

/** r14's line under Typed: gold while something is missing, then green. */
function Needs({
  children,
  missing,
}: {
  children: ReactNode;
  missing: boolean;
}) {
  return (
    <span data-f="add-req" style={addRequiredStyle(missing)}>
      {children}
    </span>
  );
}

type DetailProps = {
  /** A file also has an original address to record. */
  file: boolean;
  details: AddDetails;
  busy: boolean;
  onChange(field: keyof AddDetails, value: string): void;
  onEnter(): void;
};

export function AddImageFields({
  file,
  details,
  busy,
  onChange,
  onEnter,
}: DetailProps) {
  const field = (
    name: Exclude<keyof AddDetails, "role">,
    label: string,
    options: Partial<Parameters<typeof Field>[0]> = {},
  ) => (
    <Field
      label={label}
      name={`addi-${name}`}
      value={details[name]}
      busy={busy}
      onChange={(value) => onChange(name, value)}
      onEnter={onEnter}
      {...options}
    />
  );
  const missing = !details.title.trim();
  return (
    <>
      <Group legend="Image">
        {field("title", "Title", { wide: true, required: true })}
        {field("credit", "Credit")}
        {field("licence", "Licence")}
        {field("topics", "Topics", { placeholder: "topic, person, theme" })}
        {field("altText", "Alt text")}
        {field("pageUrl", "Page URL", { wide: !file, type: "url" })}
        {file && field("originalUrl", "Original image URL", { type: "url" })}
        <label style={{ ...LABEL, ...WIDE }}>
          Usage note
          <textarea
            data-f="addi-usageNote"
            className="add-source-field"
            // One line for a file, so the buttons stay in view at 768px.
            rows={file ? 1 : 2}
            value={details.usageNote}
            readOnly={busy}
            placeholder="Context, intended use or rights reminder"
            onChange={(event) => onChange("usageNote", event.target.value)}
            style={{
              ...BOX,
              resize: "vertical",
              padding: "8px 10px",
              font: "400 13px/1.45 Inter,sans-serif",
            }}
          />
        </label>
        <p style={{ ...NOTE, ...WIDE }}>
          Saved copy; permission to use this image is not verified.
        </p>
      </Group>
      <Needs missing={missing}>
        {missing
          ? "Add the title to save. The rest can stay blank."
          : "Ready to save."}
      </Needs>
    </>
  );
}

export function AddAudioFields({
  file,
  details,
  busy,
  onChange,
  onEnter,
}: DetailProps) {
  const missing = !details.title.trim();
  return (
    <>
      <Group legend="Audio">
        <Field
          label="Source name"
          name="adda-title"
          value={details.title}
          busy={busy}
          wide
          required
          maxLength={500}
          onChange={(value) => onChange("title", value)}
          onEnter={onEnter}
        />
        <label style={{ ...LABEL, ...WIDE }}>
          Source role
          <select
            data-f="adda-role"
            value={details.role}
            disabled={busy}
            onChange={(event) =>
              onChange(
                "role",
                event.target.value
                  ? AudioRoleSchema.parse(event.target.value)
                  : "",
              )
            }
            style={{
              ...BOX,
              outline: undefined,
              height: 32,
              padding: "0 6px",
              font: "500 12.5px/1 Inter,sans-serif",
            }}
          >
            <option value="">No role</option>
            {Object.entries(audioRoles).map(([role, title]) => (
              <option key={role} value={role}>
                {title}
              </option>
            ))}
          </select>
        </label>
        {file && (
          <p style={{ ...NOTE, ...WIDE }}>
            Research shares a short preview and waveform. The original stays on
            this device.
          </p>
        )}
      </Group>
      <Needs missing={missing}>
        {missing
          ? "Add the source name to save. The role can stay blank."
          : "Ready to save."}
      </Needs>
    </>
  );
}

export function AddCopyFile({
  busy,
  onFile,
}: {
  busy: boolean;
  onFile(file: File | undefined): void;
}) {
  return (
    <FileField
      label="Image or audio file"
      name="add-copy-file"
      accept={`image/jpeg,image/png,image/webp,${acceptAudio}`}
      busy={busy}
      onFile={onFile}
    />
  );
}

export type PdfMode = "file" | "url";

export function AddPdfPanel({
  mode,
  url,
  ready,
  busy,
  onMode,
  onUrl,
  onFile,
  onEnter,
}: {
  mode: PdfMode;
  url: string;
  ready: boolean;
  busy: boolean;
  onMode(mode: PdfMode): void;
  onUrl(url: string): void;
  onFile(file: File | undefined): void;
  onEnter(): void;
}) {
  return (
    <div data-f="add-pdf" style={{ display: "grid", gap: 12 }}>
      <div
        role="radiogroup"
        aria-label="Where is the PDF?"
        style={{
          display: "flex",
          justifySelf: "start",
          border: "1px solid #2f3540",
          borderRadius: 6,
          overflow: "hidden",
        }}
      >
        {(["file", "url"] as const).map((choice, index) => (
          <button
            key={choice}
            type="button"
            role="radio"
            data-f={`addpdf-${choice}`}
            className="add-source-choice"
            aria-checked={mode === choice}
            disabled={busy}
            onClick={() => onMode(choice)}
            style={addChoiceStyle(mode === choice, index)}
          >
            {choice === "file" ? "File" : "Public URL"}
          </button>
        ))}
      </div>
      {mode === "file" ? (
        <FileField
          label="PDF file"
          name="addpdf-pick"
          accept="application/pdf,.pdf"
          busy={busy}
          onFile={onFile}
        />
      ) : (
        <Field
          label="PDF URL"
          name="addpdf-link"
          type="url"
          value={url}
          busy={busy}
          onChange={onUrl}
          onEnter={onEnter}
        />
      )}
      <Needs missing={!ready}>
        {ready
          ? "Ready to save."
          : mode === "file"
            ? "Choose a PDF up to 20 MB and 1,000 pages to save."
            : "Add the link to save."}
      </Needs>
    </div>
  );
}
