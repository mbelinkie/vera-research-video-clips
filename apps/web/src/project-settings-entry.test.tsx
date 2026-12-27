import { act } from "react";
import { expect, test, vi } from "vitest";
import { SettingsDidNotLoad } from "./project-settings-entry.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

test("settings code failure uses the compact alert and closes on its only action", async () => {
  const onClose = vi.fn();
  const panel = await renderPanel(<SettingsDidNotLoad onClose={onClose} />);
  try {
    const alert = panel.find('[role="alertdialog"]');
    expect(alert.getAttribute("aria-modal")).toBe("true");
    expect(alert.getAttribute("aria-label")).toBe("Project settings");
    const description = panel.find("#settings-did-not-load");
    expect(alert.getAttribute("aria-describedby")).toBe(description.id);
    expect(description.textContent).toBe(
      "Project settings didn’t load. Reload the page, then open them again.",
    );
    expect(alert.className).toBe("ps-dialog");
    expect(alert.style.width).toBe("min(460px,100%)");
    expect(alert.style.height).toBe("auto");
    expect(alert.querySelectorAll("button")).toHaveLength(1);
    const close = panel.button("Close");
    expect(close.className).toBe("ps-btn");
    expect(close.getAttribute("type")).toBe("button");
    expect(
      alert.querySelector(".ps-closure-body, .ps-closure-actions"),
    ).toBeNull();
    await act(async () => panel.click(close));
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await panel.unmount();
  }
});
