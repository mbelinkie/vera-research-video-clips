import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { MemberEmailSchema } from "@research-video/contracts";
import MailComposer from "nodemailer/lib/mail-composer";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import {
  RegistrationMailFailure,
  type RegistrationMail,
} from "./registration-mail.ts";

export const smtpAddressSetting = "VERA_SMTP_ADDRESS";
export const smtpPasswordSetting = "VERA_SMTP_APP_PASSWORD";

export function smtpRegistrationMail(
  privateSettings: Readonly<Record<string, string>>,
  server = { host: "smtp.gmail.com", port: 465, secure: true },
): RegistrationMail | undefined {
  const address = MemberEmailSchema.safeParse(
    privateSettings[smtpAddressSetting],
  );
  const password = privateSettings[smtpPasswordSetting]?.replace(/\s+/gu, "");
  if (!address.success || !password) return;
  const from = address.data;
  return {
    async send({ id, to, subject, text }) {
      const recipient = MemberEmailSchema.safeParse(to);
      if (!recipient.success) throw new RegistrationMailFailure(true);
      let message: Buffer;
      try {
        message = await new MailComposer({
          from: { name: "VERA", address: from },
          to: { address: recipient.data, name: "" },
          subject,
          text,
          messageId: `<${createHash("sha256").update(id).digest("hex")}@vera.invalid>`,
          disableFileAccess: true,
          disableUrlAccess: true,
        })
          .compile()
          .build();
      } catch {
        throw new RegistrationMailFailure(true);
      }

      const body = Readable.from([message]);
      const smtp = new SMTPConnection({
        ...server,
        name: "vera.invalid",
        logger: false,
        debug: false,
        tls: { rejectUnauthorized: true },
        allowInternalNetworkInterfaces: true,
        socketCloseTimeout: 0,
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const failed = (refused = false) =>
            finish(
              new RegistrationMailFailure(refused || !body.readableDidRead),
            );
          const deadline = setTimeout(failed, 20_000);
          let finished = false;
          function finish(error?: RegistrationMailFailure) {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            if (error) reject(error);
            else resolve();
          }
          // A socket error's command may be CONN even after DATA. Only an
          // explicit rejection or a body that never started is safe to retry.
          smtp.on("error", () => failed());
          smtp.once("end", () => failed());
          smtp.connect((connectionError) => {
            if (connectionError) return failed();
            smtp.login({ user: from, pass: password }, (authError) => {
              if (authError) return failed();
              smtp.send({ from, to: [recipient.data] }, body, (error) => {
                if (!error) return finish();
                const code = error.responseCode ?? 0;
                failed(
                  error.code === "EMESSAGE" &&
                    error.command === "DATA" &&
                    code >= 400 &&
                    code < 600,
                );
              });
            });
          });
        });
      } catch (error) {
        if (error instanceof RegistrationMailFailure) throw error;
        throw new RegistrationMailFailure(!body.readableDidRead);
      } finally {
        body.destroy();
        smtp.close();
      }
    },
  };
}
