import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  asCloudDatabase,
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";
import type { EnrollmentMailIntent } from "./project-enrollment.ts";
import { newEnrollmentSecret } from "./project-enrollment.ts";

const url = process.env.VERA1048_TEST_PG_URL;
const enabled =
  Boolean(url) && process.env.VERA1048_TEST_PG_ALLOW_SCHEMA_CREATE === "1";
const pool = "cognito:https://idp.example/pool#";
const person = () => ({
  userId: randomUUID(),
  externalSubject: pool + randomUUID(),
});

// Two API processes, each with its own connections. PGlite has one connection,
// so it can't show that the locks, and not the test, decide the winner.
describe.skipIf(!enabled)(
  "Invitations on separate PostgreSQL connections",
  () => {
    it("lets one of two people in, makes one account, and lets Cancel win or lose cleanly", async () => {
      const parsed = new URL(url!);
      if (
        !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
        !decodeURIComponent(parsed.pathname.slice(1)).startsWith(
          "vera1048_test_",
        )
      )
        throw new Error(
          "A disposable local vera1048_test_ database is required",
        );
      const pools = [1, 2].map(
        () => new Pool({ connectionString: url, max: 4 }),
      );
      const [db1, db2] = pools.map((entry) =>
        asCloudDatabase(new ConnectionAffineDatabase(entry)),
      );
      try {
        expect(
          (
            await db1!.query(
              "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
            )
          ).rows,
        ).toEqual([]);
        await runCloudMigrations(db1!);
        const owner = person();
        const [a, b] = [db1!, db2!].map(
          (db) =>
            new SharedProjectCatalog(
              db,
              new MemoryTranscriptObjectStore(),
              () => new Date(),
              undefined,
              undefined,
              undefined,
              { ownerSubject: owner.externalSubject },
            ),
        ) as [SharedProjectCatalog, SharedProjectCatalog];
        await a.registerUser(owner, "Owner", "owner");
        const project = await a.createProject(owner, {
          name: "Fixture project",
        });
        const invite = async (
          target:
            | { kind: "email"; email: string }
            | { kind: "discord"; username: string },
        ) => {
          const command = {
            target,
            role: "viewer",
            idempotencyKey: randomUUID(),
          };
          const receipt =
            target.kind === "email"
              ? await a.inviteEnrollmentByEmail(
                  owner,
                  project.id,
                  command,
                  () => {},
                )
              : await a.inviteEnrollmentByDiscord(
                  owner,
                  project.id,
                  command,
                  () => {},
                );
          if (receipt.kind === "member_granted") throw new Error("Not new");
          return receipt;
        };
        const emailLink = async (id: string) => {
          const token = newEnrollmentSecret();
          const pending =
            await a.accountRegistrationRequests.pendingEnrollmentMail(owner);
          const mail = pending.find(
            (entry) =>
              entry.intent.kind === "invitation" &&
              entry.intent.invitationId === id,
          )!;
          const send = async (_intent: EnrollmentMailIntent) => {};
          await a.deliverEnrollmentMail(owner, mail.id, token, send);
          return token;
        };
        const count = async (sql: string, values: unknown[]) =>
          Number((await db1!.query<{ n: string }>(sql, values)).rows[0]!.n);
        const members = () =>
          count(
            "SELECT count(*) AS n FROM project_members WHERE project_id=$1",
            [project.id],
          );
        const settled = async (attempts: Promise<unknown>[]) => {
          const results = await Promise.allSettled(attempts);
          for (const result of results)
            if (result.status === "rejected")
              // Refused by a rule, never by a deadlock or a broken constraint.
              expect([403, 409, 410]).toContain(
                (result.reason as { statusCode?: number }).statusCode,
              );
          return results.filter((result) => result.status === "fulfilled")
            .length;
        };
        const provisioned = new Map<string, string>();
        let passwords = 0;
        const provider = {
          provision: async ({ requestId }: { requestId: string }) => {
            const subject = provisioned.get(requestId) ?? pool + randomUUID();
            provisioned.set(requestId, subject);
            return { subject };
          },
          complete: async () => {
            passwords++;
          },
        };
        const claim = (catalog: SharedProjectCatalog, token: string) =>
          catalog.claimEmailEnrollment(
            {
              token,
              displayName: "New Person",
              password: "synthetic-password",
            },
            provider,
          );

        for (let round = 0; round < 5; round++) {
          const before = await members();
          const email = `new${round}@example.test`;
          const { invitation } = await invite({ kind: "email", email });
          const token = await emailLink(invitation.id);
          passwords = 0;
          expect(
            await settled([
              claim(a, token),
              claim(b, token),
              claim(a, token),
              claim(b, token),
            ]),
          ).toBe(1);
          expect(passwords).toBe(1);
          expect(await members()).toBe(before + 1);
          expect(
            await count(
              "SELECT count(*) AS n FROM verified_member_emails WHERE email=$1",
              [email],
            ),
          ).toBe(1);

          // Two Discord accounts with the same link: only the first one named by
          // the invitation is bound to it.
          const username = `new.person${round}`;
          const { token: discordToken } = (await invite({
            kind: "discord",
            username,
          })) as { token: string };
          const observedAt = new Date().toISOString();
          const proofs = [1, 2].map((n) => ({
            subject: `discord:90071992547410${round}${n}` as const,
            username,
            observedAt,
          }));
          expect(
            await settled([
              a.claimDiscordEnrollment(discordToken, proofs[0]!),
              b.claimDiscordEnrollment(discordToken, proofs[1]!),
            ]),
          ).toBe(1);
          expect(await members()).toBe(before + 2);
          expect(
            await count(
              "SELECT count(*) AS n FROM users WHERE external_subject=ANY($1)",
              [proofs.map((proof) => proof.subject)],
            ),
          ).toBe(1);

          // Cancel against an arrival: exactly one of them happens.
          const last = await invite({
            kind: "email",
            email: `cancel${round}@example.test`,
          });
          const lastToken = await emailLink(last.invitation.id);
          expect(
            await settled([
              a.cancelProjectEnrollment(owner, project.id, last.invitation.id),
              claim(b, lastToken),
            ]),
          ).toBe(1);
          const state = (
            await db1!.query<{ state: string }>(
              "SELECT state FROM project_enrollment_invitations WHERE id=$1",
              [last.invitation.id],
            )
          ).rows[0]!.state;
          expect(await members()).toBe(before + (state === "consumed" ? 3 : 2));
          expect(["consumed", "cancelled"]).toContain(state);
        }
      } finally {
        await Promise.all(pools.map((entry) => entry.end()));
      }
    }, 60_000);
  },
);
