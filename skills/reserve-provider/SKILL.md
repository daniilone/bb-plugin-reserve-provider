---
name: reserve-provider
description: Configure and diagnose per-thread fallback models in BB IDE.
---

# Fallback Models

In an existing thread, click the stacked-layers icon beside the composer to open **Fallback models**. The same action is available in the composer's plus menu. The primary model is listed first; click **Add model** to add fallbacks below it in order, then save.

On provider failure, the plugin switches to the next configured model. Same-provider continuations use the current thread. A different provider gets a linked thread with the request and attachments, recent history, and remaining reserves. The original thread's context row shows the failure and the continuation link. If Provider Retry has queued a retry, it owns that attempt.

Use `bb plugin logs reserve-provider` to diagnose handler errors. Use `bb plugin rpc call reserve-provider get --input-file <path> --json` with a file containing `{"threadId":"<id>"}` to inspect a thread's saved reserves and handoff notices.
