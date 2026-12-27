// Shared mode only. Every listener must install this hook before routes or
// authentication. A disconnect or an error status says nothing about whether
// application work is still running, so neither one decides anything here: the
// request keeps its lease until its own work has ended, then gives it back.
// Work that never ends keeps the lease, and the drain refuses.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {
  SharedProcessAdmission,
  WorkAdmission,
} from "../../../scripts/pilot-host/shared-process-admission.ts";

type RequestState = {
  exempt?: boolean;
  lease?: WorkAdmission;
  handlerRunning: boolean;
  /** The handler's promise settled, it threw, or a reply was given. */
  workEnded: boolean;
  /** The response was delivered, or the client is gone. */
  transportEnded: boolean;
};

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown> | null | undefined)?.then ===
  "function";

/** Fastify's reply thenable can stay pending after a response is cut off.
 * Settle the wait for transport so the handler itself can finish. */
function settleReplyOnClose(reply: FastifyReply) {
  const then = reply.then.bind(reply);
  const { raw } = reply;
  reply.then = (fulfilled, rejected) => {
    const delivery = new Promise<void>((resolve, reject) => {
      const finish = () => {
        raw.off("close", finish);
        resolve();
      };
      if (raw.destroyed) return finish();
      raw.once("close", finish);
      then(finish, (error) => {
        raw.off("close", finish);
        reject(error);
      });
    });
    void delivery.then(fulfilled, rejected);
  };
}

export async function enterSharedHttp(lifetime: SharedProcessAdmission) {
  try {
    return await lifetime.enter("http");
  } catch {
    throw Object.assign(new Error("Shared maintenance admission refused."), {
      statusCode: 503,
      code: "shared_maintenance",
    });
  }
}

export function installSharedHttpAdmission(
  app: FastifyInstance,
  lifetime: SharedProcessAdmission,
  /** Only for page files or handlers that acquire their own lease. */
  exempt: (request: FastifyRequest) => boolean = () => false,
): void {
  const requests = new WeakMap<FastifyRequest, RequestState>();
  const finish = async (state: RequestState) => {
    if (
      state.lease &&
      state.transportEnded &&
      state.workEnded &&
      !state.handlerRunning
    ) {
      const lease = state.lease;
      delete state.lease;
      // A lease that cannot be released stops the process admission itself.
      await lease.complete();
    }
  };
  app.addHook("onRequest", async (request, reply) => {
    const state: RequestState = {
      handlerRunning: false,
      workEnded: false,
      transportEnded: false,
    };
    requests.set(request, state);
    if (exempt(request)) {
      state.exempt = true;
      return;
    }
    // Someone who left during an earlier hook: `close` has been and gone, so a
    // lease taken now could never be given back (#890).
    if (request.raw.destroyed || reply.raw.destroyed)
      throw Object.assign(new Error("The client disconnected."), {
        statusCode: 400,
        code: "client_disconnected",
      });
    settleReplyOnClose(reply);
    // Fastify runs no onResponse hook for a client that left early.
    reply.raw.once("close", () => {
      state.transportEnded = true;
      // A handler that ends the raw response itself never reaches onSend.
      if (reply.raw.writableEnded) state.workEnded = true;
      void finish(state).catch(() => undefined);
    });
    state.lease = await enterSharedHttp(lifetime);
  });
  // Every onRequest hook has ended here. Fastify would wait forever for the body
  // of a client that has already left, so refuse the request instead. This must
  // stay synchronous: the body parser starts listening before anything else runs.
  app.addHook("preParsing", (request, _reply, payload, done) => {
    if (requests.get(request)?.transportEnded || request.raw.destroyed)
      done(
        Object.assign(new Error("The client disconnected."), {
          statusCode: 400,
          code: "client_disconnected",
        }),
      );
    else done(null, payload);
  });
  // Fastify can send a reply before an async route handler returns. Hold the
  // lease through BOTH the handler and the actual response, not only onSend.
  app.addHook("onRoute", (route) => {
    const handler = route.handler;
    // Not async: Fastify answers a promise that resolves with nothing by sending
    // an empty reply. The static website's handler returns nothing and replies
    // later from a callback, so its result must pass through untouched.
    route.handler = function (request, reply) {
      const state = requests.get(request);
      if (state?.exempt) return handler.call(this, request, reply);
      if (!state?.lease) throw new Error("Missing shared HTTP admission");
      // A failed handler has ended too. An unknown COMMIT is settled later:
      // the drain closes the pool, then the database fence ends any leftover
      // backend, before a backup or a promotion reads anything.
      const ended = () => {
        state.handlerRunning = false;
        state.workEnded = true;
        return finish(state);
      };
      state.handlerRunning = true;
      let result: unknown;
      try {
        result = handler.call(this, request, reply);
      } catch (error) {
        void ended().catch(() => undefined);
        throw error;
      }
      // The reply is itself thenable, but it only follows the connection.
      if (result !== reply && isPromiseLike(result))
        return (async () => {
          try {
            return await result;
          } finally {
            await ended();
          }
        })();
      // Returning without a promise proves nothing about callbacks still at
      // work, even if the client has left. Only the reply, seen by onSend, does.
      state.handlerRunning = false;
      void finish(state).catch(() => undefined);
      return result;
    };
  });
  // Also reached when a hook or the body parser refuses the request, after
  // which the handler can never start.
  app.addHook("onSend", async (request) => {
    const state = requests.get(request);
    if (!state) return;
    state.workEnded = true;
    await finish(state);
  });
  app.addHook("onResponse", async (request) => {
    const state = requests.get(request);
    if (!state) return;
    state.transportEnded = true;
    await finish(state);
  });
}
