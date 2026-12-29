import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { expect, it, vi } from "vitest";
import { smtpRegistrationMail } from "./registration-smtp.ts";

const { construct } = vi.hoisted(() => ({ construct: vi.fn() }));
vi.mock("nodemailer/lib/smtp-connection", async (importOriginal) => {
  const { default: Connection } =
    await importOriginal<typeof import("nodemailer/lib/smtp-connection")>();
  return {
    default: class extends Connection {
      constructor(...args: ConstructorParameters<typeof Connection>) {
        super(...args);
        construct(...args);
      }
    },
  };
});

const sender = "sender@example.test";
const recipient = "recipient@example.test";

it("does not construct an SMTP sender without both private settings", () => {
  expect(smtpRegistrationMail({})).toBeUndefined();
  expect(smtpRegistrationMail({ VERA_SMTP_ADDRESS: sender })).toBeUndefined();
  expect(
    smtpRegistrationMail({ VERA_SMTP_APP_PASSWORD: randomUUID() }),
  ).toBeUndefined();
});

it("selects Gmail with certificate-verified TLS by default", async () => {
  construct.mockClear();
  const connect = vi.spyOn(SMTPConnection.prototype, "connect");
  connect.mockImplementation((callback) =>
    callback?.(new Error("No network in this test")),
  );
  try {
    const mail = smtpRegistrationMail({
      VERA_SMTP_ADDRESS: sender,
      VERA_SMTP_APP_PASSWORD: randomUUID(),
    })!;
    await expect(
      mail.send({
        id: randomUUID(),
        to: recipient,
        subject: "VERA fixture email",
        text: "Delivery fixture.",
      }),
    ).rejects.toMatchObject({ retryable: true });
    expect(construct).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        tls: { rejectUnauthorized: true },
      }),
    );
  } finally {
    connect.mockRestore();
  }
});

it.each(["accepted", "refused", "disconnected", "auth refused"] as const)(
  "uses the local SMTP stand-in when mail is %s",
  async (outcome) => {
    const password = randomBytes(12).toString("hex");
    const sockets = new Set<Socket>();
    const received: string[] = [];
    const envelope: string[] = [];
    let authenticated = false;
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.write("220 loopback SMTP\r\n");
      const data: string[] = [];
      let readingData = false;
      createInterface({ input: socket }).on("line", (line) => {
        if (readingData) {
          if (line !== ".") {
            data.push(line);
            return;
          }
          readingData = false;
          received.push(data.join("\n"));
          if (outcome === "disconnected") socket.destroy();
          else if (outcome === "refused")
            socket.write("451 temporary refusal\r\n");
          else socket.write("250 accepted\r\n");
        } else if (line.startsWith("EHLO ")) {
          socket.write("250-loopback\r\n250 AUTH PLAIN\r\n");
        } else if (line.startsWith("AUTH PLAIN ")) {
          authenticated =
            Buffer.from(
              line.slice("AUTH PLAIN ".length),
              "base64",
            ).toString() === `\0${sender}\0${password}`;
          socket.write(
            authenticated && outcome !== "auth refused"
              ? "235 authenticated\r\n"
              : "535 refused\r\n",
          );
        } else if (
          line.startsWith("MAIL FROM:") ||
          line.startsWith("RCPT TO:")
        ) {
          envelope.push(line);
          socket.write("250 ok\r\n");
        } else if (line === "DATA") {
          readingData = true;
          socket.write("354 end with dot\r\n");
        } else {
          socket.write("500 unexpected command\r\n");
        }
      });
    }).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No SMTP port.");
      const mail = smtpRegistrationMail(
        { VERA_SMTP_ADDRESS: sender, VERA_SMTP_APP_PASSWORD: password },
        { host: "127.0.0.1", port: address.port, secure: false },
      )!;
      const send = mail.send({
        id: randomUUID(),
        to: recipient,
        subject: "VERA fixture email",
        text: "Delivery fixture.",
      });
      if (outcome === "accepted") await send;
      else
        await expect(send).rejects.toMatchObject({
          retryable: outcome !== "disconnected",
          message:
            outcome === "disconnected"
              ? "VERA email delivery could not be confirmed."
              : "Could not send VERA email.",
        });
      expect(authenticated).toBe(true);
      if (outcome === "auth refused") {
        expect(envelope).toEqual([]);
        expect(received).toEqual([]);
      } else {
        expect(envelope).toEqual([
          `MAIL FROM:<${sender}>`,
          `RCPT TO:<${recipient}>`,
        ]);
        expect(received).toHaveLength(1);
        expect(received[0]).toContain(`From: VERA <${sender}>`);
        expect(received[0]).toContain("Subject: VERA fixture email");
        expect(received[0]).toContain("Delivery fixture.");
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
