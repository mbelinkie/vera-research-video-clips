import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

const TokenFields = {
  accessToken: z.string(),
  refreshToken: z.string().min(1),
  expiresAtMs: z.number(),
};
const StoredSessionSchema = z.strictObject({
  key: z.string().regex(/^[a-f0-9]{64}$/u),
  subject: z.string().min(1),
  admissionGeneration: z.number().int(),
  canonicalUserId: z.string().uuid().exactOptional(),
  discordObservationPendingAtMs: z.number().int().nonnegative().exactOptional(),
  tokens: z.union([
    z.strictObject({
      ...TokenFields,
      provider: z.literal("cognito").exactOptional(),
      subject: z.string().startsWith("cognito:"),
      verifiedEmail: z.string().exactOptional(),
    }),
    z.strictObject({
      ...TokenFields,
      provider: z.literal("discord"),
      subject: z.custom<`discord:${string}`>(
        (value) =>
          typeof value === "string" &&
          /^discord:[1-9][0-9]{0,19}$/u.test(value) &&
          (value.length < 28 || value.slice(8) <= "18446744073709551615"),
      ),
      username: z.string().min(1).max(160),
    }),
  ]),
  memberEmail: z.strictObject({
    email: z.string().nullable(),
    observedAtMs: z.number(),
  }),
  csrf: z.string().min(1),
  createdAtMs: z.number(),
  lastSeenMs: z.number(),
});
export type StoredSession = z.infer<typeof StoredSessionSchema>;

/** Where signed-in browsers survive a restart. */
export interface SessionVault {
  /** Anything that cannot be trusted reads as nobody signed in. */
  load(): StoredSession[];
  save(sessions: StoredSession[]): Promise<void>;
}

const MAGIC = Buffer.from("VERASGN1");
const SALT = 16;
const IV = 12;
const TAG = 16;
const HEADER = MAGIC.length + SALT + IV + TAG;
const MAX_BYTES = 32 * 1024 * 1024;

/** One private AES-256-GCM file. It is kept out of the database and backups,
 * and explicit logout is fenced separately by the catalog. Restoring an
 * older catalog requires removing the vault. The key comes from the server's
 * own client secret: changing that secret makes
 * the file unreadable, which signs everyone out. */
export function createFileSessionVault(options: {
  path: string;
  keyMaterial: string;
  log?: (line: string) => void;
}): SessionVault {
  const { path, keyMaterial } = options;
  const log = options.log ?? ((line: string) => console.error(line));
  const keyFor = (salt: Buffer) =>
    Buffer.from(
      hkdfSync("sha256", keyMaterial, salt, "vera browser sign-ins v1", 32),
    );
  return {
    load() {
      let file: number | undefined;
      try {
        file = openSync(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        const info = fstatSync(file);
        if (
          !info.isFile() ||
          (info.mode & 0o077) !== 0 ||
          (process.getuid && info.uid !== process.getuid()) ||
          info.size < HEADER ||
          info.size > MAX_BYTES
        )
          throw new Error("not a private sign-in file");
        const bytes = readFileSync(file);
        if (!bytes.subarray(0, MAGIC.length).equals(MAGIC))
          throw new Error("unknown format");
        let at = MAGIC.length;
        const take = (length: number) => bytes.subarray(at, (at += length));
        const salt = take(SALT);
        const iv = take(IV);
        const tag = take(TAG);
        const decipher = createDecipheriv("aes-256-gcm", keyFor(salt), iv, {
          authTagLength: TAG,
        });
        decipher.setAAD(MAGIC);
        decipher.setAuthTag(tag);
        const text = Buffer.concat([
          decipher.update(bytes.subarray(HEADER)),
          decipher.final(),
        ]).toString("utf8");
        return z.array(StoredSessionSchema).parse(JSON.parse(text));
      } catch (error) {
        // Never log the cause: a parse error can quote what it was reading.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          log("Saved sign-ins could not be read; everyone must sign in again.");
        return [];
      } finally {
        if (file !== undefined) closeSync(file);
      }
    },
    async save(sessions) {
      const salt = randomBytes(SALT);
      const iv = randomBytes(IV);
      const cipher = createCipheriv("aes-256-gcm", keyFor(salt), iv, {
        authTagLength: TAG,
      });
      cipher.setAAD(MAGIC);
      const temp = join(dirname(path), `.sign-ins-${randomUUID()}.tmp`);
      try {
        const body = Buffer.concat([
          cipher.update(JSON.stringify(sessions), "utf8"),
          cipher.final(),
        ]);
        const file = await open(temp, "wx", 0o600);
        try {
          await file.writeFile(
            Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]),
          );
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temp, path);
        // Without this a power cut could bring the previous file back.
        const folder = await open(dirname(path), "r");
        try {
          await folder.sync();
        } finally {
          await folder.close();
        }
      } catch {
        await rm(temp, { force: true }).catch(() => undefined);
        // The old file may still hold a sign-in that has just ended. Losing
        // them all at the next restart is safer than bringing that one back.
        try {
          await rm(path, { force: true });
          log(
            "Sign-ins could not be saved; the next restart signs everyone out.",
          );
        } catch {
          log(
            "Sign-ins could not be saved or removed; a stale vault may remain.",
          );
        }
      }
    },
  };
}
