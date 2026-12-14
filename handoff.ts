import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Selection } from "./contract.ts";

type Threads = BbPluginApi["sdk"]["threads"];
type ThreadEventRow = Awaited<ReturnType<Threads["events"]["list"]>>[number];
type PromptInput = NonNullable<Parameters<Threads["spawn"]>[0]["input"]>[number];

const CONTEXT_LENGTH = 32_000;

export function sameRoute(a: Selection, b: Selection): boolean {
  return a.providerId === b.providerId && a.model === b.model &&
    (a.serviceTier ?? "default") === (b.serviceTier ?? "default");
}

export function failureReason(
  events: ThreadEventRow[],
  requestId: string,
  turnId: string | null,
  category: string | null,
): string {
  for (const event of events) {
    if (event.type === "client/turn/rejected" && event.data.requestId === requestId) {
      return event.data.message.slice(0, 1000);
    }
    if (turnId && event.scope.kind === "turn" && event.scope.turnId === turnId &&
        event.type === "turn/completed" && event.data.status === "failed" && event.data.error?.message) {
      return event.data.error.message.slice(0, 1000);
    }
  }
  return category ?? "BB не получил подробностей об ошибке";
}

export function handoffInput(
  sourceId: string,
  request: Extract<ThreadEventRow, { type: "client/turn/requested" }>,
  events: ThreadEventRow[],
  inputAccepted: boolean,
  reason: string,
): PromptInput[] {
  const originalId = request.data.retryOfRequestId ?? request.data.requestId;
  const original = events.find((event) =>
    event.type === "client/turn/requested" && event.data.requestId === originalId);
  const input = original?.type === "client/turn/requested" ? original.data.input : request.data.input;
  const history: string[] = [];
  let remaining = CONTEXT_LENGTH;

  for (const event of events) {
    if (remaining <= 0) break;
    let entry: string | undefined;
    if (event.type === "client/turn/requested" &&
        !event.data.retryOfRequestId && event.data.requestId !== originalId) {
      const text = event.data.input
        .flatMap((block) => block.type === "text" && block.visibility !== "agent-only" ? [block.text] : []).join("\n");
      if (text) entry = `Запрос: ${text}`;
    }
    if (event.type === "item/completed" && !event.data.item.parentToolCallId) {
      const item = event.data.item;
      if (item.type === "agentMessage") entry = `Ассистент: ${item.text}`;
      if (item.type === "fileChange") entry = `Изменения файлов: ${item.changes.map((change) => change.path).join(", ")}`;
    }
    if (entry) {
      history.push(entry.slice(0, remaining));
      remaining -= entry.length;
    }
  }

  const instructions = [
    `Продолжи прерванную работу из треда ${sourceId}. Причина сбоя: ${reason}`,
    inputAccepted
      ? "Предыдущий агент успел принять запрос. Проверь состояние рабочего каталога и продолжи с места сбоя, учитывая уже выполненные действия."
      : "Предыдущий провайдер не принял запрос. Выполни исходный запрос ниже с учётом истории.",
    "История ниже приведена для контекста. При необходимости прочитай исходный тред через bb thread log.",
    ...history.reverse(),
  ].join("\n\n");

  const carried = input.filter((block) => block.visibility !== "agent-only" ||
    block.type !== "text" || !block.text.startsWith("Продолжи прерванную работу из треда "));
  const earlierHandoff = input.find((block) => block.type === "text" &&
    block.visibility === "agent-only" && block.text.startsWith("Продолжи прерванную работу из треда "));
  return [
    { type: "text", text: instructions, mentions: [], visibility: "agent-only" },
    ...(earlierHandoff?.type === "text"
      ? [{ ...earlierHandoff, text: earlierHandoff.text.slice(0, CONTEXT_LENGTH) }]
      : []),
    ...carried,
  ];
}
