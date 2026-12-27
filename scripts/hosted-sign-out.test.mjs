import assert from "node:assert/strict";
import test from "node:test";
import {
  confirmsPendingSignOut,
  requestHostedSignOut,
} from "../apps/web/src/hosted-sign-out.ts";

// Model the live clip/capture and the existing failAccount quarantine boundary.
function attempt(request) {
  let active = true;
  let live = ["unsaved clip edit", "unsaved capture"];
  let retained = [];
  let redirect;
  const discardDrafts = () => {
    retained = [];
    live = [];
  };
  const failAccount = (_reason, _at, keepDraft = true) => {
    if (keepDraft) retained = live;
    else discardDrafts();
    live = [];
    active = false;
  };
  return {
    run: () =>
      requestHostedSignOut({
        request,
        isCurrent: () => active,
        loseSession: failAccount,
        failAccount,
        discardDrafts,
        confirmed: (url) => {
          redirect = url;
          active = false;
        },
      }),
    state: () => ({ live, retained, redirect }),
    retire: () => {
      active = false;
    },
  };
}

for (const [name, request] of [
  [
    "offline",
    async (onUnavailable) => {
      onUnavailable("unavailable");
      throw new TypeError("Failed to fetch");
    },
  ],
  [
    "gateway",
    async (onUnavailable) => {
      onUnavailable("unavailable");
      return new Response("Bad gateway", { status: 502 });
    },
  ],
  [
    "server error",
    async () => Response.json({ error: "unavailable" }, { status: 503 }),
  ],
  ["missing confirmation", async () => Response.json({})],
  ["empty logout URL", async () => Response.json({ logoutUrl: "" })],
  ["non-string logout URL", async () => Response.json({ logoutUrl: 42 })],
  [
    "error with logout URL",
    async () => Response.json({ logoutUrl: "/signed-out" }, { status: 503 }),
  ],
  ["malformed response", async () => new Response("Not JSON")],
  [
    "expired credential",
    async (onUnavailable) => {
      onUnavailable("expired");
      return Response.json({}, { status: 401 });
    },
  ],
]) {
  test(`967 ${name}: failed logout quarantines both drafts without redirecting`, async () => {
    const f = attempt(request);
    await f.run();
    assert.deepEqual(f.state(), {
      live: [],
      retained: ["unsaved clip edit", "unsaved capture"],
      redirect: undefined,
    });
  });
}

test("967 confirmed sign-out discards both drafts and redirects", async () => {
  const f = attempt(async () => Response.json({ logoutUrl: "/signed-out" }));
  await f.run();
  assert.deepEqual(f.state(), {
    live: [],
    retained: [],
    redirect: "/signed-out",
  });
});

test("967 a fresh signed-out reply confirms only a pending logout", () => {
  for (const pending of [false, true]) {
    for (const authenticated of [false, true]) {
      assert.equal(
        confirmsPendingSignOut(pending, { authenticated }),
        pending === true && authenticated === false,
      );
    }
  }
});

for (const result of ["success", "unavailable", "rejected"]) {
  test(`967 stale logout ${result} cannot discard or quarantine the current draft`, async () => {
    let release;
    const ready = new Promise((resolve) => {
      release = resolve;
    });
    const f = attempt(async (onUnavailable) => {
      await ready;
      if (result === "unavailable") onUnavailable("unavailable");
      if (result === "rejected") throw new TypeError("Failed to fetch");
      return Response.json({ logoutUrl: "/signed-out" });
    });
    const running = f.run();
    f.retire();
    release();
    await running;
    assert.deepEqual(f.state(), {
      live: ["unsaved clip edit", "unsaved capture"],
      retained: [],
      redirect: undefined,
    });
  });
}
