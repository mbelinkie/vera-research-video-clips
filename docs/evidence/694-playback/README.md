# Long transcript playback: before and after (#694)

The same sequence on both builds: open a saved three-hour video, play, Find and
jump to distant matches (seek), select and log a clip while it plays, then
switch to another saved video. Five fresh browser contexts for each build, run
one after the other on the same machine on 2026-12-23 UTC with nothing else
running. Synthetic 30,000-word transcript and a stub player, not YouTube.

- **`main`** is `b4b556d`, the `main` commit this branch contains. Later `main`
  commits up to `059e67c` change only some CSS in the web app.
- **PR** is the web app in the commit that added this file.
- Machine: Linux x64, 4 CPUs at 2.80 GHz, Chromium 151.0.7922.34, Node 22.24.0.

| Milliseconds unless noted                         | `main` median | `main` p95 | `main` worst | PR median | PR p95 | PR worst | Samples (`main` / PR) |
| ------------------------------------------------- | ------------- | ---------- | ------------ | --------- | ------ | -------- | --------------------- |
| Open a saved video                                | 1,953         | 2,307      | 2,307        | 1,922     | 2,128  | 2,128    | 5 / 5                 |
| Switch to another saved video                     | 1,648         | 1,968      | 1,968        | 1,140     | 1,370  | 1,370    | 5 / 5                 |
| Seek                                              | 17.5          | 73.1       | 76.5         | 17.7      | 85.6   | 86.8     | 20 / 20               |
| Find                                              | 29.7          | 39.6       | 39.6         | 30.4      | 49.2   | 49.2     | 5 / 5                 |
| Highlight after a reported position               | 37.4          | 65.5       | 138          | 28.1      | 35.2   | 69.3     | 130 / 130             |
| Frame, not playing                                | 16.7          | 16.7       | 16.8         | 16.7      | 16.7   | 16.8     | 448 / 448             |
| Frame, playing                                    | 16.7          | 83.3       | 17,599       | 16.7      | 16.8   | 117      | 2480 / 2620           |
| Frame, playing after a switch                     | 16.7          | 16.8       | 50.1         | 16.7      | 16.8   | 16.8     | 572 / 591             |
| Longest task per sample while playing             | 14,523        | 17,579     | 17,579       | 88.0      | 116    | 116      | 5 / 5                 |
| Total long-task time per sample while playing     | 125,044       | 148,132    | 148,132      | 311       | 461    | 461      | 5 / 5                 |
| Transcript downloads after logging a clip (count) | 1.0           | 1.0        | 1.0          | 0.0       | 0.0    | 0.0      | 5 / 5                 |
| Gap between player reports                        | 250           | 11,860     | 27,619       | 250       | 269    | 338      | 245 / 182             |

p95 is the nearest rank, so with five samples it is the worst one. `main` fails
three limits: longest task, transcript downloads and frame p95. The PR passes
every limit. Opening and switching are over their 500 ms target on both builds;
that target moved to #777 and does not gate this test. This machine is slower
than the earlier ones: compare the two columns, not these with older numbers.

## Scrolling while it plays

Two rounds on the PR build: playback runs off the bottom of the visible text, a
hand scrolls further down, playback catches up from the top edge, and a hand
leaves the spoken line near the bottom. `main` has no numbers here, because it
fails the first step: the spoken words go out of sight below the window.

| Milliseconds                        | PR median | PR p95 | PR worst | Samples |
| ----------------------------------- | --------- | ------ | -------- | ------- |
| Wheel turn to moved text            | 43.2      | 47.1   | 48.6     | 28      |
| Highlight after a reported position | 25.1      | 29.2   | 39.6     | 176     |
| Frame                               | 16.7      | 16.7   | 50.0     | 3378    |

## Raw samples

- [`before-main.json`](before-main.json) and [`after-pr.json`](after-pr.json):
  every sample behind the first table.
- [`after-pr-scroll.json`](after-pr-scroll.json): every sample behind the second.

## Measure again

Build the web app from each commit into `dist/web` of this checkout, then run:

```
node node_modules/playwright/cli.js test --config docs/evidence/694-playback/compare.config.ts --workers=1 --output <new directory> -g "production 30k"
```

[`compare.config.ts`](compare.config.ts) only gives the harness longer waits,
for both builds: `main` blocks for longer than the normal ones allow. No limit
changes, and `npm run test:perf:playback` does not use it.
