import { expect, test, vi } from "vitest";
import {
  searchImport,
  freezeImport,
  submitImport,
  checkImport,
  verifyImportReceipt,
  definitiveImportRefusal,
} from "./research-import-data.ts";
import { ResearchRequestError } from "./research-library-data.ts";
import {
  actorId,
  targetProjectId,
  originId,
  id,
  makePage,
  makeRow,
  makeReceipt,
} from "./research-import-test-fixtures.ts";

const selection = [{ originProjectId: originId, itemId: id(10), version: 1 }];
const body = freezeImport(selection, id(77));
const signal = new AbortController().signal;
test("validates target, origin, visibility and late cancelled reads", async () => {
  const request = vi
    .fn()
    .mockImplementation(async () => Response.json(makePage()));
  const scope = { request, actorId, targetProjectId };
  expect((await searchImport(scope, {}, signal)).results).toHaveLength(1);
  expect(request.mock.calls[0]![0]).toContain(
    `/api/projects/${targetProjectId}/library/import-search?`,
  );
  request.mockImplementation(async () =>
    Response.json(makePage([makeRow()], { targetProjectId: id(88) })),
  );
  await expect(searchImport(scope, {}, signal)).rejects.toThrow("scope");
  const row = makeRow();
  request.mockImplementation(async () =>
    Response.json(makePage([{ ...row, item: { ...row.item, hidden: true } }])),
  );
  await expect(searchImport(scope, {}, signal)).rejects.toThrow("scope");
  const controller = new AbortController();
  request.mockImplementation(async () => {
    controller.abort();
    return Response.json(makePage());
  });
  await expect(
    searchImport(scope, {}, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
});
test("frozen operation and strict receipt scope/coverage; status unknown never means rolled back", async () => {
  const request = vi
    .fn()
    .mockImplementation(async () => Response.json(makeReceipt(body)));
  const scope = { request, actorId, targetProjectId };
  expect(Object.isFrozen(body.items[0])).toBe(true);
  expect(await submitImport(scope, body)).toEqual(makeReceipt(body));
  expect(request.mock.calls[0]![1].body).toBe(JSON.stringify(body));
  expect(() =>
    verifyImportReceipt(scope, body, {
      ...makeReceipt(body),
      importedBy: id(100),
    }),
  ).toThrow();
  expect(() =>
    verifyImportReceipt(
      scope,
      body,
      makeReceipt(
        freezeImport([{ ...selection[0]!, version: 2 }], body.operationId),
      ),
    ),
  ).toThrow();
  request.mockImplementation(async () => Response.json({ status: "unknown" }));
  expect(await checkImport(scope, body, signal)).toBeUndefined();
  expect(request.mock.calls[1]![0]).toContain(body.operationId);
  request.mockImplementation(async () =>
    Response.json({ status: "committed", receipt: makeReceipt(body) }),
  );
  expect(await checkImport(scope, body, signal)).toEqual(makeReceipt(body));
  expect(
    definitiveImportRefusal(
      new ResearchRequestError(409, "busy", "project_busy"),
    ),
  ).toBe(false);
  expect(
    definitiveImportRefusal(
      new ResearchRequestError(400, "bad", "invalid_request"),
    ),
  ).toBe(true);
  expect(
    definitiveImportRefusal(
      new ResearchRequestError(500, "lost", "internal_error"),
    ),
  ).toBe(false);
  expect(
    definitiveImportRefusal(
      new ResearchRequestError(429, "Quota refused", "project_write_limit"),
    ),
  ).toBe(true);
  // Do not infer a definitive refusal from an unstructured proxy response.
  expect(definitiveImportRefusal(new ResearchRequestError(429, "busy"))).toBe(
    false,
  );
});
