import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it.each([true, false])(
  "offers only the appropriate toolbar actions (PDF: %s)",
  async (pdf) => {
    const html = await readFile(
      new URL("../popup.html", import.meta.url),
      "utf8",
    );
    const script = await readFile(
      new URL("../popup.js", import.meta.url),
      "utf8",
    );
    const buttons = [
      ...html.matchAll(/<button[^>]*data-kind="([^"]+)"[^>]*>/g),
    ].map(([tag, kind]) => ({
      dataset: { kind },
      hidden: tag.includes("hidden"),
      disabled: tag.includes("disabled"),
      addEventListener: vi.fn(),
    }));
    const sendMessage = vi.fn(async () => ({ ok: true, pdf }));
    runInNewContext(script, {
      document: {
        querySelector: () => ({ textContent: "" }),
        querySelectorAll: () => buttons,
      },
      chrome: { runtime: { sendMessage } },
    });
    await vi.waitFor(() =>
      expect(
        buttons
          .filter((button) => !button.hidden)
          .map((button) => button.dataset.kind),
      ).toEqual(pdf ? ["pdf"] : ["quote", "page", "youtube"]),
    );
    expect(buttons.every((button) => button.disabled === button.hidden)).toBe(
      true,
    );
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: "vera.capture.tab-kind",
    });
    if (pdf) expect(html).toContain("Save PDF</button>");
  },
);
