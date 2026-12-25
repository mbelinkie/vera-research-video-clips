/** What an empty project or Library says while Help is on (#840). */
import { useHelpScreen, help, helpText } from "./help-state.ts";
import type { HelpEmptyScreen } from "./help-text.ts";
import "./help-entry.css";

/** The approved words for an empty screen, or undefined: keep today's. */
export const emptyScreen = (screen: HelpEmptyScreen["screen"]) =>
  helpText?.emptyScreens.find((entry) => entry.screen === screen);

export function HelpEmpty({
  words,
  field,
  count,
  onAction,
}: {
  words: HelpEmptyScreen;
  /** The design field its button takes, for what finds buttons by it. */
  field?: string;
  /** The line above, such as "0 sources". */
  count?: string;
  /** Left out for someone whose role does not allow it. */
  onAction?: (() => void) | undefined;
}) {
  useHelpScreen(words.screen, 2);
  return (
    <div className="help-empty">
      {count && <div className="help-empty-bar">{count}</div>}
      <div className="help-empty-body">
        <h2>{words.title}</h2>
        <p>{words.line}</p>
        {onAction && (
          <button
            type="button"
            className="help-empty-action"
            {...(field ? { "data-f": field } : {})}
            onClick={onAction}
          >
            {words.button}
          </button>
        )}
        <button
          type="button"
          className="help-link"
          onClick={() => help.read(words.page)}
        >
          {words.link}
        </button>
      </div>
    </div>
  );
}
