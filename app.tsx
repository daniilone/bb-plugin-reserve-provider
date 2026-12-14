import { useEffect, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_ProviderModelPicker as ModelPicker,
  experimental_usePluginId,
  experimental_useProviders,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  useBbNavigate,
  useComposer,
  type ExperimentalThreadContextSegmentProps,
} from "@get-bb/plugin-sdk/app";
import { contract, type Selection } from "./contract.ts";

const popupId = "reserve-models";
const menuLabel = "Fallback models";
const buttonClass = "rounded-md px-2 py-1 text-xs hover:bg-accent focus-visible:outline-2 disabled:opacity-50";
const anchoredMenus = new Map<string, Set<() => boolean>>();
type ReserveRow = { id: number; selection: Selection | null };

function OpenMenu() {
  const { key } = useComposer();
  return <AnchoredMenu key={key} composerKey={key} />;
}

function AnchoredMenu({ composerKey }: { composerKey: string }) {
  const pluginId = experimental_usePluginId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const show = () => {
      if (!trigger.current?.getClientRects().length) return false;
      setOpen(true);
      return true;
    };
    const menus = anchoredMenus.get(composerKey) ?? new Set();
    menus.add(show);
    anchoredMenus.set(composerKey, menus);
    return () => {
      menus.delete(show);
      if (!menus.size) anchoredMenus.delete(composerKey);
    };
  }, [composerKey]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        ref={trigger}
        type="button"
        aria-label={menuLabel}
        title={menuLabel}
        className={`${buttonClass} grid size-8 shrink-0 place-items-center p-0 text-muted-foreground hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground`}
      >
        <Icon name="Layers" className="size-4" aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          data-bb-plugin-root=""
          data-bb-plugin={pluginId}
          aria-label={menuLabel}
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          className="z-50 max-h-[var(--radix-popover-content-available-height)] w-max max-w-[var(--radix-popover-content-available-width)] overflow-y-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-md"
        >
          <ModelMenu onSaved={() => setOpen(false)} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ModelMenu({ onSaved }: { onSaved: () => void }) {
  const composer = useComposer();
  if (composer.scope.kind !== "thread") return null;
  return <ThreadModelMenu key={composer.scope.threadId} {...composer.scope} onSaved={onSaved} />;
}

function ComposerPopup() {
  const composer = useComposer();
  return <ModelMenu onSaved={() => { composer.experimental_closePopup(); }} />;
}

function ThreadModelMenu({ threadId, projectId, environmentId, onSaved }: {
  threadId: string;
  projectId: string;
  environmentId: string | null;
  onSaved: () => void;
}) {
  const composer = useComposer();
  const { data, error: loadError } = experimental_useRpcQuery({ contract, method: "get", input: { threadId } });
  const save = experimental_useRpcMutation({ contract, method: "save" });
  const [draft, setDraft] = useState<ReserveRow[] | null>(null);
  const nextId = useRef(0);
  const [error, setError] = useState<string>();
  const reserves = draft ?? data?.reserves.map((selection, id) => ({ id, selection })) ?? [];
  const { providerId, model, reasoningLevel, serviceTier } = composer.selection ?? {};
  const primary = providerId && model
    ? { providerId, model, reasoningLevel: reasoningLevel ?? "default", serviceTier }
    : null;
  const routing = environmentId ? { kind: "environment" as const, environmentId } : { kind: "project" as const, projectId };

  async function saveReserves() {
    const selected = reserves.map((row) => row.selection).filter((value): value is Selection => value !== null);
    setError(undefined);
    try {
      await save.mutate({ threadId, reserves: selected });
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <div className="flex max-w-full flex-col gap-3 p-3">
      <div className="flex flex-col gap-1.5 pr-10">
        <span className="text-xs font-medium text-muted-foreground">Primary model</span>
        {primary ? (
          <ModelPicker
            value={primary}
            className="w-full justify-start text-left [&>svg:last-child]:ml-auto"
            allowProviderChange={false}
            routing={routing}
            onChange={(value) => {
              void composer.setSelection(value).catch((cause: unknown) => setError(String(cause)));
            }}
          />
        ) : <span className="text-xs text-muted-foreground">Loading model…</span>}
      </div>
      {loadError && !data ? <p role="alert">{loadError.message}</p> : (
        <div className="flex flex-col gap-2">
          {reserves.map(({ id, selection }, index) => (
            <div key={id} className="flex flex-col gap-1.5 border-t border-border pt-2">
              <span className="text-xs font-medium text-muted-foreground">Fallback model {index + 1}</span>
              <div className="flex items-center gap-2">
                {selection || primary ? (
                  <ModelPicker
                    value={selection ?? primary!}
                    className="min-w-0 flex-1 justify-start text-left [&>svg:last-child]:ml-auto"
                    mixed={selection === null}
                    routing={routing}
                    onChange={(value) => {
                      setDraft((current) => (current ?? reserves).map((row) =>
                        row.id === id ? { ...row, selection: value } : row));
                    }}
                  />
                ) : <span className="flex-1 text-xs text-muted-foreground">Loading model…</span>}
                <button
                  type="button"
                  aria-label={`Remove fallback model ${index + 1}`}
                  title="Remove"
                  className={`${buttonClass} grid size-8 shrink-0 place-items-center p-0 text-muted-foreground hover:text-foreground`}
                  disabled={save.isPending}
                  onClick={() => {
                    setDraft((current) => (current ?? reserves).filter((row) => row.id !== id));
                  }}
                >
                  <Icon name="X" className="size-4" aria-hidden />
                </button>
              </div>
            </div>
          ))}
          <button type="button"
            className={`${buttonClass} flex items-center justify-center gap-1.5 border border-dashed border-border`}
            disabled={!data || !primary || save.isPending} onClick={() => {
              nextId.current = Math.max(nextId.current, ...reserves.map((row) => row.id + 1));
              const id = nextId.current++;
              setDraft((current) => [...(current ?? reserves), { id, selection: null }]);
            }}>
            <Icon name="Plus" className="size-3.5" aria-hidden />
            Add model
          </button>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {draft && (
        <button type="button" className={`${buttonClass} self-end bg-accent`}
          disabled={save.isPending || draft.some((row) => row.selection === null)}
          onClick={() => void saveReserves()}>Save</button>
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
        {notice.failedProvider} · {notice.failedModel} is unavailable: {notice.reason}
      </span>
      <span className="block truncate">
        {notice.next
          ? `Switching to ${notice.next.providerId} · ${notice.next.model}`
          : "No fallback models left."}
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
          <p>{name(notice.failedProvider)} · {notice.failedModel} is unavailable: {notice.reason}</p>
          {notice.next
            ? <p>Switching to {name(notice.next.providerId)} · {notice.next.model}.</p>
            : <p>No fallback models left.</p>}
          {notice.launchError && <p>Launch failed: {notice.launchError}</p>}
          {notice.continuationId === threadId && <p>Work continued in this thread.</p>}
          {notice.continuationId && notice.continuationId !== threadId && (
            <a className="underline" href={navigate.experimental_threadHref(notice.continuationId)}>
              Open continuation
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
      id: "reserve-models", label: menuLabel,
      run: ({ composer }) => {
        const menus = anchoredMenus.get(composer.key);
        // The same draft can be visible in several panes; don't open a different pane's menu.
        if (menus?.size === 1 && [...menus][0]?.()) return;
        composer.experimental_openPopup(popupId);
      },
    }],
    experimental_popups: [{ id: popupId, label: menuLabel, component: ComposerPopup }],
  });
  app.slots.experimental_threadContextSegment({
    id: "handoffs", title: "Model switches", group: "reserve-provider",
    useVisible: ({ threadId }) => Boolean(useStatus(threadId)?.notices.length),
    summary: StatusSummary,
    details: StatusDetails,
  });
});
