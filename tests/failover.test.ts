import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import register from "../server.ts";

const reserve = (providerId: string, model: string) => ({
  providerId, model, reasoningLevel: "low",
});

const text = { type: "text", text: "Доделай задачу", mentions: [] };
const attachment = { type: "localFile", path: "uploaded-file" };

function fixture(options: { builtInRetry?: boolean; rejectProvider?: string; managed?: ReturnType<typeof reserve>[] } = {}) {
  const db = new DatabaseSync(":memory:");
  const launches: Array<{ providerId: string; environment: unknown; input: unknown; pluginMetadata: unknown }> = [];
  const forwards: Array<{ method: string; input: unknown }> = [];
  const sends: Array<{ model: string; input: unknown[] }> = [];
  const handlers = new Map();
  let rpc: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {};
  let currentId = "r1";
  let model = "main";
  let currentInput: unknown[] = [text, attachment];
  let originPluginId: string | undefined;
  const requests: unknown[] = [];
  function setRequest() {
    requests.unshift({
      type: "client/turn/requested",
      seq: requests.length + 1,
      data: {
        requestId: currentId,
        originPluginId,
        execution: { model, permissionMode: "accept-edits" },
        input: currentInput,
      },
    });
  }
  setRequest();

  register({
    pluginId: "reserve-provider",
    onDispose() {},
    storage: {
      database: () => db,
      migrate: (database: DatabaseSync, statements: string[]) => statements.forEach((sql) => database.exec(sql)),
    },
    sdk: {
      plugins: {
        experimental_discoverRpc: async ({ pluginId }: { pluginId: string }) => {
          if (pluginId === "orchestrator") return options.managed ? [{ method: "reserve.route" }] : [];
          return options.builtInRetry ? [{ method: "decision.get" }] : [];
        },
        callRpc: async ({ method, input }: { method: string; input: unknown }) => {
          forwards.push({ method, input });
          if (method === "reserve.route") return { reserves: options.managed };
          if (method === "reserve.handoff") return { id: "thr_managed" };
          if (method === "reserve.status") return null;
          return { requestId: currentId, decision: { kind: "retry" } };
        },
      },
      threads: {
        get: async () => ({
          id: "thr_root", projectId: "project", environmentId: "env",
          providerId: "primary", status: "error", archivedAt: null, deletedAt: null,
          failedTurn: { turnRequestId: currentId, retryQueued: false },
        }),
        events: {
          list: async () => [
            { type: "client/turn/rejected", data: { requestId: currentId, message: "Quota exhausted" } },
            ...requests,
          ],
        },
        async send(args: (typeof sends)[number]) { sends.push(args); },
        async spawn(args: (typeof launches)[number]) {
          launches.push(args);
          if (args.providerId === options.rejectProvider) throw new Error("Unavailable");
          return { id: "thr_reserve" };
        },
      },
    },
    rpc: {
      register: (_contract: unknown, methods: typeof rpc) => { rpc = { ...rpc, ...methods }; },
      experimental_invalidate() {},
    },
    events: {
      on(name: string, handler: unknown) { handlers.set(name, handler); },
    },
  } as unknown as BbPluginApi);

  return {
    launches, sends, forwards,
    save: (reserves: ReturnType<typeof reserve>[]) => rpc.save({ threadId: "thr_root", reserves }),
    status: () => rpc.get({ threadId: "thr_root" }),
    fail: (inputAccepted = false) => handlers.get("turn.failed")({
      threadId: "thr_root", requestId: currentId, turnId: null, errorInfo: { category: "rate-limit" },
      inputAccepted, originPluginId, attemptNumber: 1,
    }),
    failLocalSend({ legacyMarker = false } = {}) {
      currentId = "r2";
      model = sends[0].model;
      currentInput = sends[0].input;
      if (legacyMarker) {
        const [marker, ...rest] = currentInput as [typeof text, ...unknown[]];
        assert.match(marker.text, /^BB fallback attempt \d+\./);
        currentInput = [{ ...marker, text: marker.text.replace(/^BB fallback attempt (\d+)/, "Резервная попытка BB $1") }, ...rest];
      }
      originPluginId = "reserve-provider";
      setRequest();
      return this.fail();
    },
    close: () => db.close(),
  };
}

test("continue with another model in the same thread, then hand off with the original input", async (t) => {
  const app = fixture();
  t.after(app.close);
  await app.save([reserve("primary", "second"), reserve("other", "third")]);
  await app.fail(true);
  assert.equal(app.sends.length, 1);
  assert.equal(app.sends[0].model, "second");
  assert.equal(app.sends[0].input.length, 1);
  assert.equal(app.launches.length, 0);

  await app.failLocalSend();
  assert.equal(app.sends.length, 1);
  assert.equal(app.launches[0].providerId, "other");
  assert.deepEqual(app.launches[0].environment, { type: "reuse", environmentId: "env" });
  assert.deepEqual((app.launches[0].input as unknown[]).slice(-2), [text, attachment]);
});

test("recover the original request when an existing Russian fallback attempt fails", async (t) => {
  const app = fixture();
  t.after(app.close);
  await app.save([reserve("primary", "second"), reserve("other", "third")]);
  await app.fail(true);
  await app.failLocalSend({ legacyMarker: true });

  assert.equal(app.sends.length, 1);
  assert.equal(app.launches[0].providerId, "other");
  assert.deepEqual((app.launches[0].input as unknown[]).slice(-2), [text, attachment]);
});

test("advance after startup rejection and pass only the remaining models to the continuation", async (t) => {
  const app = fixture({ rejectProvider: "offline" });
  t.after(app.close);
  const reserves = [reserve("offline", "a"), reserve("online", "b"), reserve("last", "c")];
  await app.save(reserves);
  await Promise.all([app.fail(), app.fail()]);
  assert.deepEqual(app.launches.map((launch) => launch.providerId), ["offline", "online"]);
  assert.deepEqual(app.launches[1].pluginMetadata, { reserves: [reserves[2]] });
  assert.match(JSON.stringify(await app.status()), /Unavailable/);
  await app.fail();
  assert.equal(app.launches.length, 2);
});

test("avoid duplicate execution while BB's provider retry owns the failure", async (t) => {
  const app = fixture({ builtInRetry: true });
  t.after(app.close);
  await app.save([reserve("backup", "model")]);
  await app.fail();
  assert.equal(app.launches.length, 0);
  assert.equal(app.sends.length, 0);
});

test("send managed failover to Orchestrator with the original input and remaining reserves", async (t) => {
  const next = reserve("backup", "model");
  const last = reserve("last", "other");
  const app = fixture({ managed: [next, last] });
  t.after(app.close);
  await app.fail();
  assert.equal(app.launches.length, 0);
  assert.deepEqual(app.forwards.map((entry) => entry.method), ["reserve.route", "reserve.status", "reserve.handoff"]);
  const input = app.forwards[2].input as { input: unknown[]; next: unknown; remaining: unknown };
  assert.deepEqual(input.input.slice(-2), [text, attachment]);
  assert.deepEqual(input.next, next);
  assert.deepEqual(input.remaining, [last]);
  assert.match(JSON.stringify(await app.status()), /thr_managed/);
});

test("report exhaustion of a managed assignment to Orchestrator", async (t) => {
  const app = fixture({ managed: [] });
  t.after(app.close);
  await app.fail();
  assert.equal(app.launches.length, 0);
  assert.equal((app.forwards.at(-1)?.input as { status: string }).status, "failed");
});
