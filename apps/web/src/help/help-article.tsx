/** One help page's body, the same in the panel and on the web pages. */
import { Fragment, type ReactNode } from "react";

import type { DrawingPart, HelpBlock, HelpInline } from "./help-text.ts";
import "./help-article.css";

/** `Mod+Shift+F` is ⌘⇧F on a Mac and Ctrl+Shift+F elsewhere. */
export const keyLabel = (key: string, mac: boolean) =>
  mac
    ? key.replace(/Mod\+/u, "⌘").replace(/Shift\+/u, "⇧")
    : key.replace(/Mod\+/u, "Ctrl+");

function Key({ name, mac }: { name: string; mac?: boolean | undefined }) {
  // A web page is written before anyone's computer is known: its script
  // swaps in the Mac's keys.
  return (
    <kbd
      {...(mac === undefined && name.includes("Mod+")
        ? { "data-mac": keyLabel(name, true) }
        : {})}
    >
      {keyLabel(name, mac ?? false)}
    </kbd>
  );
}

function Inline({
  text,
  mac,
}: {
  text: readonly HelpInline[];
  mac?: boolean | undefined;
}) {
  return text.map((part, index) =>
    typeof part === "string" ? (
      <Fragment key={index}>{part}</Fragment>
    ) : "b" in part ? (
      <b key={index}>{part.b}</b>
    ) : (
      <Key key={index} name={part.key} mac={mac} />
    ),
  );
}

function drawPart({ kind, text }: DrawingPart): ReactNode {
  switch (kind) {
    case "paper":
      return (
        <span className="help-draw-paper">
          {text
            .split(/==(.+?)==/u)
            .map((part, index) =>
              index % 2 ? <mark key={index}>{part}</mark> : part,
            )}
        </span>
      );
    case "main":
      return <span className="help-draw-button is-main">{text}</span>;
    case "button":
      return <span className="help-draw-button">{text}</span>;
    case "text":
      return <span className="help-draw-text">{text}</span>;
    case "video":
      return <span className="help-draw-video"></span>;
    case "field": {
      const [words, count] = text.split(" / ");
      return (
        <span className="help-draw-field">
          {words}
          {count && <span className="help-draw-text">{count}</span>}
        </span>
      );
    }
    case "key":
      return <kbd>{text}</kbd>;
    case "chip": {
      const count = /^(.*?)\s+(\d+)$/u.exec(text);
      return (
        <span className="help-draw-chip">
          {count ? count[1] : text}
          {count && <i>{count[2]}</i>}
        </span>
      );
    }
    case "tag":
      return <span className="help-draw-tag">{text}</span>;
    case "tabs":
      return (
        <span className="help-draw-tabs">
          {text.split(",").map((tab, index) => {
            const chosen = /^\*(.+)\*$/u.exec(tab.trim());
            return (
              <span key={index} className={chosen ? "is-on" : undefined}>
                {chosen ? chosen[1] : tab.trim()}
              </span>
            );
          })}
        </span>
      );
  }
}

export function HelpBlocks({
  blocks,
  mac,
}: {
  blocks: readonly HelpBlock[];
  mac?: boolean | undefined;
}): ReactNode {
  return blocks.map((block, index) => {
    switch (block.kind) {
      case "text":
        return (
          <p key={index}>
            <Inline text={block.text} mac={mac} />
          </p>
        );
      case "heading":
        return <h3 key={index}>{block.text}</h3>;
      case "steps":
        return (
          <ol key={index}>
            {block.items.map((item, step) => (
              <li key={step}>
                <b>
                  <Inline text={item.title} mac={mac} />
                </b>{" "}
                <Inline text={item.text} mac={mac} />
              </li>
            ))}
          </ol>
        );
      case "list":
        return (
          <ul key={index}>
            {block.items.map((item, at) => (
              <li key={at}>
                <Inline text={item} mac={mac} />
              </li>
            ))}
          </ul>
        );
      case "table":
        return (
          <table key={index}>
            <tbody>
              {block.rows.map((row, at) => (
                <tr key={at}>
                  {row.map((cell, column) => (
                    <td key={column}>
                      <Inline text={cell} mac={mac} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        );
      case "note":
        return (
          <div key={index} className="help-note">
            {block.paragraphs.map((text, at) => (
              <p key={at}>
                <Inline text={text} mac={mac} />
              </p>
            ))}
          </div>
        );
      case "feature":
        return (
          <section
            key={index}
            id={`help-${block.id}`}
            className="help-feature"
            tabIndex={-1}
          >
            <h3>{block.title}</h3>
            <HelpBlocks blocks={block.blocks} mac={mac} />
          </section>
        );
      case "drawing":
        return (
          <figure key={index}>
            <span className="help-drawing" role="img" aria-label={block.label}>
              {block.rows.map((row, at) => (
                <span key={at} className="help-draw-row" aria-hidden="true">
                  {row.map((part, column) => (
                    <Fragment key={column}>{drawPart(part)}</Fragment>
                  ))}
                </span>
              ))}
            </span>
          </figure>
        );
    }
  });
}
