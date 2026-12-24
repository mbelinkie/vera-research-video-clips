# The five locked Members pictures against the approved r7 design (#735)

This branch is preparation only. It changes no lock, design, exception or
threshold, and has no pull request.

Each picture shows the earlier approved picture (#632, still locked), the
approved r7 design, and the app. Every design rendered identically three times.
The Members panes were then compared element by element, at both sizes.

| View                                                         | What r7's own design changes in Members                                                                                                                                                                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No account (Owner and Producer), change your own role, leave | One sentence. The Editor description says "Write the script and do everything in Research. Can't change settings or manage members." It used to say "Write the script, edit Narration pace and do everything in Research. Can't change other settings or manage members." |
| First invite                                                 | "Hand ownership on" and its menu are dimmed when nobody can take ownership. They used to look active.                                                                                                                                                                     |

Everything else in the five panes is the same: elements, words and styles.
Because each view differs in content, no lock was moved.

## What the app shows

- In the first four views, every box in the app sits where r7 puts it. The only
  differences are the app's words already accepted on #632. The app's Editor
  sentence has not changed, but it was accepted beside the old design's
  sentence, not beside r7's.
- In first invite, the app still draws the two disabled controls bright.

## What is prepared here

- `research-settings-r7.tsx` now has the same elements as the r7 design around
  Members, with no visible change. Without this the check counts about 3,800
  hidden markup differences.
- `proposed-regions.json` holds the five regions pointed at `tl1106-settings-r7`,
  reached with the design's own controls. It is not used by the check.

## Left to do once the Producer agrees

1. Copy the four regions into `design/fidelity/regions.json`.
2. In `visual-fidelity-capture.mjs`, add `:not(nav)` to the two Members pane
   selectors, because r7's navigation also scrolls. Update the two tests that
   pin them.
3. Move the `members-632-*` masks to the same words' new places, and record the
   Editor pair with a link to the Producer's answer.
4. For first invite, dim the two disabled controls in the app and give the
   fixture project the design's name.
