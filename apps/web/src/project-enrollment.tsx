import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  EnrollmentClaimProjectionSchema,
  EnrollmentTokenSchema,
} from "@research-video/contracts";
import { z } from "zod";
import { useEnrollmentCapability } from "./project-enrollment-members.tsx";
import { VeraLogo } from "./vera-logo.tsx";
import "./account-registration.css";
import "./project-enrollment.css";

const resultSchema = z.object({
  state: z.enum(["joined", "waiting", "unavailable"]),
});
const unavailableCopy = "Ask the person who sent the invitation for a new one.";
const results = [
  "discord_request",
  "discord_request_waiting",
  "discord_enrollment_ready",
  "discord_enrollment_waiting",
  "discord_wrong_account",
  "discord_invitation_unavailable",
] as const;
type DiscordResult = (typeof results)[number];

export function enrollmentDiscordResult(
  search: string,
): DiscordResult | undefined {
  const value = new URLSearchParams(search).get("signin");
  return results.find((result) => result === value);
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="research-frame-page enrollment-page">
      <header className="enrollment-header">
        <VeraLogo size={24} />
        VERA
      </header>
      <main className="registration registration--top">
        <div className="registration-card enrollment-card">{children}</div>
      </main>
    </div>
  );
}
function Unavailable() {
  return (
    <>
      <h1>This invitation doesn’t work anymore</h1>
      <p>{unavailableCopy}</p>
      <p>
        <a href="/">Sign in to VERA</a>
      </p>
    </>
  );
}
async function post(path: string, body: object, signal?: AbortSignal) {
  return fetch("/cloud-api/auth/" + path, {
    credentials: "same-origin",
    cache: "no-store",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

/** Asks the server for Discord's sign-in page and goes there. Only HTTPS
 * provider URLs, never javascript: or a user-entered redirect. */
async function continueWithDiscord(body: { token: string; handoff?: string }) {
  const response = await post("discord/enrollment", body);
  if (!response.ok) throw new Error("Discord is unavailable");
  const url = new URL(
    z.object({ authorizeUrl: z.url() }).parse(await response.json())
      .authorizeUrl,
  );
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Invalid provider URL");
  location.assign(url.href);
}

/** The extension explicitly starts this handshake from its toolbar on the
 * current VERA tab. The one-use handoff is not a capture key or an identity;
 * only a verified server receipt can bind it. Never persist it or put it in a URL. */
function useExtensionHandoff(
  enabled: boolean,
  accept: (handoff: string) => boolean | Promise<boolean>,
) {
  const callback = useRef(accept);
  callback.current = accept;
  useEffect(() => {
    if (!enabled) return;
    function receive(event: MessageEvent) {
      if (
        event.source !== window ||
        event.origin !== location.origin ||
        event.data?.type !== "vera.extension.enrollment"
      )
        return;
      const parsed = EnrollmentTokenSchema.safeParse(event.data.handoff);
      if (parsed.success) {
        void Promise.resolve(callback.current(parsed.data))
          .then((accepted) => {
            if (accepted)
              window.postMessage(
                {
                  type: "vera.extension.enrollment.received",
                  handoff: parsed.data,
                },
                location.origin,
              );
          })
          .catch(() => {});
      }
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [enabled]);
}

/** Invitation secrets are captured from the fragment, immediately removed
 * from the address bar, and never placed in persistent browser storage. */
export function ProjectEnrollmentPage({
  initialToken,
}: {
  initialToken: string;
}) {
  const capability = useEnrollmentCapability();
  const [projection, setProjection] =
    useState<z.infer<typeof EnrollmentClaimProjectionSchema>>();
  const [step, setStep] = useState<
    "intro" | "setup" | "waiting" | "joined" | "unavailable"
  >("intro");
  const [installHelp, setInstallHelp] = useState(false);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const handoff = useRef<string | undefined>(undefined);
  useExtensionHandoff(
    Boolean(
      capability &&
      projection?.state === "setup" &&
      (step === "intro" || step === "setup"),
    ),
    (value) => {
      if (operation.current) return false;
      handoff.current = value;
      setStep("setup");
      return true;
    },
  );
  useEffect(() => {
    if (location.hash)
      history.replaceState(null, "", location.pathname + location.search);
  }, []);
  useEffect(() => {
    if (!capability) return;
    if (!EnrollmentTokenSchema.safeParse(initialToken).success) {
      setStep("unavailable");
      return;
    }
    const controller = new AbortController();
    void post("enrollment/inspect", { token: initialToken }, controller.signal)
      .then(async (response) => {
        if (!response.ok) throw new Error("Invitation unavailable");
        const info = EnrollmentClaimProjectionSchema.parse(
          await response.json(),
        );
        if (!controller.signal.aborted) {
          if (
            info.state !== "setup" ||
            (info.target.kind === "discord" && !capability.discordEnabled)
          ) {
            setStep(info.state === "waiting" ? "waiting" : "unavailable");
            return;
          }
          setProjection(info);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setStep("unavailable");
      });
    return () => controller.abort();
  }, [capability, initialToken]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!capability || projection?.state !== "setup" || operation.current)
      return;
    const data = new FormData(event.currentTarget);
    operation.current = true;
    setBusy(true);
    setProblem("");
    try {
      if (projection.target.kind === "discord") {
        if (!capability.discordEnabled) return;
        await continueWithDiscord({
          token: initialToken,
          ...(handoff.current ? { handoff: handoff.current } : {}),
        });
      } else {
        const response = await post("enrollment/email-setup", {
          token: initialToken,
          displayName: data.get("displayName"),
          password: data.get("password"),
          ...(handoff.current ? { handoff: handoff.current } : {}),
        });
        if (response.status === 410) setStep("unavailable");
        else {
          if (!response.ok) throw new Error("Setup failed");
          const value = resultSchema.parse(await response.json());
          setStep(value.state);
        }
      }
    } catch {
      setProblem("That didn’t go through. Try again.");
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }
  return (
    <Frame>
      {!capability || step === "unavailable" ? (
        <Unavailable />
      ) : step === "waiting" ? (
        <>
          <div role="status">
            <h1>You’re all set</h1>
          </div>
          <p>We’ll email you when Matthew approves.</p>
          <p className="registration-quiet">
            Open the link in that email to finish. Nothing to do until then, so
            you can close this tab.
          </p>
        </>
      ) : step === "joined" ? (
        <>
          <div role="status">
            <h1>You’re in</h1>
          </div>
          <p>Your account is ready.</p>
          <p>
            <a href="/">Sign in to VERA</a>
          </p>
        </>
      ) : projection?.state !== "setup" ? (
        <p role="status">Checking your invitation…</p>
      ) : step === "intro" ? (
        <>
          <h1>You’ve been invited to VERA</h1>
          <p>VERA is where the team researches and writes its videos.</p>
          <section className="enrollment-steps">
            <div>
              <span>1</span>
              <div>
                <h2>Add VERA to Chrome</h2>
                <p>It saves the quotes, pages and videos you find.</p>
                <button
                  type="button"
                  className="registration-button registration-button--main"
                  onClick={() => setInstallHelp(true)}
                >
                  Add to Chrome
                </button>
                {installHelp && (
                  <p role="status">
                    Ask the person who invited you for VERA’s Chrome extension.
                  </p>
                )}
              </div>
            </div>
            <div>
              <span>2</span>
              <div>
                <h2>Set up your account</h2>
                <p>
                  <strong>
                    Once VERA is in Chrome, open your invitation link again.
                  </strong>{" "}
                  Then press VERA’s button in Chrome’s toolbar and choose
                  Continue invitation.
                </p>
              </div>
            </div>
          </section>
          <p>
            Not using Chrome on a computer?{" "}
            <button
              className="enrollment-text-button"
              type="button"
              onClick={() => setStep("setup")}
            >
              Set up your account without it
            </button>
          </p>
        </>
      ) : (
        <>
          <h1>
            {projection.target.kind === "discord"
              ? "Join VERA"
              : "Set up your account"}
          </h1>
          <form onSubmit={(event) => void submit(event)}>
            {projection.target.kind === "discord" ? (
              <>
                <p>
                  This invitation is for{" "}
                  <strong>{projection.target.username}</strong> on Discord.
                </p>
                <button
                  className="registration-button enrollment-discord"
                  type="submit"
                  disabled={busy}
                >
                  Continue with Discord
                </button>
                <p className="registration-quiet">
                  No email or password needed. VERA only learns your Discord
                  name and picture.
                </p>
              </>
            ) : (
              <>
                <label className="registration-field">
                  Your name
                  <input
                    name="displayName"
                    autoComplete="name"
                    required
                    maxLength={160}
                  />
                </label>
                <label className="registration-field">
                  Your email
                  <input
                    type="email"
                    value={projection.target.email}
                    readOnly
                  />
                </label>
                <label className="registration-field">
                  Choose a password
                  <input
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    maxLength={256}
                  />
                </label>
                <p className="registration-quiet">
                  You’ll sign in with this email and password.
                </p>
                <button
                  type="submit"
                  className="registration-button registration-button--main"
                  disabled={busy}
                >
                  Join
                </button>
              </>
            )}
            {problem && (
              <p role="alert" className="registration-problem">
                {problem}
              </p>
            )}
          </form>
        </>
      )}
    </Frame>
  );
}

export function DiscordEnrollmentPage({
  result,
  proof,
  statusSelector = "",
  invitation = "",
}: {
  result: DiscordResult;
  proof: string;
  statusSelector?: string;
  /** Only after the wrong Discord account: the link this browser just used. */
  invitation?: string;
}) {
  const capability = useEnrollmentCapability();
  const [sent, setSent] = useState(false);
  const [selector, setSelector] = useState(statusSelector);
  const [checked, setChecked] = useState<{
    selector: string;
    state: "waiting" | "ready" | "unavailable";
  }>();
  const status = checked?.selector === selector ? checked.state : undefined;
  const waiting =
    sent ||
    result === "discord_request_waiting" ||
    result === "discord_enrollment_waiting" ||
    result === "discord_enrollment_ready";
  useEffect(() => {
    if (
      !capability?.discordEnabled ||
      !waiting ||
      !z.uuid().safeParse(selector).success
    )
      return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      try {
        const response = await post(
          "discord/enrollment-status",
          { selector },
          controller.signal,
        );
        if (!response.ok) throw new Error("Status unavailable");
        const value = z
          .strictObject({ state: z.enum(["waiting", "ready", "unavailable"]) })
          .parse(await response.json());
        if (!controller.signal.aborted)
          setChecked({ selector, state: value.state });
      } catch {
        // A disconnected server is not evidence of approval.
        if (!controller.signal.aborted) setChecked(undefined);
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => void check(), 15000);
      }
    }
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [capability, selector, waiting]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const operation = useRef(false);
  const handoff = useRef<string | undefined>(undefined);
  useExtensionHandoff(
    Boolean(
      capability?.discordEnabled && (waiting || result === "discord_request"),
    ),
    (value) => {
      if (operation.current) return false;
      if (!waiting) {
        handoff.current = value;
        return true;
      }
      if (!z.uuid().safeParse(selector).success) return false;
      return post("discord/extension-enrollment", {
        selector,
        handoff: value,
      }).then(
        async (response) =>
          response.ok && (await response.json()).bound === true,
      );
    },
  );
  useEffect(() => {
    if (location.hash)
      history.replaceState(null, "", location.pathname + location.search);
  }, []);
  async function switchAccount() {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setProblem("");
    try {
      await continueWithDiscord({ token: invitation });
    } catch {
      setProblem("That didn’t go through. Open your invitation link again.");
    } finally {
      setBusy(false);
      operation.current = false;
    }
  }
  async function request() {
    if (
      !capability?.discordEnabled ||
      operation.current ||
      !EnrollmentTokenSchema.safeParse(proof).success
    )
      return;
    operation.current = true;
    setBusy(true);
    try {
      const response = await post("discord/request", {
        state: proof,
        ...(handoff.current ? { handoff: handoff.current } : {}),
      });
      const value = await response.json().catch(() => undefined);
      if (response.status !== 202 || value?.state !== "waiting")
        throw new Error("Request unavailable");
      const parsed = z.uuid().safeParse(value.selector);
      if (parsed.success) {
        setSelector(parsed.data);
        history.replaceState(
          null,
          "",
          "/?signin=discord_request_waiting&status=" + parsed.data,
        );
      }
      setSent(true);
    } catch {
      setProblem("Your request wasn’t sent. Sign in with Discord again.");
    } finally {
      setBusy(false);
      operation.current = false;
    }
  }
  return (
    <Frame>
      {!capability?.discordEnabled ||
      result === "discord_invitation_unavailable" ? (
        <Unavailable />
      ) : result === "discord_wrong_account" ? (
        <>
          <h1>This invitation is for someone else</h1>
          <p>
            You signed in with a different Discord account. The invitation still
            works for the account it names.
          </p>
          {EnrollmentTokenSchema.safeParse(invitation).success ? (
            <button
              type="button"
              className="registration-button enrollment-discord"
              disabled={busy}
              onClick={() => void switchAccount()}
            >
              Use a different Discord account
            </button>
          ) : (
            <p>
              Open your invitation link again to use a different Discord
              account.
            </p>
          )}
          {problem && (
            <p role="alert" className="registration-problem">
              {problem}
            </p>
          )}
          <p>
            If you should be on this project, ask the person who invited you for
            an invitation for your Discord name.
          </p>
        </>
      ) : waiting && status === "ready" ? (
        <>
          <div role="status">
            <h1>You’re in</h1>
          </div>
          <p>From now on, sign in with Discord.</p>
          <a href="/">Open VERA</a>
        </>
      ) : waiting ? (
        <>
          <div role="status">
            <h1>
              {sent || result === "discord_request_waiting"
                ? "Your request is in"
                : "You’re all set"}
            </h1>
          </div>
          {status === "unavailable" || !selector ? (
            <p>Sign in with Discord again to check your access.</p>
          ) : status === "waiting" ? (
            <p>
              Matthew still needs to approve you. We’ll check while this page is
              open.
            </p>
          ) : (
            <p>
              Checking your status. You can also sign in with Discord again.
            </p>
          )}
          <a href="/">Open VERA</a>
        </>
      ) : (
        <>
          <h1>You aren’t on VERA yet</h1>
          <p>You can ask for an account. Matthew will see your Discord name.</p>
          <button
            type="button"
            className="registration-button registration-button--main"
            disabled={busy || !EnrollmentTokenSchema.safeParse(proof).success}
            onClick={() => void request()}
          >
            Send request
          </button>
          {problem && (
            <p role="alert" className="registration-problem">
              {problem}
            </p>
          )}
          <p>
            Already have a VERA account? <a href="/">Sign in with your email</a>
            , then connect Discord in Your settings.
          </p>
        </>
      )}
    </Frame>
  );
}
