/**
 * Redacts child process output before it reaches a persisted log (#278, M4).
 *
 * The API and `cloudflared` can print request URLs, headers or settings, and
 * those can hold signed object links, session tokens or passwords. A secret
 * may arrive split across pipe chunks, so nothing is released until its whole
 * line is known. When unsure, this removes text rather than keeping it.
 */
import { StringDecoder } from "node:string_decoder";

const mark = "[redacted]";
/** A longer line is withheld whole, so no cut can expose half a secret. */
export const maxLogLine = 16 * 1024;

const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
/** Names such as `0101_chrome_connection_admission`, never random text. */
const words = /^(?:[a-z]+|[A-Z]+|\d{1,6})(?:[-_](?:[a-z]+|[A-Z]+|\d{1,6}))+$/u;
const opaque = (run: string) => {
  const rest = run.replace(uuid, "");
  return rest.length < 32 ||
    words.test(run) ||
    !(/\d/u.test(rest) || rest.length >= 40)
    ? run
    : mark;
};

const separator = String.raw`(?:\\?["'\x60])?\s*(?:[:=]|%3[ad])\s*`;
const value = String.raw`(?:\\?"[^"]*(?:"|$)|\\?'[^']*(?:'|$)|\x60[^\x60]*(?:\x60|$)|\S+)`;
const sensitiveName = String.raw`(?:secret|token|passw(?:or)?d|passwd|passphrase|pwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|capture[_-]?key|signature|verifier|nonce|assertion|jwt|csrf|session[_-]?id|grant)`;

const rules: [RegExp, string | ((match: string) => string)][] = [
  // Credential headers: everything after the name, to the end of the line.
  [
    new RegExp(
      String.raw`((?:set-)?cookie|(?:proxy-)?authorization|x-vera-[\w-]{1,40}|cf-access-[\w-]{1,40})(${separator}).*`,
      "giu",
    ),
    `$1$2${mark}`,
  ],
  // scheme://user:password@host
  [/(:\/\/)[^\s"'<>]*@/gu, `$1${mark}@`],
  // Signed local object links, absolute or relative.
  [/(__objects(?:\/|%2f))[^\s"'<>]+/giu, `$1${mark}`],
  // Queries and fragments.
  [/(\w:\/\/[^\s"'<>?#]*)[?#][^\s"'<>]*/gu, `$1?${mark}`],
  [/([?&][^\s=&"'<>?]{1,100}=)[^\s&"'<>]*/gu, `$1${mark}`],
  [/((?:%3f|%26)[^\s=&"'<>%]{1,100}(?:=|%3d))[^\s&"'<>]*/giu, `$1${mark}`],
  [/\b(bearer|basic)\s+[^\s"'<>,]+/giu, `$1 ${mark}`],
  // name=value, "name": "value", name: value
  [
    new RegExp(
      String.raw`([\w.-]{0,64}${sensitiveName}[\w.-]{0,64}${separator})${value}`,
      "giu",
    ),
    `$1${mark}`,
  ],
  [/eyJ[\w-]*(?:\.[\w-]*)*/gu, mark],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu, mark],
  [/[A-Za-z0-9+/]{30,}={1,2}/gu, mark],
  [/[A-Za-z0-9+_-]{32,}/gu, opaque],
];

/** The ways one known secret can appear in a line: plain, in a URL, in JSON. */
export const secretForms = (text: string): string[] =>
  text.length < 8
    ? []
    : [text, encodeURIComponent(text), JSON.stringify(text).slice(1, -1)];

/**
 * Literal secrets held in an environment: values with a sensitive name, and
 * any password inside a URL. Paths to secret files are not secrets.
 */
export function secretsIn(env: Record<string, string | undefined>): string[] {
  const found = new Set<string>();
  const add = (text: string) => {
    for (const form of secretForms(text)) found.add(form);
  };
  for (const [name, text] of Object.entries(env)) {
    if (!text || text.startsWith("/")) continue;
    if (
      /SECRET|TOKEN|PASSW|CREDENTIAL|KEY|AUTHORIZATION|MONITOR|^VERA_SMTP_ADDRESS$/u.test(
        name,
      ) &&
      !/_FILE$|_PATH$/u.test(name)
    )
      add(text);
    if (!text.includes("://")) continue;
    try {
      const { password } = new URL(text);
      if (password) {
        add(password);
        add(decodeURIComponent(password));
      }
    } catch {
      // Not a URL. The patterns above still apply to it.
    }
  }
  return [...found].sort((a, b) => b.length - a.length);
}

/** One per stream: stdout and stderr interleave, so they never share state. */
export class LogRedactor {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";
  private overlong = false;
  private inPrivateKey = false;

  constructor(private readonly secrets: readonly string[] = []) {}

  /** Returns only complete, redacted lines. */
  push(chunk: Buffer): string {
    return this.accept(this.decoder.write(chunk));
  }

  /** Call once when the stream has ended. */
  end(): string {
    const text = this.accept(this.decoder.end());
    const last = this.overlong || this.pending ? this.line(this.pending) : "";
    this.pending = "";
    return text + last;
  }

  private accept(text: string): string {
    const lines = (this.pending + text).split(/\r\n|\n|\r/u);
    this.pending = lines.pop()!;
    const output = lines.map((line) => this.line(line)).join("");
    if (this.pending.length > maxLogLine) {
      this.overlong = true;
      this.pending = "";
    }
    return output;
  }

  private line(raw: string): string {
    if (this.overlong || raw.length > maxLogLine) {
      this.overlong = false;
      return "[a long line was withheld]\n";
    }
    // Colour codes and control characters could split a recognizable value.
    let text = raw
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");
    const begins = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(text);
    const ends = /-----END [A-Z ]*PRIVATE KEY-----/u.test(text);
    if (begins || this.inPrivateKey) {
      const first = !this.inPrivateKey;
      this.inPrivateKey = !ends;
      return first ? `${mark}\n` : "";
    }
    for (const secret of this.secrets) text = text.replaceAll(secret, mark);
    for (const [pattern, replacement] of rules)
      text =
        typeof replacement === "string"
          ? text.replace(pattern, replacement)
          : text.replace(pattern, replacement);
    return `${text}\n`;
  }
}

/** Redacts one complete message, such as a supervisor's own fatal error. */
export function redactText(text: string, secrets?: readonly string[]): string {
  const redactor = new LogRedactor(secrets);
  return redactor.push(Buffer.from(text)) + redactor.end();
}
