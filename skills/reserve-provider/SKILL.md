---
name: reserve-provider
description: Configure and diagnose per-thread reserve models in BB IDE.
---

# Reserve provider

In an existing thread, open **Резервные модели** beside the composer or in its plus menu. Tab 1 shows the primary model. Use the plus button to add reserves in order, then save.

On provider failure, the plugin switches to the next configured model. Same-provider continuations use the current thread. A different provider gets a linked thread with the request and attachments, recent history, and remaining reserves. The original thread's context row shows the failure and the continuation link. If Provider Retry has queued a retry, it owns that attempt.

Use `bb plugin logs reserve-provider` to diagnose handler errors. Use `bb plugin rpc call reserve-provider get --input-file <path> --json` with a file containing `{"threadId":"<id>"}` to inspect a thread's saved reserves and handoff notices.
