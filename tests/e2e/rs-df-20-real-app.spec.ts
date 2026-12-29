import { isKeywordRead } from "../fixtures/keyword-page-delta.ts";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";

// Exercise the existing isolated PGlite/browser-auth fidelity host without
// changing its seed, design or gate. Each viewport gets a fresh catalog.
test.use({ ignoreHTTPSErrors: true });

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
]) {
  test(`RS-DF-20 actual catalog hide and discussion at ${viewport.width}x${viewport.height}`, async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const host = spawn(
      process.execPath,
      ["--import", "tsx", "tests/fidelity/fidelity-app-host.ts"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    host.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const lines = createInterface({ input: host.stdout });
    try {
      const app = await new Promise<{
        origin: string;
        code: string;
        sampleProject: string;
      }>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Synthetic host not ready: ${stderr}`)),
          120_000,
        );
        host.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        host.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Synthetic host exited ${code}: ${stderr}`));
        });
        lines.on("line", (line) => {
          if (!line.startsWith("FIDELITY_APP_READY ")) return;
          clearTimeout(timer);
          resolve(JSON.parse(line.slice("FIDELITY_APP_READY ".length)));
        });
      });
      const allowed = new URL(app.origin).host;
      await context.route(/^https?:\/\//, (route) =>
        new URL(route.request().url()).host === allowed
          ? route.continue()
          : route.abort("blockedbyclient"),
      );
      const login = await context.request.get(
        `${app.origin}/cloud-api/auth/login`,
        { maxRedirects: 0 },
      );
      expect(login.status()).toBe(303);
      const location = login.headers().location;
      if (!location)
        throw new Error("Synthetic login redirect has no Location header");
      const state = new URL(location).searchParams.get("state");
      expect(state).toBeTruthy();
      const callback = await context.request.get(
        `${app.origin}/cloud-api/auth/callback?state=${encodeURIComponent(state!)}&code=${encodeURIComponent(app.code)}`,
        { maxRedirects: 0 },
      );
      expect(callback.status()).toBe(303);
      await page.setViewportSize(viewport);
      // A cold real PGlite host can still be serving the authenticated
      // project's initial catalog after navigation completes. Synchronize on
      // that actual read, then keep the normal UI assertion deadline. A
      // missing or unsuccessful read must still fail the acceptance test.
      const [initialSources] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.origin === app.origin &&
            url.pathname.endsWith("/sources/keyword-hits") &&
            isKeywordRead(response.url())
          );
        }),
        (async () => {
          // Sign-in lands on Home; open the seeded sample project from it.
          await page.goto(app.origin);
          await page.locator(`[data-popen="${app.sampleProject}"]`).click();
        })(),
      ]);
      expect(initialSources.status()).toBe(200);
      expect(await initialSources.finished()).toBeNull();
      const catalog = page.getByRole("region", { name: "Research sources" });
      // Only the built app shows whether the list's button reset, in another
      // stylesheet, wins over the keyword row and the sort headings (#1046).
      for (const name of [/^Sort by title/, /^Sort by hits/, "Edit keywords"])
        await expect(catalog.getByRole("button", { name })).toHaveCSS(
          "background-color",
          "rgba(0, 0, 0, 0)",
        );
      const title = catalog.getByRole("button", {
        name: "Shade: A Civic History",
        exact: true,
      });
      const hide = catalog.getByRole("button", {
        name: "Hide source: Shade: A Civic History",
      });
      await expect(title).toBeVisible();
      await catalog.locator('[data-f="skind"]').selectOption("Book");
      await hide.click();
      await expect(
        catalog.getByRole("status").filter({ hasText: "hidden from Sources" }),
      ).toContainText(
        "“Shade: A Civic History” is hidden from Sources. Its Library items stay in Library.",
      );
      const undo = catalog.getByRole("button", { name: "Undo" });
      await expect(undo).toBeFocused();
      await expect(title).toHaveCount(0);
      // The bottom-frame clip must not obscure either part of the note or
      // make the focused Undo unreachable at either supported size.
      const note = catalog
        .getByRole("status")
        .filter({ hasText: "hidden from Sources" });
      await expect(note).toBeInViewport({ ratio: 1 });
      await expect(undo).toBeInViewport({ ratio: 1 });
      await undo.click();
      await expect(title).toBeFocused();
      await expect(undo).toHaveCount(0);

      await hide.click();
      await expect(undo).toBeFocused();
      await undo.press("Enter");
      await expect(title).toBeFocused();
      await expect(undo).toHaveCount(0);

      await hide.click();
      await expect(undo).toBeFocused();
      const nav = page.getByRole("navigation", {
        name: "Research",
        exact: true,
      });
      await nav
        .locator('[data-restab="library"], button:text-is("Library")')
        .click();
      await expect(
        page
          .getByRole("region", { name: "Research library" })
          .getByRole("option", {
            name: /A street tree is the cheapest air conditioner/,
          }),
      ).toBeVisible();
      await nav
        .locator('[data-restab="sources"], button:text-is("Sources")')
        .click();
      await catalog.getByRole("button", { name: "Show hidden (1)" }).click();
      await expect(title).toBeVisible();
      await catalog
        .getByRole("button", {
          name: "Show in Sources: Shade: A Civic History",
        })
        .click();
      await expect(
        catalog.getByText("“Shade: A Civic History” is back in Sources."),
      ).toBeVisible();
      const add = catalog.getByRole("button", { name: "+ Add source" });
      await expect(add).toBeFocused();
      await expect(title).toBeVisible();
      await add.click();
      const addDialog = catalog.getByRole("dialog", { name: "Add a source" });
      await expect(addDialog).toBeVisible();
      await expect(addDialog.getByLabel("Link", { exact: true })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(addDialog).toBeHidden();
      await expect(add).toBeFocused();
      await catalog.locator('[data-f="skind"]').selectOption("any");

      const article = catalog
        .getByRole("listitem")
        .filter({ hasText: "The block where the shade came back" });
      await expect(article.getByText(/^Comments/)).toHaveCount(0);
      await article
        .getByRole("button", {
          name: "The block where the shade came back",
          exact: true,
        })
        .click();
      const comments = page.getByRole("button", {
        name: "Comments",
        exact: true,
      });
      await comments.click();
      const dialog = page.getByRole("dialog", { name: "Source comments" });
      await expect(dialog.getByText("No comments yet.")).toBeVisible();
      const reply = dialog.getByRole("textbox", { name: "Reply" });
      const body = "@Maya synthetic note";
      await reply.fill(body);
      await page.keyboard.press("Escape");
      await expect(comments).toBeFocused();
      await page
        .getByRole("button", { name: "Page picture", exact: true })
        .click();
      await page.getByRole("button", { name: "Source details" }).click();
      await page.getByRole("button", { name: "Text", exact: true }).click();
      await comments.click();
      await expect(reply).toHaveValue(body);
      await dialog.getByRole("button", { name: "Post reply" }).click();
      await expect(dialog.getByText(body, { exact: true })).toBeVisible();
      await expect(
        dialog.getByText("Alex Rivera", { exact: true }),
      ).toBeVisible();
      await expect(dialog.getByText("New", { exact: true })).toHaveCount(0);
      await expect(reply).toHaveValue("");
      await dialog.getByRole("button", { name: "Close comments" }).click();
      await expect(
        page.getByRole("button", { name: "Comments · 1", exact: true }),
      ).toBeFocused();
      await page.getByRole("button", { name: "← Sources" }).click();
      await catalog.getByRole("button", { name: /^Cooling cities/ }).click();
      await page.getByRole("button", { name: "Comments", exact: true }).click();
      await expect(dialog.getByText("No comments yet.")).toBeVisible();
      await expect(reply).toHaveValue("");
      await dialog.getByRole("button", { name: "Close comments" }).click();
      console.log(
        `Real isolated catalog visibility, Library retention, discussion and draft verified at ${viewport.width}x${viewport.height}`,
      );
    } finally {
      lines.close();
      if (host.exitCode === null && host.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => host.kill("SIGTERM"), 10_000);
          host.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          host.stdin.end();
        });
      }
    }
  });
}
