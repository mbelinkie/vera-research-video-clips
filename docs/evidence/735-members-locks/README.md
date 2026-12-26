# The five locked Members pictures beside the r7 window (#735, #632)

Captured on this branch with `main` at `caf6c1f7`, Chromium 151, bundled Inter,
by `scripts/visual-fidelity.mjs gate`. Every design rendered identically three
times. No lock, reference design, exception or threshold was changed.

- `<view>-<size>.webp`: locked picture, app, difference. The locked panel is
  600×560. The app's r7 panel is 920×752 at 1280×800, and 920×720 at 1024×768.
- `<view>-at-old-width.webp`: the built app with its panel squeezed to 600×560
  by a temporary style that was never committed.

At the old width the Members pane has the same elements as the locked picture in
all five views, with no computed style difference. Its wording differs only
where #632 accepted the app's wording, and boxes move only by the one line
(16.09 px) accepted there. Some text edges still differ, most likely because the
r7 panel is centred and the old one hung from the gear, so letters start at a
different fraction of a pixel. That cause was not proven.
