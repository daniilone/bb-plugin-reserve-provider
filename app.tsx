import { useState, type KeyboardEvent } from "react";
import {
  definePluginApp,
  experimental_ProviderModelPicker as ModelPicker,
  experimental_useProviders,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  useBbNavigate,
  useComposer,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { contract, type Selection } from "./contract.ts";

const popupId = "reserve-models";
const buttonClass = "rounded-md px-2 py-1 text-xs hover:bg-accent focus-visible:outline-2 disabled:opacity-50";

function OpenMenu() {
  const composer = useComposer();
  return (
    <button type="button" className={buttonClass} onClick={() => composer.experimental_openPopup(popupId)}>
      Резервные модели
    </button>
  );
}

function ModelMenu() {
  const composer = useComposer();
  if (composer.scope.kind !== "thread") return null;
  return <ThreadModelMenu key={composer.scope.threadId} {...composer.scope} />;
}

function ThreadModelMenu({ threadId, projectId, environmentId }: {
  threadId: string;
  projectId: string;
  environmentId: string | null;
}) {
  const composer = useComposer();
  const { data, error: loadError } = experimental_useRpcQuery({ contract, method: "get", input: { threadId } });
  const save = experimental_useRpcMutation({ contract, method: "save" });
  const [draft, setDraft] = useState<(Selection | null)[] | null>(null);
  const [tab, setTab] = useState(0);
  const [error, setError] = useState<string>();
  const reserves = draft ?? data?.reserves ?? [];
  const { providerId, model, reasoningLevel, serviceTier } = composer.selection ?? {};
  const primary = providerId && model
    ? { providerId, model, reasoningLevel: reasoningLevel ?? "default", serviceTier }
    : null;
  const selection = tab === 0 ? primary : reserves[tab - 1] ?? null;
  const pickerValue = selection ?? primary;

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const size = reserves.length + 1;
    const next = { ArrowLeft: (index + size - 1) % size, ArrowRight: (index + 1) % size, Home: 0, End: size - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setTab(next);
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  async function saveReserves() {
    const selected = reserves.filter((value): value is Selection => value !== null);
    setError(undefined);
    try {
      await save.mutate({ threadId, reserves: selected });
      composer.experimental_closePopup();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <div className="flex w-80 max-w-full flex-col gap-3 p-3">
      <div className="flex min-w-0 items-center gap-1">
        <div className="flex gap-1 overflow-x-auto" role="tablist" aria-label="Очередь моделей">
          {Array.from({ length: reserves.length + 1 }, (_, index) => (
            <button key={index} type="button" role="tab" tabIndex={tab === index ? 0 : -1}
              aria-selected={tab === index} aria-label={index === 0 ? "1. Основная модель" : `${index + 1}. Резервная модель`}
              className={`${buttonClass} ${tab === index ? "bg-accent font-semibold" : "text-muted-foreground"}`}
              onKeyDown={(event) => onTabKey(event, index)}
              onClick={() => setTab(index)}>
              {index + 1}
            </button>
          ))}
        </div>
        <button type="button" aria-label="Добавить резервную модель" className={buttonClass}
          disabled={!data || save.isPending} onClick={() => {
            setDraft([...reserves, null]);
            setTab(reserves.length + 1);
          }}>+</button>
      </div>
      {loadError && !data ? <p role="alert">{loadError.message}</p> : (
        <div role="tabpanel" aria-label={tab === 0 ? "Основная модель" : `Резервная модель ${tab + 1}`}
          className="flex items-center justify-between gap-2">
          {pickerValue ? (
            <ModelPicker
              key={tab}
              value={pickerValue}
              mixed={selection === null}
              allowProviderChange={tab !== 0}
              routing={environmentId ? { kind: "environment", environmentId } : { kind: "project", projectId }}
              onChange={(value) => {
                if (tab === 0) {
                  void composer.setSelection(value).catch((cause: unknown) => setError(String(cause)));
                } else {
                  setDraft(reserves.map((reserve, index) => index === tab - 1 ? value : reserve));
                }
              }}
            />
          ) : <span className="text-xs text-muted-foreground">Загрузка модели…</span>}
          {tab > 0 && (
            <button type="button" className={buttonClass} disabled={save.isPending} onClick={() => {
              setDraft(reserves.filter((_, index) => index !== tab - 1));
              setTab(tab - 1);
            }}>Удалить</button>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {draft && (
        <button type="button" className={`${buttonClass} self-end bg-accent`}
          disabled={save.isPending || draft.some((value) => value === null)}
          onClick={() => void saveReserves()}>Сохранить</button>
      )}
    </div>
  );
}

function useStatus(threadId: string) {
  return experimental_useRpcQuery({ contract, method: "get", input: { threadId } }).data;
}

function StatusSummary({ threadId, onToggle, isExpanded, toggleRef }: ExperimentalThreadContextSegmentProps) {
  const status = useStatus(threadId);
  const notice = status?.notices[0];
  if (!notice) return null;
  return (
    <button type="button" ref={toggleRef} onClick={onToggle} aria-expanded={isExpanded}
      className={`${buttonClass} min-w-0 text-left`}>
      <span className="block truncate" title={notice.reason}>
        {notice.failedProvider} · {notice.failedModel} недоступна. Причина: {notice.reason}
      </span>
      <span className="block truncate">
        {notice.next
          ? `Переключение на ${notice.next.providerId} · ${notice.next.model}`
          : "Доступные резервные модели закончились."}
      </span>
    </button>
  );
}

function StatusDetails({ threadId }: ExperimentalThreadContextSegmentProps) {
  const status = useStatus(threadId);
  const navigate = useBbNavigate();
  const { providers } = experimental_useProviders();
  const name = (id: string) => providers.find((provider) => provider.id === id)?.displayName ?? id;

  return (
    <div className="flex max-h-64 flex-col gap-2 overflow-y-auto p-2 text-xs" aria-live="polite">
      {status?.notices.map((notice) => (
        <div className="rounded-md border p-2" key={notice.id}>
          <p>Провайдер {name(notice.failedProvider)}, модель {notice.failedModel} недоступна. Причина: {notice.reason}</p>
          {notice.next
            ? <p>Переключение на {name(notice.next.providerId)}, {notice.next.model}.</p>
            : <p>Доступные резервные модели закончились.</p>}
          {notice.launchError && <p>Ошибка запуска: {notice.launchError}</p>}
          {notice.continuationId === threadId && <p>Работа продолжена в этом треде.</p>}
          {notice.continuationId && notice.continuationId !== threadId && (
            <a className="underline" href={navigate.experimental_threadHref(notice.continuationId)}>
              Открыть продолжение
            </a>
          )}
        </div>
      ))}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "reserve-models",
    scopes: ["thread"],
    actions: [{ id: "configure", component: OpenMenu }],
    plusMenu: [{
      id: "reserve-models", label: "Резервные модели",
      run: ({ composer }) => { composer.experimental_openPopup(popupId); },
    }],
    experimental_popups: [{ id: popupId, label: "Резервные модели", component: ModelMenu }],
  });
  app.slots.experimental_threadContextSegment({
    id: "handoffs", title: "Переключения моделей", group: "reserve-provider",
    useVisible: ({ threadId }) => Boolean(useStatus(threadId)?.notices.length),
    summary: StatusSummary,
    details: StatusDetails,
  });
});
