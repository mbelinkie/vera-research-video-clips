import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { z } from "zod";
import {
  roleName,
  type HomeProject,
  type HomeModeReadiness,
  type HomeStatus,
} from "./lifted/vera-home-values.ts";
import { VeraLogo } from "./vera-logo.tsx";
import "./account-registration.css";

/** Undefined while asking. Failure, an unexpected response, or an unavailable
 * server all mean off. `wanted` keeps pages that never show it from asking. */
export function useAccountRegistrationCapability(wanted = true) {
  const [capability, setCapability] = useState<{
    enabled: boolean;
    reviewEnabled: boolean;
  }>();
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    void fetch("/cloud-api/auth/registration-capability", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const value = response.ok ? await response.json() : undefined;
        if (!controller.signal.aborted) {
          const enabled = value?.enabled === true;
          setCapability({
            enabled,
            reviewEnabled: enabled || value?.reviewEnabled === true,
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setCapability({ enabled: false, reviewEnabled: false });
      });
    return () => controller.abort();
  }, [wanted]);
  return capability;
}

export function useAccountRegistrationEnabled() {
  return useAccountRegistrationCapability()?.enabled;
}

const firstName = (name: string) => name.trim().split(/\s+/u)[0] ?? "";

/** The signed-out pages: just the name and one thing to do. */
function PublicPage({
  children,
  steps = false,
}: {
  children: ReactNode;
  steps?: boolean;
}) {
  return (
    <div className="research-frame-page">
      <main className="registration">
        <div
          className={
            steps
              ? "registration-card registration-card--steps"
              : "registration-card"
          }
        >
          <div className="registration-name">
            <VeraLogo size={24} />
            VERA
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}

const unavailable = (
  <>
    <h1>VERA accounts are by invitation</h1>
    <p>
      Already have one? <a href="/">Sign in</a>
    </p>
  </>
);

export function AccountRegistrationPage() {
  const enabled = useAccountRegistrationEnabled();
  const [sent, setSent] = useState<{ name: string; email: string }>();
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!enabled || sending) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("displayName"));
    const email = String(fields.get("email"));
    setSending(true);
    setFailed(false);
    try {
      const response = await fetch("/cloud-api/auth/account-request", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          displayName: name,
          email,
          note: fields.get("note"),
        }),
      });
      if (!response.ok) throw new Error("Request unavailable");
      setSent({ name, email: email.trim() });
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  }
  if (enabled === undefined) return <PublicPage>{null}</PublicPage>;
  if (!enabled) return <PublicPage>{unavailable}</PublicPage>;
  // The same words whether or not the address already has an account.
  if (sent)
    return (
      <PublicPage steps>
        <h1 className="registration-title--large" role="status">
          Thanks, {firstName(sent.name)}. Your request is in.
        </h1>
        <p>Here’s what happens next:</p>
        <ol className="registration-steps">
          <li>We read your request and choose the projects you’ll work on.</li>
          <li>We email {sent.email} with a link to choose your password.</li>
          <li>You sign in, connect Chrome, and start researching.</li>
        </ol>
        <p className="registration-quiet">
          Nothing to do until the email arrives. You can close this tab.
        </p>
      </PublicPage>
    );
  return (
    <PublicPage>
      <h1>Ask for an account</h1>
      <p>Tell us who you are.</p>
      <form onSubmit={(event) => void submit(event)}>
        <label className="registration-field">
          Name
          <input
            name="displayName"
            autoComplete="name"
            required
            maxLength={160}
          />
        </label>
        <label className="registration-field">
          Email
          <input
            name="email"
            type="email"
            autoComplete="email"
            required
            maxLength={254}
          />
        </label>
        <label className="registration-field">
          What are you working on? (optional)
          <textarea name="note" maxLength={2000} />
        </label>
        <button
          type="submit"
          className="registration-button registration-button--main"
          disabled={sending}
        >
          {sending ? "Sending…" : "Send request"}
        </button>
        {failed && (
          <p role="alert" className="registration-problem">
            Your request wasn’t sent. Try again.
          </p>
        )}
      </form>
    </PublicPage>
  );
}

export function ChooseRegistrationPasswordPage() {
  const enabled = useAccountRegistrationEnabled();
  const [token] = useState(() => location.hash.slice(1));
  const [retryMessage, setRetryMessage] = useState("");
  const [state, setState] = useState<
    "form" | "sending" | "done" | "expired" | "failed" | "limited"
  >(/^[A-Za-z0-9_-]{43}$/u.test(token) ? "form" : "expired");
  useEffect(() => {
    if (location.hash)
      history.replaceState(null, "", location.pathname + location.search);
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!enabled || state === "sending") return;
    const fields = new FormData(event.currentTarget);
    setState("sending");
    try {
      const response = await fetch(
        "/cloud-api/auth/choose-registration-password",
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, password: fields.get("password") }),
        },
      );
      if (response.status === 429) {
        const seconds = Number(response.headers.get("Retry-After"));
        const minutes = Math.ceil(seconds / 60);
        setRetryMessage(
          Number.isFinite(minutes) && minutes > 0
            ? `Wait ${minutes} ${minutes === 1 ? "minute" : "minutes"}, then try again.`
            : "Wait a few minutes, then try again.",
        );
        setState("limited");
      } else {
        setState(
          response.ok ? "done" : response.status === 410 ? "expired" : "failed",
        );
      }
    } catch {
      setState("failed");
    }
  }
  if (enabled === undefined) return <PublicPage>{null}</PublicPage>;
  if (!enabled) return <PublicPage>{unavailable}</PublicPage>;
  if (state === "done")
    return (
      <PublicPage>
        <h1 role="status">Your password is ready</h1>
        <p>
          <a href="/">Sign in to VERA</a>
        </p>
      </PublicPage>
    );
  if (state === "expired")
    return (
      <PublicPage>
        <h1 role="alert">This link doesn’t work anymore</h1>
        <p>
          Links work for 7 days, and only once. If you already chose a password,{" "}
          <a href="/">sign in</a>.
        </p>
        <p>
          To get a new link, <a href="/?account-request">ask for an account</a>{" "}
          again with the same email.
        </p>
      </PublicPage>
    );
  return (
    <PublicPage>
      <h1>Choose a password</h1>
      <form onSubmit={(event) => void submit(event)}>
        <label className="registration-field">
          Password
          <input
            type="password"
            name="password"
            required
            minLength={8}
            maxLength={256}
            autoComplete="new-password"
            aria-describedby="registration-password-rule"
          />
        </label>
        <p className="registration-quiet" id="registration-password-rule">
          At least 14 characters, with a capital letter, a small letter, a
          number and a symbol.
        </p>
        <button
          type="submit"
          className="registration-button registration-button--main"
          disabled={state === "sending"}
        >
          {state === "sending" ? "Saving…" : "Save password"}
        </button>
        {state === "limited" && (
          <p role="alert" className="registration-problem">
            Too many attempts. {retryMessage}
          </p>
        )}
        {state === "failed" && (
          <p role="alert" className="registration-problem">
            Your password wasn’t saved. Check that it follows the rule above,
            then try again.
          </p>
        )}
      </form>
    </PublicPage>
  );
}

const firstVisitSchema = z.object({
  registered: z.boolean(),
  addedBy: z.string().optional(),
});

export function useRegistrationFirstVisit(
  enabled: boolean | undefined,
  csrf: string | undefined,
) {
  const [visit, setVisit] = useState<{ csrf: string; addedBy?: string }>();
  useEffect(() => {
    if (!csrf || !enabled) return;
    const controller = new AbortController();
    void fetch("/cloud-api/api/account-registration/first-visit", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.ok && !controller.signal.aborted) {
          const found = firstVisitSchema.parse(await response.json());
          if (found.registered && !controller.signal.aborted)
            setVisit({
              csrf,
              ...(found.addedBy && { addedBy: found.addedBy }),
            });
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [csrf, enabled]);
  return {
    firstVisit: Boolean(enabled && csrf && visit?.csrf === csrf),
    addedBy: visit?.addedBy,
    /** Only a reminder: if this fails, the welcome is there next time. */
    finish() {
      if (!csrf || !enabled) return;
      setVisit(undefined);
      void fetch("/cloud-api/api/account-registration/first-visit", {
        method: "POST",
        credentials: "same-origin",
        headers: { "x-vera-csrf": csrf },
      }).catch(() => {});
    },
  };
}

const article = (role: string) => (role === "Editor" ? "an" : "a");

/** Home, the first time: connect Chrome, then the projects (boards 8a, 8b). */
export function RegistrationWelcome({
  name,
  addedBy,
  projects,
  status,
  openingMode,
  canStartProjects,
  onOpen,
  onNew,
  onRetry,
}: {
  name: string;
  addedBy?: string | undefined;
  projects: readonly HomeProject[];
  status: HomeStatus;
  openingMode?: ((project: HomeProject) => HomeModeReadiness) | undefined;
  canStartProjects: boolean;
  onOpen(id: string): void;
  onNew(): void;
  onRetry(): void;
}) {
  const [connecting, setConnecting] = useState(false);
  return (
    <main className="registration">
      <div className="registration-card registration-card--wide">
        <h1 className="registration-title--welcome">
          Welcome, {firstName(name)}
        </h1>
        <p>
          Connect Chrome first, so you can save quotes and pages while you
          browse.
        </p>
        <button
          type="button"
          className="registration-button registration-button--main"
          aria-expanded={connecting}
          onClick={() => setConnecting(true)}
        >
          Connect Chrome…
        </button>
        {connecting && (
          <p role="status">
            Click the puzzle piece in Chrome’s toolbar, then VERA, then Connect.
            VERA opens a page where you type the code it shows.
          </p>
        )}
        {status === "loading" && (
          <p role="status" className="registration-quiet">
            Loading your projects
          </p>
        )}
        {(status === "failed" || status === "offline") && (
          <p role="alert">
            Your projects didn’t load.{" "}
            <button
              type="button"
              className="registration-button"
              onClick={onRetry}
            >
              Try again
            </button>
          </p>
        )}
        {status === "ready" && projects.length > 0 && (
          <section className="registration-projects">
            <h2>Your projects</h2>
            {projects.map((project) => {
              const role = roleName(project.currentUserRole);
              const mode = openingMode?.(project);
              return (
                <div className="registration-project" key={project.id}>
                  <div>
                    <strong>{project.name}</strong>
                    <p className="registration-quiet">
                      You’re {article(role)} {role}
                      {addedBy && ` · added by ${addedBy}`}
                    </p>
                  </div>
                  {mode?.status === "pending" ? (
                    <span role="status">Loading opening mode…</span>
                  ) : mode?.status === "unavailable" ? (
                    <button
                      type="button"
                      className="registration-button"
                      onClick={onRetry}
                    >
                      Try again
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="registration-button"
                      aria-label={`Open ${project.name}`}
                      onClick={() => onOpen(project.id)}
                    >
                      Open
                    </button>
                  )}
                </div>
              );
            })}
          </section>
        )}
        {status === "ready" && canStartProjects && (
          <div className="registration-own-project">
            <div>
              <p>
                {projects.length
                  ? "Or start a project of your own."
                  : "Start a project of your own."}
              </p>
              <p className="registration-quiet">
                You can invite people once it exists.
              </p>
            </div>
            <button
              type="button"
              className="registration-button"
              data-newp-btn="1"
              onClick={onNew}
            >
              New project
            </button>
          </div>
        )}
      </div>
    </main>
  );
}
