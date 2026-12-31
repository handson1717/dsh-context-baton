# dsh-context-baton (Memory Baton · Long-term Memory Handoff for DSH)

🌐 [简体中文](README.md) · **[English](README.en.md)**

> Built exclusively for **DeepSeek Harness (DSH)**. Distributed through DSH-native channels (DSH plugin marketplace / GitHub Releases `.tgz` / local `.tgz` / DSH custom plugin index). Not published to the public npm registry.

**Built to solve local models' short context windows: automatically opens a new session and recalls memory.**

Never lose the thread when context fills up. Before the model runs out of room, it writes what matters into **plain Markdown notes you can actually read and edit**, then seals the old session and starts a fresh one that reads those notes and picks up where you left off. It probes real loaded context windows from **Basalt / LM Studio**, lets the AI decide what deserves remembering, and injects **zero extra prompts** by default.

**Up in 3 steps**:
1. **Flip the switch**: click the **Memory** pill at the bottom-left of the chat input bar. It binds to a default memory folder automatically, or pick your own from the adjacent folder capsule.
2. **Just chat**: the plugin watches the real remaining token budget in the background without injecting prompts, and writes important context to your memory folder as you approach the limit.
3. **Auto relay**: set "After threshold" to **Full auto handoff** and it seals the old session, opens a new session, and resumes from memory automatically (or hit **Hand off now** anytime manually).

- **Zero prompt clutter by default**: injects nothing into system prompts, ignores every session where the switch is off, and uses **zero model calls** for water-level monitoring.
- **Reads real loaded windows, not DSH display values**: queries **Basalt / LM Studio** directly for the actual loaded context length and includes KV-cache tokens in usage math, so triggers fire at the right moment.
- **AI decides what matters**: no rigid form templates. Handles pricing commitments in customer-service work and preferences/shared memories in companion chats alike. Supports archiving original images, isolated per-session snapshots in a shared folder, and automatic inheritance of host model credentials (keys never leave the host process).

Summaries call standard OpenAI-compatible `/v1/chat/completions` endpoints. Compatible with **Basalt** and **LM Studio** (also works with Ollama, llama.cpp, or any OpenAI-compatible cloud endpoint). Verified host version: DSH `0.4.0-rc.1`.

## Key Features

- **Native-style pill toggle, zero screen clutter**:
  - Adds a compact **Memory** pill to `conversation.input.left` (same height as native toolbar pills), next to a **Folder ▾** capsule once enabled.
  - Folder capsule opens a clean, high-contrast picker popover (portal-rendered on `body` so it never gets clipped or crushed by skins): switch folders in one click, or click **"Choose folder from computer…"** to open the OS native folder picker dialog (no confusing jargon).
  - **Built-in default memory folder**: on startup it automatically creates **`记忆文件夹（默认创建）`** under `~/.dsh/dsh-context-baton/` (parent folder configurable in settings). Turning the switch on without picking a folder binds straight to this default folder; deleted folders are never silently recreated from stale caches.
  - Manual actions (flush now, handoff, read memory) live under a collapsible section in the popover. All CSS classes use the `.dmm-` prefix for isolation.
- **Zero prompt injection & strict opt-in**: never registers `system-prompt/assemble` and never edits chat messages. Only sessions with the switch turned on are monitored. The `agent/pre-step` guard only intercepts two cases: ① sessions already sealed after handoff (preventing old and new sessions from double-replying to customers), and ② protected sessions whose remaining context has dropped into the critical danger zone (see "Pre-request safety gate" below). Everything else calls `next()` untouched.
- **Accurate remaining-token water level**:
  - **Used tokens**: follows DSH's official formula `inputTokens + cacheReadTokens + cacheWriteTokens`, avoiding underestimation when Basalt's KV cache hits and `inputTokens` only counts uncached input.
  - **Window size fallback chain (no fake fallback)**: `manual override` → live backend probe (LM Studio `/api/v0/models` `loaded_context_length`; Basalt `/v1/models` `context_length` or unauthenticated `/health` `max_context`; llama.cpp `/props`) → DSH `request/context` `contextWindow` → historical window replay from local events. If none can be found, it reports "real window unknown" and **pauses auto-flush** instead of guessing.
  - **Trigger**: `contextWindow - usedTokens <= minRemainingTokens` (default safety margin `16384`, configurable) plus a minimum new-content guard (default ≥4 events or ≥1500 tokens).
  - **Pre-request safety gate (`agent/pre-step`)**: checks remaining budget in pure memory before the model is called (zero token overhead, zero model calls in normal operation). Below threshold, it flushes memory first: in `auto` mode it performs the 4-step handoff and rejects the old session's over-budget step; in `confirm` / `off` mode it flushes once and rests ("latch") to avoid repeated summaries, and when remaining budget falls below the critical line (40% of threshold, capped at 6,144 tokens — e.g. 6,144 for a 16K threshold), it performs one final emergency flush and returns `{ kind: 'reject' }` so the oversized request is **never sent to the backend**. A **"⚠ Protected & paused"** badge appears next to the pill prompting manual handoff instead of hitting `400 CONTEXT_WINDOW_EXCEEDED`. Manual flush/handoff and `auto` mode are never blocked by the latch.
  - **No PowerShell or external processes**: desktop popups via PowerShell are deliberately omitted to avoid antivirus "hidden PowerShell execution" alerts. Feedback stays inside the UI: a brief green **"✓ Just saved"** badge beside the folder capsule and a "Last saved" timestamp in the popover.
  - **When it checks**: at `turn/end` plus configurable async `step/end` checks (guards against context spikes from large tool outputs in a single turn). All flushes run asynchronously in a serialized queue with per-directory write locks and never block your chat.
- **Credential inheritance without leakage**:
  - Leave summary `baseURL` / `model` empty to follow the current session's model (or DSH's default model route).
  - Leave API Key empty to inherit the matching provider's `headers` or `apiKeyEnv` inside the host process via DSH `credentials` / environment variables. **Keys never appear in frontend responses, plugin logs, or UI echoes.** Manually entered keys are stored locally and never echoed back.
- **AI-curated memory (not rigid templates)**: gives the model handoff principles ("amnesia-proof handover": name concrete entities, keep numbers and promises verbatim, separate *completed irreversible external actions* from *waiting for reply* and *next steps*, strip small talk, don't invent identity) and lets the AI choose headings and structure. Style presets: `auto` / `task` / `companion` / `custom` with custom prompt rules.
- **Image double-safety**: copies original images into `<memoryDir>/images/` and appends their absolute paths to the snapshot footer. With vision enabled, tries a multimodal summary first and automatically retries text-only if the model rejects images. Even when the main model is text-only and DSH blocks image input, image archiving and path indexing still work.
- **Two write modes**:
  - `snapshot` (default): rolling revision of `HANDOFF.md` (merges previous snapshot + new transcript so long-term facts and personas aren't washed out) plus archived `logs/` (configurable retention). On summary failure it **never overwrites the previous snapshot and never advances the cursor**, writing an emergency raw log under `logs/*_emergency_*.md` that gets folded in on the next successful flush.
  - `append`: append-only `summary.md` (never rewrites old entries); on failure saves a raw backup and advances the cursor to prevent retry loops.
- **Multi-session folder policies**: `separate` (single session uses `HANDOFF.md`; multiple sessions write `HANDOFF_<shortId>.md` with an `INDEX.md`) or `sharedSection` (one shared `HANDOFF.md` where each session updates only its own marked block under per-directory mutex locks).
- **Resume & handoff**:
  - **Read memory manually**: click "读取记忆" (Read memory) in the popover to deliver a read instruction into the current session.
  - **One-click handoff**: click "一键交接" (Hand off now) and confirm once.
  - **Auto handoff** (`handoffMode: 'auto'`, default `'confirm'` flushes and reminds only) runs 4 strict steps: **① Final flush (aborts on real failure without sealing) → ② Seal old session (`handedOff` + step rejection) → ③ Create new session inheriting workspace/cwd/model/preset → ④ Deliver resume prompt to wake the new session**.
  - **Anti-loop & anti-repeat**: new sessions must exceed minimum handoff interval (default 10 min) and new-event count (default 10) before auto-handoff can trigger again; summary rules require tracking already-completed external actions so messages are never sent twice.

## Where Data Lives (Self-contained, never pollutes DSH config)

- Settings & binding state: `~/.dsh/storages/dsh-context-baton/` (`settings.json`, `state.json`)
- Plugin log: `plugin.log` in the same directory (viewable in Settings → Long-term Memory Management)
- Memory files: by default in `~/.dsh/dsh-context-baton/记忆文件夹（默认创建）` (follows the `~/.dsh` convention used by other DSH memory plugins and leaves your system Documents folder alone). You can switch to any folder via the picker or settings.

## Installation (DSH-only, no public npm package)

This plugin is packaged as a standard DSH bundle (`dsh-context-baton-0.1.0.tgz`, pure native ESM, zero runtime dependencies, no build scripts):

1. **Install from `.tgz` (universal, recommended)**:
   - Copy this direct package URL (or [click to download](https://github.com/handson1717/dsh-context-baton/releases/download/v0.1.0/dsh-context-baton-0.1.0.tgz) the `.tgz` file to your computer):
     ```text
     https://github.com/handson1717/dsh-context-baton/releases/download/v0.1.0/dsh-context-baton-0.1.0.tgz
     ```
   - In DSH, go to **Settings → Plugins → Add plugin** and paste the URL above to install (or pick the downloaded `.tgz` file directly).
   - CLI equivalent: `dsh plugin --profile desktop add -w "https://github.com/handson1717/dsh-context-baton/releases/download/v0.1.0/dsh-context-baton-0.1.0.tgz"`.
2. **Install via DSH official Custom Plugin Index (with a browsable store page)**:
   - The author hosts the code in any **HTTPS Git repository** (GitHub, Gitee, etc.), generates `index.json` with `scripts/make-index.mjs`, and hosts it at a direct HTTPS URL.
   - Users enable **Custom Plugin Index** in DSH under **Settings → Plugins → Experimental**, add that `index.json` URL under the **Discover** tab, and can search, install, and update with one click.

For local development, `scripts/install.ps1` links the folder offline via a `junction` and registers it in `dsh.profile.bundles` without running pnpm or editing the root `cordis.patch.yml`. Roll back anytime with `scripts/uninstall.ps1`.

## Security Notes

- All control endpoints live under `/api/dsh-context-baton/*` with `auth: 'required'`, so DSH's host server enforces signed login cookies and Host/Origin checks before dispatching. The plugin adds loopback, same-origin, and `Sec-Fetch-Site` checks on top.
- The `_test` route is only registered when the process is explicitly started with environment variable `DMM_TEST_HOOKS=1`; it does not exist in normal installs.
- A built-in **"📋 复制反馈信息" (Copy feedback info)** button in settings copies version, non-sensitive settings, and the last 40 log lines to your clipboard for bug reports, automatically redacting API keys and your Windows username.

## Developer Self-Test

```bash
node --test test/*.test.js
```

All unit and simulated-host end-to-end tests run completely offline — no live inference server needed and no real DSH configuration touched.
