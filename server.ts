import { setTimeout as delay } from "node:timers/promises";
import { defineRpcContract, type BbPluginApi, type PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { chainSchema, contract, noticeSchema, selectionSchema, threadTag, type Selection } from "./contract.ts";
import { failureReason, handoffInput, sameRoute } from "./handoff.ts";

const retryDecision = z.object({
  requestId: z.string(),
  decision: z.object({ kind: z.enum(["retry", "decline"]) }),
}).nullable();

const orchestratorId = "orchestrator";
const startupContract = defineRpcContract({
  "orchestrator.startup_report": {
    input: z.object({
      threadId: z.string().min(1).max(128),
      switches: z.array(z.object({ failed: selectionSchema, next: selectionSchema, reason: z.string().max(1000) })),
    }),
    output: z.null(),
  },
  "orchestrator.startup": {
    input: z.object({ code: z.string().nullable(), status: z.number().nullable() }),
    output: z.object({ retry: z.boolean() }),
  },
});
const startupCodes = new Set([
  "provider_unavailable", "provider_not_found", "provider_model_unavailable",
  "model_unavailable", "model_catalog_unavailable", "provider_bridge_unavailable",
  "provider_installation_unavailable", "unknown_provider", "unknown_model", "rate_limit",
]);
const managedRouteSchema = z.object({ reserves: chainSchema }).nullable();
const managedTargetSchema = z.object({ id: z.string() });

const storedChain = z.object({ reserves: chainSchema });
const nonProviderFailures = new Set(["policy", "sandbox", "active-turn-not-steerable", "thread-rollback-failed"]);
const localHandoffMarker = /^BB fallback attempt (\d+)\./;
const legacyLocalHandoffMarker = /^Резервная попытка BB (\d+)\./;

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [`
    CREATE TABLE handoffs (
      id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      notice TEXT NOT NULL,
      remaining TEXT NOT NULL,
      UNIQUE(thread_id, request_id, position)
    )
  `, `CREATE TABLE chains (thread_id TEXT PRIMARY KEY, reserves TEXT NOT NULL)`]);
  const list = db.prepare("SELECT id, notice FROM handoffs WHERE thread_id = ? ORDER BY id DESC LIMIT 100");
  const insert = db.prepare("INSERT OR IGNORE INTO handoffs(thread_id, request_id, position, notice, remaining) VALUES (?, ?, ?, ?, ?)");
  const update = db.prepare("UPDATE handoffs SET notice = ? WHERE id = ?");
  const getRemaining = db.prepare("SELECT request_id, remaining FROM handoffs WHERE id = ? AND thread_id = ?");
  const remove = db.prepare("DELETE FROM handoffs WHERE thread_id = ?");
  const getChain = db.prepare("SELECT reserves FROM chains WHERE thread_id = ?");
  const saveChain = db.prepare("INSERT INTO chains VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET reserves = excluded.reserves");
  const removeChain = db.prepare("DELETE FROM chains WHERE thread_id = ?");
  const running = new Set<string>();
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());

  async function reservesFor(threadId: string): Promise<Selection[]> {
    const configured = getChain.get(threadId) as { reserves: string } | undefined;
    if (configured) return chainSchema.parse(JSON.parse(configured.reserves));
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.originPluginId !== bb.pluginId) return [];
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId });
    const seed = storedChain.safeParse(metadata);
    return seed.success ? seed.data.reserves : [];
  }

  bb.rpc.register(contract, {
    async get({ threadId }) {
      return {
        reserves: await reservesFor(threadId),
        notices: (list.all(threadId) as { id: number; notice: string }[])
          .map(({ id, notice }) => noticeSchema.parse({ ...JSON.parse(notice), id })),
      };
    },
    async save({ threadId, reserves }) {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.deletedAt !== null) throw new Error("Thread has been deleted");
      saveChain.run(threadId, JSON.stringify(reserves));
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      return reserves;
    },
  });

  function verifyOrchestrator(caller: { kind: "client" } | { kind: "plugin"; pluginId: string }) {
    if (caller.kind !== "plugin" || caller.pluginId !== orchestratorId) throw new Error("Orchestrator only");
  }

  bb.rpc.register(startupContract, {
    async "orchestrator.startup_report"({ threadId, switches }, { experimental_caller: caller }) {
      verifyOrchestrator(caller);
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.originPluginId !== orchestratorId || thread.deletedAt !== null) throw new Error("Expected an Orchestrator thread");
      for (const [index, entry] of switches.entries()) {
        insert.run(threadId, "orchestrator-startup", index, JSON.stringify({
          failedProvider: entry.failed.providerId, failedModel: entry.failed.model, reason: entry.reason,
          next: entry.next, continuationId: threadId, launchError: null,
        }), "[]");
      }
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      return null;
    },
    "orchestrator.startup"({ code, status }, { experimental_caller: caller }) {
      verifyOrchestrator(caller);
      return { retry: (code !== null && startupCodes.has(code)) ||
        (status !== null && [401, 402, 429].includes(status)) };
    },
  }, { experimental_discoverable: true });

  async function managedRoute(threadId: string) {
    const methods = await bb.sdk.plugins.experimental_discoverRpc({ pluginId: orchestratorId });
    if (!methods.some((entry) => entry.method === "reserve.route")) return null;
    return bb.sdk.plugins.callRpc({
      pluginId: orchestratorId, method: "reserve.route", input: { threadId },
      outputSchema: managedRouteSchema, signal: lifetime.signal,
    });
  }

  async function retryOwnsFailure(event: PluginTurnFailedEvent): Promise<boolean> {
    const methods = await bb.sdk.plugins.experimental_discoverRpc({ pluginId: "provider-retry" });
    if (!methods.some((method) => method.method === "decision.get")) return false;

    const deadline = Date.now() + 60_000;
    do {
      const decision = await bb.sdk.plugins.callRpc({
        pluginId: "provider-retry",
        method: "decision.get",
        input: { threadId: event.threadId },
        outputSchema: retryDecision,
        signal: lifetime.signal,
      });
      if (decision?.requestId === event.requestId) return decision.decision.kind === "retry";

      const thread = await bb.sdk.threads.get({ threadId: event.threadId });
      if (thread.failedTurn?.turnRequestId !== event.requestId || thread.failedTurn.retryQueued) return true;
      await delay(350, undefined, { signal: lifetime.signal });
    } while (Date.now() < deadline);
    return false;
  }

  async function failover(event: PluginTurnFailedEvent) {
    const { threadId, requestId, turnId, errorInfo, inputAccepted } = event;
    const original = await bb.sdk.threads.get({ threadId });
    if (original.status !== "error" || original.archivedAt !== null || original.deletedAt !== null ||
        original.failedTurn?.turnRequestId !== requestId) return;
    const managed = await managedRoute(threadId);
    if (!managed && errorInfo && nonProviderFailures.has(errorInfo.category)) return;
    let reserves = managed?.reserves ?? await reservesFor(threadId);
    const isCurrentFailure = (thread: typeof original) =>
      thread.status === "error" && thread.archivedAt === null && thread.deletedAt === null &&
      thread.failedTurn?.turnRequestId === requestId;

    if (!isCurrentFailure(original)) return;
    if (!managed && !reserves.length && original.originPluginId !== bb.pluginId &&
        event.originPluginId !== bb.pluginId && event.attemptNumber === 1) return;

    const events = await bb.sdk.threads.events.list({
      threadId,
      order: "desc",
      types: ["client/turn/requested", "client/turn/rejected", "turn/completed", "item/completed"],
    });
    async function findRequest(id: string) {
      for (let page = events; page.length > 0;) {
        const match = page.find((item) => item.type === "client/turn/requested" && item.data.requestId === id);
        if (match?.type === "client/turn/requested") return match;
        if (page.length < 100) return;
        page = await bb.sdk.threads.events.list({
          threadId, order: "desc", beforeSeq: page[page.length - 1].seq, types: ["client/turn/requested"],
        });
      }
    }
    const request = await findRequest(requestId);
    if (!request) {
      if (managed && !await retryOwnsFailure(event)) {
        await bb.sdk.plugins.callRpc({
          pluginId: orchestratorId, method: "reserve.status",
          input: {
            threadId, requestId, status: "failed", failedProvider: original.providerId,
            failedModel: (await bb.sdk.threads.defaultExecutionOptions({ threadId }))?.model ?? "default",
            reason: "BB could not recover the failed request.",
          },
          outputSchema: z.null(), signal: lifetime.signal,
        });
      }
      return;
    }

    async function originalRequest(current: NonNullable<typeof request>) {
      return current.data.retryOfRequestId ? await findRequest(current.data.retryOfRequestId) ?? current : current;
    }

    function localHandoff(current: NonNullable<typeof request>) {
      if (current.data.originPluginId !== bb.pluginId) return;
      for (const block of current.data.input) {
        if (block.type !== "text" || block.visibility !== "agent-only") continue;
        const id = (localHandoffMarker.exec(block.text) ?? legacyLocalHandoffMarker.exec(block.text))?.[1];
        if (id) return getRemaining.get(id, threadId) as { request_id: string; remaining: string } | undefined;
      }
    }

    let taskRequest = await originalRequest(request);
    const localAttempt = localHandoff(taskRequest);
    if (localAttempt) {
      reserves = chainSchema.parse(JSON.parse(localAttempt.remaining));
      for (let handoff = localAttempt; handoff;) {
        const previous = await findRequest(handoff.request_id);
        if (!previous || previous.seq >= taskRequest.seq) break;
        taskRequest = await originalRequest(previous);
        const earlier = localHandoff(taskRequest);
        if (!earlier) break;
        handoff = earlier;
      }
    }
    const execution = request.data.execution;
    const failed = {
      providerId: original.providerId,
      model: execution?.model ?? (await bb.sdk.threads.defaultExecutionOptions({ threadId }))?.model ?? "default",
      reasoningLevel: execution?.reasoningLevel ?? "default",
      serviceTier: execution?.serviceTier,
    };
    const reason = failureReason(events, requestId, turnId, errorInfo?.category ?? null);
    const details = { threadId, requestId, failedProvider: failed.providerId, failedModel: failed.model, reason };
    async function publish(status: "retrying" | "switching" | "failed", next?: Selection, detail = details.reason) {
      if (!managed) return;
      await bb.sdk.plugins.callRpc({
        pluginId: orchestratorId, method: "reserve.status",
        input: { ...details, reason: detail, status, ...(next ? { next } : {}) },
        outputSchema: z.null(), signal: lifetime.signal,
      });
    }
    if (original.failedTurn?.retryQueued || ((managed || reserves.length) && await retryOwnsFailure(event))) {
      await publish("retrying");
      return;
    }
    if (errorInfo && nonProviderFailures.has(errorInfo.category)) {
      await publish("failed");
      return;
    }
    const candidates = reserves.filter((candidate, index) =>
      !sameRoute(candidate, failed) && !reserves.slice(0, index).some((earlier) => sameRoute(candidate, earlier)));
    if (!managed && !candidates.length && original.originPluginId !== bb.pluginId && !localAttempt && !reserves.length) return;

    const input = handoffInput(threadId, taskRequest, events, inputAccepted || Boolean(localAttempt), reason);
    let lastLaunchError: string | null = null;
    for (const [position, next] of [...candidates, null].entries()) {
      lifetime.signal.throwIfAborted();
      const thread = await bb.sdk.threads.get({ threadId });
      if (!isCurrentFailure(thread) || thread.failedTurn?.retryQueued) return;
      const notice = {
        failedProvider: failed.providerId,
        failedModel: failed.model,
        reason,
        next,
        continuationId: null as string | null,
        launchError: null as string | null,
      };
      const remaining = candidates.slice(position + 1);
      const row = insert.run(threadId, requestId, position, JSON.stringify(notice), JSON.stringify(remaining));
      if (!row.changes) return;
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      if (!next) {
        await publish("failed", undefined, lastLaunchError ? `${reason} Last reserve: ${lastLaunchError}`.slice(0, 1000) : reason);
        return;
      }
      await publish("switching", next);

      try {
        const permissionMode = execution?.permissionMode ??
          (await bb.sdk.threads.defaultExecutionOptions({ threadId }))?.permissionMode;
        if (permissionMode === "readonly") {
          throw new Error("BB does not support starting a fallback in read-only mode");
        }
        const mode = permissionMode === "workspace-write" ? "accept-edits" : permissionMode ?? "accept-edits";
        if (next.providerId === thread.providerId) {
          const { providerId: _, ...modelOptions } = next;
          await bb.sdk.threads.send({
            threadId,
            mode: "start",
            ...modelOptions,
            permissionMode: mode,
            input: [
              {
                type: "text", visibility: "agent-only", mentions: [],
                text: `BB fallback attempt ${row.lastInsertRowid}. Continue the interrupted work.`,
              },
              ...(!inputAccepted
                ? (localAttempt ? request.data.input.slice(1) : taskRequest.data.input)
                    .map((block) => ({ ...block, visibility: "agent-only" as const }))
                : []),
            ],
          });
          notice.continuationId = threadId;
        } else if (managed) {
          const continuation = await bb.sdk.plugins.callRpc({
            pluginId: orchestratorId, method: "reserve.handoff",
            input: { ...details, next, remaining, input, permissionMode: mode },
            outputSchema: managedTargetSchema, signal: lifetime.signal,
          });
          notice.continuationId = continuation.id;
        } else {
          const continuation = await bb.sdk.threads.spawn({
            projectId: thread.projectId,
            environment: thread.environmentId
              ? { type: "reuse", environmentId: thread.environmentId }
              : { type: "project-default" },
            ...next,
            parentThreadId: threadId,
            parentNotifications: "off",
            title: `Continuation: ${thread.title ?? thread.titleFallback ?? next.model}`.slice(0, 200),
            pluginMetadata: { reserves: remaining },
            permissionMode: mode,
            input,
          });
          notice.continuationId = continuation.id;
        }
      } catch (error) {
        notice.launchError = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
        lastLaunchError = notice.launchError;
      }
      update.run(JSON.stringify(notice), row.lastInsertRowid);
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      if (notice.continuationId) return;
    }
  }

  bb.events.on("turn.failed", async (event) => {
    if (running.has(event.requestId)) return;
    running.add(event.requestId);
    try {
      await failover(event);
    } catch (error) {
      if (!lifetime.signal.aborted) throw error;
    } finally {
      running.delete(event.requestId);
    }
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    remove.run(thread.id);
    removeChain.run(thread.id);
  });
}
