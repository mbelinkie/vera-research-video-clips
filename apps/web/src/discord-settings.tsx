import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { OwnSignInMethods } from "@research-video/contracts";
import { useHelpScreen } from "./help/help-state.ts";
import {
  AccountReadingPanel,
  type AccountReadingSource,
} from "./account-reading-panel.tsx";
import "./discord-settings.css";

export type DiscordSettingsSource = {
  scopeKey: string;
  methods: OwnSignInMethods;
  connect(signal: AbortSignal, isCurrent: () => boolean): Promise<void>;
};

export function DiscordSettings({
  source,
  reading,
  name,
  hideHelp,
  personalSettings,
  onClose,
}: {
  source?: DiscordSettingsSource | undefined;
  reading?: AccountReadingSource | undefined;
  name: string;
  hideHelp?: boolean;
  /** The YouTube comments switch. It reads the saved choice when shown. */
  personalSettings?: ReactNode;
  onClose(): void;
}) {
  const [chosen, setSection] = useState<
    "you" | "reading" | "youtube" | undefined
  >(source ? "you" : reading ? "reading" : undefined);
  const [closed, setClosed] = useState(false);
  const [readingOpened, setReadingOpened] = useState(!source);
  const sections = [
    ...(source ? [{ id: "you" as const, label: "You" }] : []),
    ...(reading ? [{ id: "reading" as const, label: "Reading" }] : []),
    ...(personalSettings
      ? [{ id: "youtube" as const, label: "YouTube comments" }]
      : []),
  ];
  // A section that goes away, such as sign-in, falls back to the first left.
  const section = sections.some(({ id }) => id === chosen)
    ? chosen
    : sections[0]?.id;
  const showReading = section === "reading";
  const dialog = useRef<HTMLDialogElement>(null);
  useHelpScreen(hideHelp ? undefined : "your-settings", 3, {
    ref: dialog,
    after: ".discord-settings-header span",
    containPanel: true,
  });
  const request = useRef<AbortController | undefined>(undefined);
  const latest = useRef(source);
  latest.current = source;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  useLayoutEffect(() => () => request.current?.abort(), []);
  // Reading can remain mounted when the sign-in surface becomes unavailable.
  // Retire the link permanently; re-enabling Discord must never revive it.
  useLayoutEffect(() => {
    request.current?.abort();
    request.current = undefined;
    setBusy(false);
    setError(undefined);
  }, [
    source?.scopeKey,
    source?.methods.discordUsername,
    source?.methods.emailPassword,
  ]);
  const connect = async () => {
    if (
      !source ||
      request.current ||
      source.methods.discordUsername !== null ||
      !source.methods.emailPassword
    )
      return;
    const controller = new AbortController();
    request.current = controller;
    const active = () =>
      !controller.signal.aborted &&
      request.current === controller &&
      latest.current?.scopeKey === source.scopeKey &&
      latest.current.methods.discordUsername === null &&
      latest.current.methods.emailPassword;
    setBusy(true);
    setError(undefined);
    try {
      await source.connect(controller.signal, active);
    } catch (failure) {
      if (active()) {
        setError(
          failure instanceof Error && failure.name !== "AbortError"
            ? failure.message
            : "Discord connection is unavailable.",
        );
        request.current = undefined;
        setBusy(false);
      }
    }
  };
  const close = () => {
    request.current?.abort();
    setClosed(true);
    onClose();
  };
  return (
    <dialog
      ref={dialog}
      className="discord-settings"
      aria-labelledby="discord-settings-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header className="discord-settings-header">
        <svg aria-hidden="true" width="24" height="24" viewBox="0 0 48 48">
          <path fill="#c49b50" d="M4 8H15L27 40H16Z" />
          <path fill="#76a5dc" d="M33 8H44L32 40H29.5L25.25 28.67Z" />
        </svg>
        <strong>VERA</strong>
        <span>{name}</span>
        <button type="button" onClick={close} aria-label="Close Your settings">
          Close
        </button>
      </header>
      <div
        className={
          reading || sections.length > 1
            ? "discord-settings-card reading-settings-card"
            : "discord-settings-card"
        }
      >
        <div>
          <h1 id="discord-settings-title">Your settings</h1>
          <p>Yours on every project.</p>
        </div>
        {(reading || sections.length > 1) && (
          <nav className="account-settings-nav" aria-label="Your settings">
            {sections.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-current={section === id ? "page" : undefined}
                onClick={() => {
                  if (id === "reading") setReadingOpened(true);
                  setSection(id);
                }}
              >
                {label}
              </button>
            ))}
          </nav>
        )}
        {reading && (showReading || readingOpened) && !closed && (
          <div hidden={!showReading}>
            <AccountReadingPanel key={reading.scopeKey} source={reading} />
          </div>
        )}
        {source && (
          <section aria-labelledby="discord-methods" hidden={section !== "you"}>
            <h2 id="discord-methods">How you sign in</h2>
            {source.methods.emailPassword && (
              <div className="discord-settings-row">
                <div>
                  <strong>Email and password</strong>
                  {source.methods.verifiedEmail && (
                    <span>{source.methods.verifiedEmail}</span>
                  )}
                </div>
                <span className="discord-settings-on">On</span>
              </div>
            )}
            <div className="discord-settings-row">
              <div>
                <strong>Discord</strong>
                <span>
                  {source.methods.discordUsername ??
                    "Sign in with Discord too. Your projects and history stay the same."}
                </span>
              </div>
              {source.methods.discordUsername !== null ? (
                <span className="discord-settings-on">On</span>
              ) : (
                <button
                  type="button"
                  onClick={() => void connect()}
                  disabled={busy}
                >
                  {busy ? "Connecting…" : "Connect Discord"}
                </button>
              )}
            </div>
            {error && <p role="alert">{error}</p>}
          </section>
        )}
        {section === "youtube" && !closed && personalSettings}
      </div>
    </dialog>
  );
}

/** The transient registered shell has no frame account menu. Own the open
 * state here so leaving that shell or changing account cannot reopen it. */
export function FallbackAccountSettings({
  reading,
  source,
  name,
}: {
  reading: AccountReadingSource;
  source?: DiscordSettingsSource | undefined;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={trigger} type="button" onClick={() => setOpen(true)}>
        Your settings
      </button>
      {open && (
        <DiscordSettings
          reading={reading}
          source={source}
          name={name}
          onClose={() => {
            setOpen(false);
            requestAnimationFrame(() => trigger.current?.focus());
          }}
        />
      )}
    </>
  );
}
