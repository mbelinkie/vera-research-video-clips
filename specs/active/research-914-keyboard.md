# RS-DF-24 Research keyboard and screen-reader pass (#914)

Goal: someone can do the everyday Research jobs with only a keyboard, and a
screen reader names every control. Authoring's pass
(mbelinkie/vera-script-to-timeline#1173) is the model. The pull request carries
the full list of screens, faults and results; this file keeps the decisions.

## Decisions

- **One shared helper for each job.** `dialog-focus.ts` has the dialog Tab order
  and the menu arrow keys. `off-reason.ts` says why a control is off. Menus do
  not use the dialog Tab order, because menu items may be out of it.
- **A control that is off carries its reason in `aria-description`.** Lifted
  buttons have no slot for it, so a layout effect sets it.
- **Escape closes a Why note nobody has changed.** Changed words still need
  Cancel, as before. The same rule already held for the Type a quote panel.
- **A save that opens or focuses the new item keeps doing that.** Focus goes to
  the saved quote or source, not back to a button that may be gone.

## Left alone because the design is locked

"If a fix would change a locked design, list it instead of changing it."

| Fault                                                                                                             | Region that would differ                |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| "Try reading it again" and "Open original" show why they are off on hover and focus, but have no description.     | `research.source.web-page.failed`       |
| Opening a Why added note to read it leaves focus on the button. Tab goes into the note next, and Escape closes.   | `research.source.video.head` route      |
| Previous match and Next match on an article do not say why they are off. They are off only while nothing matches. | `research.source.web-page.article`      |
| "Hand ownership on" does not carry its reason when there is no other Producer. The sentence above it says so.     | `research.account.members-first-invite` |

## Not proven

No person listened with a real screen reader. The packaged Mac app was not run.
