# Fallback Models for BB IDE

The plugin stores an ordered list of fallback models for each thread and automatically continues an interrupted request when BB reports a failure.

## Usage

1. Open a thread and click the stacked-layers icon next to the composer to open **Fallback models**. The same action is available in the composer's **+** menu.
2. The primary model is listed first. Click **Add model** to append a fallback, then select its provider, model, and options in BB's model picker.
3. Click **Save**. Fallbacks are tried in list order. The plugin does not impose a separate limit on their number.

When a model fails, the plugin shows the reason and the selected fallback above the composer. If the fallback uses the same provider, work continues in the current thread. If it uses a different provider, the plugin starts a linked thread and shows an **Open continuation** link in the original thread. The linked thread receives the original request and attachments, recent history, and remaining fallbacks. If the original thread has a working environment, the continuation uses it too. The full history is available in the original thread.

The plugin uses BB's model picker. The primary model stays on the thread's current provider.

The plugin handles failures that BB records as request errors. If **Provider Retry** has already scheduled a retry, the plugin lets it finish and applies a fallback on the next failure with no retry scheduled. To use fallbacks immediately for those errors, disable **Provider Retry** in BB settings. Manual stops and policy or sandbox errors do not trigger fallbacks. In read-only mode, the plugin preserves the restriction and stops the handoff because the SDK cannot pass that mode when launching it.

## Install from source

Requires BB 0.52 with Plugin SDK 0.6.255 or a compatible version.

```sh
npm ci
bb plugin install .
```

Development checks:

```sh
npm run typecheck
npm test
bb plugin build
```
