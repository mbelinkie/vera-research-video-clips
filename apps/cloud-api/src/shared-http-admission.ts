// Shared mode only. Every listener must install this hook before routes or
// authentication. A request holds its lease until BOTH its connection is over
// and its handler has settled. How it ended does not matter: a cancelled page
// load or a server error is still finished work. Whether a database write
// landed is settled by the closed database fence, not guessed from a response.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  SharedProcessAdmission,
  WorkAdmission,
} from "../../../scripts/pilot-host/shared-process-admission.ts";

type RequestState = {
  lease?: WorkAdmission;
  handlerRunning: boolean;
  connectionOver: boolean;
};

const refused = () =>
  Object.assign(new Error("Shared maintenance admission refused."), {
    statusCode: 503,
    code: "shared_maintenance",
  });

export function installSharedHttpAdmission(
  app: FastifyInstance,
  lifetime: SharedProcessAdmission,
): void {
  const requests = new WeakMap<FastifyRequest, RequestState>();
  const finish = async (state: RequestState) => {
    if (!state.lease || !state.connectionOver || state.handlerRunning) return;
    const lease = state.lease;
    delete state.lease;
    // A failed durable release stops admission inside the lifetime itself.
    await lease.complete().catch(() => undefined);
  };
  app.addHook("onRequest", async (request, reply) => {
    const state: RequestState = {
      handlerRunning: false,
      connectionOver: false,
    };
    requests.set(request, state);
    // Emitted once, after a complete response and after a disconnect alike.
    reply.raw.once("close", () => {
      state.connectionOver = true;
      void finish(state);
    });
    try {
      state.lease = await lifetime.enter("http");
    } catch {
      throw refused();
    }
    if (state.connectionOver) {
      await finish(state);
      throw refused();
    }
  });
  // Fastify can send a reply before an async route handler returns, and a
  // handler keeps running after its client has gone.
  app.addHook("onRoute", (route) => {
    const handler = route.handler;
    route.handler = async function (request, reply) {
      const state = requests.get(request);
      // The client left before the handler began, and the lease with it.
      if (!state?.lease) throw refused();
      state.handlerRunning = true;
      try {
        return await handler.call(this, request, reply);
      } finally {
        state.handlerRunning = false;
        await finish(state);
      }
    };
  });
  app.addHook("onResponse", async (request) => {
    const state = requests.get(request);
    if (!state) return;
    state.connectionOver = true;
    await finish(state);
  });
}
