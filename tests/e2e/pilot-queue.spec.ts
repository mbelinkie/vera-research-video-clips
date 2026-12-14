import { expect, test } from "@playwright/test";
import { DemoProvider } from "../../scripts/producer-controls/demo.ts";
import { startControls } from "../../scripts/producer-controls/server.ts";

test("Producer Controls refreshes and confirms fixture queue cancellation", async ({
  page,
}) => {
  const controls = await startControls({
    provider: new DemoProvider(),
    port: 0,
  });
  try {
    await page.goto(`http://127.0.0.1:${controls.port}/`);
    const queue = page.getByRole("region", { name: "Transcription queue" });
    await queue.getByRole("button", { name: "Refresh queue" }).click();
    await expect(queue.getByText("Example queued video")).toBeVisible();
    await expect(queue.getByText("Example running video")).toBeVisible();
    await expect(
      queue.locator('time[datetime="2026-01-01T09:00:00.000Z"]'),
    ).toBeVisible();
    await queue
      .getByRole("button", {
        name: "Cancel transcription for Example queued video",
      })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Example queued video");
    await dialog
      .getByRole("button", { name: "Cancel transcription", exact: true })
      .click();
    await expect(queue.getByText("Transcription canceled.")).toBeVisible();
    await expect(queue.getByText("Example queued video")).toHaveCount(0);
    await queue
      .getByRole("button", {
        name: "Cancel transcription for Example running video",
      })
      .click();
    await dialog
      .getByRole("button", { name: "Cancel transcription", exact: true })
      .click();
    await expect(
      queue.getByText("Cancellation requested; the worker will settle it."),
    ).toBeVisible();
    await expect(queue.getByText("Canceling", { exact: true })).toBeVisible();
    await expect(
      queue.getByRole("button", {
        name: "Cancel transcription for Example running video",
      }),
    ).toHaveCount(0);
    await queue.getByRole("button", { name: "Refresh queue" }).click();
    await expect(queue.getByText("Canceling", { exact: true })).toBeVisible();
  } finally {
    await controls.close();
  }
});
