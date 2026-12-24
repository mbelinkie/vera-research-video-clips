/** Shared anonymous fixture corpus. Future engine tests serve these documents
 * from their isolated fixture transport; no public internet or private data.
 * The blocked target is a fixture-policy label, never a real network address. */
const wrap = (body: string, css = "") =>
  `<!doctype html><meta charset="utf-8"><title>Capture fixture</title><style>html,body{margin:0} ${css}</style>${body}`;

export const lazyPictureMarker = { x: 20, y: 440, width: 60, height: 30 };

export const pageCaptureFixtures = {
  long: {
    html: wrap(
      '<article><p style="position:absolute;top:20pt">First element here</p><p style="position:absolute;top:8980pt">Middle marker</p><p style="position:absolute;top:15980pt">Deep element there</p></article>',
      "article{height:20000pt}p{margin:0;font:12pt sans-serif}",
    ),
  },
  sticky: {
    html: wrap(
      "<header>Sticky heading</header><main>Article body</main>",
      "header{position:sticky;top:0;background:white}main{height:880pt}",
    ),
  },
  lazy: {
    html: wrap(
      '<main>Lazy picture <img loading="lazy" width="80" height="40" alt="Fixture picture" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2280%22 height=%2240%22%3E%3Crect width=%2280%22 height=%2240%22 fill=%22blue%22/%3E%3C/svg%3E"></main>',
      "main{height:400pt;padding-top:400pt}img{position:absolute;left:20pt;top:440pt;width:60pt;height:30pt}",
    ),
  },
  "full-height": {
    html: wrap(
      "<header>Opening hero</header><main>Following article</main>",
      "header{height:100vh}main{height:300pt}",
    ),
  },
  "cookie-wall": {
    html: wrap(
      '<main>Visible article</main><aside role="dialog" aria-label="Cookie consent">Accept cookies</aside>',
      "main{height:400pt}aside{position:fixed;inset:0;background:white}",
    ),
  },
  "blocked-frame": {
    html: wrap(
      '<main>Frame fixture</main><iframe title="Fixture blocked target" src="https://blocked.invalid/fixture"></iframe>',
    ),
  },
  "blocked-redirect": {
    redirect: "https://blocked.invalid/fixture",
  },
} as const;
export type PageCaptureFixtureName = keyof typeof pageCaptureFixtures;
export const captureFixtureUrl = (name: PageCaptureFixtureName) =>
  `https://capture-fixtures.example.org/${name}`;
