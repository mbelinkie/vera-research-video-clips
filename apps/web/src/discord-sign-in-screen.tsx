import type { LiftedVeraSigninProps } from "./lifted/vera-signin.generated.tsx";

export function DiscordSignInScreen({
  values,
  onDiscord,
  notice,
  registrationEnabled,
}: {
  values: LiftedVeraSigninProps;
  onDiscord: () => void;
  notice?: string | undefined;
  registrationEnabled?: boolean;
}) {
  return (
    <main data-signin="1" className="discord-signin">
      <div className="discord-signin-card">
        <div data-vera-name="1" className="discord-signin-brand">
          <svg aria-hidden="true" width="84" height="84" viewBox="0 0 48 48">
            <path fill="#c49b50" d="M4 8H15L27 40H16Z" />
            <path fill="#76a5dc" d="M33 8H44L32 40H29.5L25.25 28.67Z" />
          </svg>
          <div>
            <div className="discord-signin-name">VERA</div>
            <div className="discord-signin-subtitle">
              Video Essay <strong>Research</strong> and{" "}
              <strong>Authoring</strong>
            </div>
          </div>
        </div>
        <h1 data-si-title="1">{values.siTitle}</h1>
        <p>{values.siBody}</p>
        {notice && (
          <p role="status" className="discord-account-notice">
            {notice}
          </p>
        )}
        <div className="discord-signin-actions">
          <button type="button" data-discord-signin="1" onClick={onDiscord}>
            {/* Official white Clyde symbol, unchanged, from discord.com/branding. */}
            <img
              src="/discord-symbol-white.svg"
              alt=""
              width="20"
              height="15"
            />
            Continue with Discord
          </button>
          <button type="button" data-signin-go="1" onClick={values.siGo}>
            Use email and password
          </button>
        </div>
        {values.siFootOn ? (
          <span className="discord-signin-foot">
            {registrationEnabled ? (
              <span className="registration-ask">
                New to VERA? <a href="/?account-request">Ask for an account</a>
              </span>
            ) : (
              "Accounts are by invitation."
            )}
          </span>
        ) : null}
      </div>
    </main>
  );
}
