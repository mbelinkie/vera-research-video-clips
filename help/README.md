# Help text

This folder holds every word of VERA's help for Research. The Help panel, the lines on empty screens and the web pages all read these files. **Changing the words here is all it takes.** No code changes.

Anyone changing what people see in Research also updates its page here ([the rule](../AGENTS.md#help-text)).

## Nothing shows until it is approved

- A file with `status: placeholder` is never shown to anyone, even with Help switched on. Its text isn't in the app or the web pages at all.
- Change it to `status: approved` only when the Producer has approved that exact text.
- `VITE_RESEARCH_HELP` switches Help on when VERA is built. Leave it out and Help is off.
  - `on`: the **?** button, the panel and the empty-screen lines.
  - The web pages' address, such as `https://help.example`: the same, plus **Copy link** and **Open in its own tab**, and `npm run build:help` makes the web pages.
- On the pilot Mac that setting goes in `pilot.env`, and the next `npm run pilot -- update` builds with it. `npm run dev:research` takes it from the command line.

If no page is approved, Help stays off whatever the setting says.

The standalone web hosting bundle is prepared locally by `npm run build:help:hosting`
using the approved root HTTPS Help address. It never publishes anything. See the
[Help hosting and withdrawal runbook](../docs/operations/help-hosting.md) before
any separately authorized release; an app setting alone does not publish or
withdraw the public site.

## A page

One file in `pages/` is one page. Its file name is its web address, so `log-clip.md` is at `…/log-clip/`.

    ---
    title: The page's name
    summary: One short line, shown under the name in lists
    status: placeholder
    kind: page
    order: 2
    screens: video 1, library 2
    related: library, first-clip
    search: extra, words, people, might, type
    ---

    The text starts here.

| Detail    | What it does                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------- |
| `kind`    | `page`, `quick-start` (offered under “New here?”) or `handy` (offered under “Worth knowing”)                   |
| `order`   | Its place in the full list                                                                                     |
| `screens` | The screens it helps with, and its place in each screen's list                                                 |
| `related` | The pages offered under “Next”                                                                                 |
| `area`    | Leave out for Research. `authoring` is shown only to people who can open Authoring, and never on the web pages |

The screens are `projects`, `sources`, `sources-empty`, `add-source`, `video`,
`page` (a web page), `book`, `pdf`, `picture`, `sound`, `source` (other sources),
`library`, `library-empty`, `library-item`, `settings-members`,
`settings-keywords`, `settings` (other project settings) and `your-settings`
(the browser's Your settings and Desktop's Account and local setup).

## The text

| Write                                        | To get                                                   |
| -------------------------------------------- | -------------------------------------------------------- |
| `**Log clip**`                               | A name people can see on screen                          |
| `` `C` ``                                    | A key. `Mod+F` shows as ⌘F on a Mac and Ctrl+F elsewhere |
| `## Good to know`                            | A heading                                                |
| `### Search what was said`                   | A handy feature. Search finds each one by itself         |
| `1. **Select the words.** Drag across them.` | A numbered step                                          |
| `- One thing`                                | A list                                                   |
| `\| Viewer \| Can look \|`                   | A table                                                  |
| `> That's the whole job.`                    | A boxed note                                             |

## Drawings

Drawings are written, not made as pictures. The words after `drawing` describe it for people who can't see it. Each line is a row, and `|` with a space each side separates the parts.

    ```drawing Selected words, and the button that saves them
    paper: Some words, ==and the selected ones.==
    main: Gold button | button: Plain button | text: 0:21 – 0:24
    ```

The parts are `paper`, `main`, `button`, `text`, `video`, `field` (`field: words / 1 of 3`), `key`, `chip` (`chip: Word 5`), `tag` and `tabs` (`tabs: All, *New*, Mine`).

## Empty screens

`empty-screens/` has one file for each: a title, a line, the button's words and a link to a help page.

## Check your changes

`npx vitest run apps/web/src/help` checks every file and says what is wrong in plain words.
