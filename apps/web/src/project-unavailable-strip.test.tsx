import {
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ProjectUnavailableStrip } from "./project-unavailable-strip.tsx";

function retryButton(
  node: ReactNode,
): ReactElement<{ onClick(): void }> | undefined {
  if (!isValidElement<{ children?: ReactNode; onClick(): void }>(node)) return;
  if (node.type === "button") return node;
  for (const child of Children.toArray(node.props.children)) {
    const button = retryButton(child);
    if (button) return button;
  }
}

describe("project unavailable strip", () => {
  it("holds only a passive frame, explains recovery and offers immediate retry", () => {
    const retry = vi.fn();
    const props = {
      presentation: {
        headerBottom: 88,
        boxes: [
          {
            x: 0,
            y: 0,
            w: 500,
            h: 400,
            backgroundColor: "#333",
            text: "private text",
          },
        ],
      },
      hasClipDraft: true,
      status: "Tries again every 30 seconds",
      onRetry: retry,
    };
    const html = renderToStaticMarkup(<ProjectUnavailableStrip {...props} />);
    const frame = html.slice(0, html.indexOf('data-unavail="1"'));
    expect(frame).toContain('data-unavailable-project-presentation="1"');
    expect(frame).toContain('inert=""');
    expect(frame).toContain('aria-hidden="true"');
    expect(frame).not.toContain("private text");
    expect(frame).not.toMatch(/<(button|input|video|iframe|textarea)\b/);
    expect(html).toContain("margin-top:88px");
    expect(html).toContain("Your unsaved clip edits are kept in this tab.");
    expect(html).toContain("checks that you’re still signed in");
    expect(html).not.toContain("saved successfully");
    expect(html).toContain("Try now");
    const button = retryButton(ProjectUnavailableStrip(props));
    expect(button).toBeDefined();
    button!.props.onClick();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("does not claim retained edits or render a covered frame", () => {
    const html = renderToStaticMarkup(
      <ProjectUnavailableStrip
        presentation={undefined}
        hasClipDraft={false}
        status="Tries again every 30 seconds"
        onRetry={vi.fn()}
      />,
    );
    expect(html).not.toContain("data-unavailable-project-presentation");
    expect(html).not.toContain("Your unsaved clip edits are kept");
    expect(html).toContain("margin-top:0");
  });
});
