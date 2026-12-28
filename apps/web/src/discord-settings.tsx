import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { OwnSignInMethods } from "@research-video/contracts";
import { useHelpScreen } from "./help/help-state.ts";
import "./discord-settings.css";

export type DiscordSettingsSource = {
  scopeKey: string;
  methods: OwnSignInMethods;
  connect(signal: AbortSignal, isCurrent: () => boolean): Promise<void>;
};

export function DiscordSettings({
  source,
  name,
  hideHelp,
  personalSettings,
  onClose,
}: {
  source: DiscordSettingsSource;
  name: string;
  hideHelp?: boolean;
  personalSettings?: ReactNode;
  onClose(): void;
}) {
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
  const connect = async () => {
    if (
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
      latest.current.scopeKey === source.scopeKey &&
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
      <div className="discord-settings-card">
        <div>
          <h1 id="discord-settings-title">Your settings</h1>
          <p>Yours on every project.</p>
        </div>
        <section aria-labelledby="discord-methods">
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
        {personalSettings}
      </div>
    </dialog>
  );
}
