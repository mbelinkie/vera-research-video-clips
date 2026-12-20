// Shared mode only. Every listener must install this hook before routes or
// authentication. A transport abort is not evidence that application work
// or a PostgreSQL write finished.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  SharedProcessAdmission,
  WorkAdmission,
} from "../../../scripts/pilot-host/shared-process-admission.ts";

type RequestState = {
  lease?: WorkAdmission;
  uncertain: boolean;
  handlerRunning: boolean;
  responseFinished: boolean;
};

export function installSharedHttpAdmission(
  app: FastifyInstance,
  lifetime: SharedProcessAdmission,
): void {
  const requests = new WeakMap<FastifyRequest, RequestState>();
  const uncertain = (state: RequestState) => {
    state.uncertain = true;
    state.lease?.uncertain();
  };
  const finish = async (state: RequestState) => {
    if (
      state.lease &&
      state.responseFinished &&
      !state.handlerRunning &&
      !state.uncertain
    ) {
      const lease = state.lease;
      delete state.lease;
      await lease.complete();
    }
  };
  app.addHook("onRequest", async (request, reply) => {
    const state: RequestState = {
      uncertain: false,
      handlerRunning: false,
      responseFinished: false,
    };
    requests.set(request, state);
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) uncertain(state);
    });
    try {
      state.lease = await lifetime.enter("http");
      if (state.uncertain) {
        state.lease.uncertain();
        throw new Error("Shared request interrupted during admission");
      }
    } catch {
      throw Object.assign(new Error("Shared maintenance admission refused."), {
        statusCode: 503,
        code: "shared_maintenance",
      });
    }
  });
  app.addHook("onRequestAbort", async (request) => {
    const state = requests.get(request);
    if (state) uncertain(state);
  });
  app.addHook("onTimeout", async (request) => {
    const state = requests.get(request);
    if (state) uncertain(state);
  });
  // Fastify can send a reply before an async route handler returns. Hold the
  // lease through BOTH the handler and the actual response, not only onSend.
  app.addHook("onRoute", (route) => {
    const handler = route.handler;
    route.handler = async function (request, reply) {
      const state = requests.get(request);
      if (!state?.lease) throw new Error("Missing shared HTTP admission");
      state.handlerRunning = true;
      try {
        return await handler.call(this, request, reply);
      } finally {
        state.handlerRunning = false;
        await finish(state);
      }
    };
  });
  app.addHook("onResponse", async (request, reply) => {
    const state = requests.get(request);
    if (!state?.lease) return;
    if (!reply.raw.writableFinished || reply.statusCode >= 500) {
      // A server failure may represent an unknown commit. Do not treat
      // delivery of an error response as a durable outcome receipt.
      uncertain(state);
      return;
    }
    state.responseFinished = true;
    await finish(state);
  });
}
