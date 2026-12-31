/**
 * Settings that Authoring stores, for the one Project settings panel in both
 * modes (TL#1170). Behind the shared front door both apps have one address and
 * one session, so Research asks Authoring itself. It keeps no copy.
 */
import { z } from "zod";
import { cloudFetch } from "./browser-api.ts";
import {
  canEditSourceCaptions,
  type SourceCaptionsScope,
} from "./project-source-captions-settings.ts";

const Pace = z.number().int().min(60).max(260);
const Background = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("black") }).strict(),
  z.object({ mode: z.literal("blurred_copy") }).strict(),
  z
    .object({
      mode: z.literal("solid"),
      color: z.string().regex(/^#[0-9a-f]{6}$/u),
    })
    .strict(),
]);
/** Only the keys these cards use. Authoring's own schema has the rest. */
const values = {
  narrationPace: z
    .looseObject({
      source: z.enum(["manual", "measured"]),
      manualWordsPerMinute: Pace,
      measured: z.looseObject({ wordsPerMinute: Pace }).optional(),
    })
    .refine((pace) => pace.source === "manual" || pace.measured),
  visualOnlyStillDurationMs: z.number().int().positive(),
  imageMotionDefault: z.looseObject({
    mode: z.enum(["automatic", "native_dynamic_zoom", "none"]),
  }),
  imageBackground: Background,
  hideEncodedBars: z.boolean(),
};
type Values = { [K in keyof typeof values]: z.infer<(typeof values)[K]> };
export type AuthoringSetting = keyof Values;
export type AuthoringValue<K extends AuthoringSetting> = Values[K];

/** What Authoring uses while a project has saved nothing. */
export const authoringDefaults: Values = {
  narrationPace: { source: "manual", manualWordsPerMinute: 150 },
  visualOnlyStillDurationMs: 3000,
  imageMotionDefault: { mode: "automatic" },
  imageBackground: { mode: "black" },
  hideEncodedBars: false,
};

const Revision = z.number().int().nonnegative();
const View = z.looseObject({
  projectId: z.string(),
  settingsRevision: Revision,
  settings: z
    .looseObject({
      narrationPace: values.narrationPace.optional(),
      visualOnlyStillDurationMs: values.visualOnlyStillDurationMs.optional(),
      imageMotionDefault: values.imageMotionDefault.optional(),
      imageBackground: values.imageBackground.optional(),
      hideEncodedBars: values.hideEncodedBars.optional(),
    })
    .nullable(),
});
export type AuthoringSettings = Readonly<{
  revision: number;
  saved: Partial<Values>;
}>;
export type AuthoringCommand = Readonly<{
  setting: AuthoringSetting;
  /** Null goes back to the default. */
  value: Values[AuthoringSetting] | null;
  baseSettingsRevision: number;
  clientMutationId: string;
}>;

export class AuthoringSettingsError extends Error {
  constructor(readonly status: number) {
    super("Authoring refused the request.");
  }
}

/** Equal whatever order the keys come in. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || !a || !b)
    return (a ?? null) === (b ?? null);
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) =>
      sameValue(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      ),
    )
  );
}

async function request(scope: SourceCaptionsScope, init: RequestInit) {
  const active = () => !scope.signal.aborted && scope.isCurrent();
  if (!active()) throw new Error("Settings closed.");
  const response = await cloudFetch(
    `/authoring/projects/${encodeURIComponent(scope.projectId)}/settings`,
    {
      ...init,
      signal: scope.signal,
      cache: "no-store",
      redirect: "error",
      headers: {
        accept: "application/json",
        "x-vera-authoring": "1",
        // Authoring asks for it on a read as well.
        "x-vera-csrf": scope.auth.csrfToken ?? "",
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
    },
    {
      ...scope.auth,
      // Authoring being down says nothing about Research.
      onUnavailable: (reason) => {
        if (active() && reason === "expired")
          scope.auth.onUnavailable?.(reason);
      },
    },
  );
  const payload: unknown = await response.json().catch(() => undefined);
  if (!active()) throw new Error("Settings closed.");
  if (!response.ok) throw new AuthoringSettingsError(response.status);
  return payload;
}

export async function readAuthoringSettings(
  scope: SourceCaptionsScope,
): Promise<AuthoringSettings> {
  const view = View.parse(await request(scope, { method: "GET" }));
  if (view.projectId !== scope.projectId)
    throw new Error("The answer was about another project.");
  const saved: Record<string, unknown> = {};
  for (const key of Object.keys(values) as AuthoringSetting[])
    if (view.settings?.[key] !== undefined) saved[key] = view.settings[key];
  return {
    revision: view.settingsRevision,
    saved: saved as Partial<Values>,
  };
}

/** What happened, always from Authoring's own answer to a later read.
 * "unknown" keeps the same command, which is safe to send again. */
export async function saveAuthoringSetting(
  scope: SourceCaptionsScope,
  command: AuthoringCommand,
): Promise<
  | { kind: "saved" | "conflict"; current: AuthoringSettings }
  | { kind: "unknown"; current?: AuthoringSettings | undefined }
> {
  if (!canEditSourceCaptions(scope.currentRole()))
    throw new Error("Only Producers can change project settings.");
  let answer: "accepted" | "conflict" | "lost" = "accepted";
  try {
    await request(scope, { method: "PATCH", body: JSON.stringify(command) });
  } catch (error) {
    if (scope.signal.aborted || !scope.isCurrent()) throw error;
    if (error instanceof AuthoringSettingsError && error.status < 500) {
      if (error.status !== 409) throw error;
      answer = "conflict";
    } else answer = "lost";
  }
  let current: AuthoringSettings;
  try {
    current = await readAuthoringSettings(scope);
  } catch (error) {
    if (scope.signal.aborted || !scope.isCurrent()) throw error;
    return { kind: "unknown" };
  }
  const now = current.saved[command.setting] ?? null;
  const newer = current.revision > command.baseSettingsRevision;
  if (newer && sameValue(now, command.value)) return { kind: "saved", current };
  return answer === "lost"
    ? { kind: "unknown", current }
    : { kind: "conflict", current };
}
