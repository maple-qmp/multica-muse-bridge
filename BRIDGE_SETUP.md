# Multica ↔ Muse Unified Bridge Setup (Cloudflare Workers Free Plan)

This Worker extends the `Code-Hex/MuseKnock` SQLite Durable Object baseline with bidirectional, least-privilege MCP endpoints connecting **Meta Muse** and **Multica**.

## Endpoints & Auth Isolation

| Route | Caller | Bearer Secret | Capabilities |
| --- | --- | --- | --- |
| `GET /health` | Public liveness | None | `{ ok: true, service: "multica-muse-bridge" }` |
| `POST /mcp/multica` | Muse Custom Connector | `MCP_MUSE_TO_MULTICA_TOKEN` | 7 allowlisted tools (`list_issues`, `get_issue`, `list_unread_inbox`, `list_workspace_catalog`, `check_execution_readiness`, `create_issue`, `add_issue_comment`) |
| `POST /mcp/muse` | Multica Workspace MCP (`Mika`, `Lead`, and `Runner` for daily digest only) | `MCP_MULTICA_TO_MUSE_TOKEN` | 3 allowlisted tools (`notify_muse_sidechat`, `check_muse_bridge_health`, `get_muse_delivery_status`) |
| `GET/POST /admin/*` | Human operator only | `ADMIN_RECOVERY_TOKEN` | `/admin/status`, `/admin/breaker/rearm`, `/admin/setup-link`, `/admin/settings-link` |
| `POST /mcp` | Legacy MuseKnock admin/read/recovery | `MCP_ADMIN_TOKEN` / `MCP_TOKEN` / `MCP_RECOVERY_TOKEN` | Upstream MuseKnock management tools |

> All configured secrets must be **distinct** — colliding tokens across roles or with `MULTICA_PAT` cause bearer-protected routes to fail closed with `503`.

## Cloudflare Workers Free Plan Notes

- Uses a single **SQLite-backed Durable Object** (`Inbox`) within the Cloudflare Workers Free Plan (100k requests/day, 30s DO CPU limit).
- The `*/5 * * * *` polling Cron is **intentionally disabled** in `wrangler.jsonc` (Bluesky/Discord polling no longer runs in production, avoiding 288 daily DO wakeups; DO alarm delivery for `/mcp/muse` and inbound webhooks is unaffected).
- `wrangler.jsonc` enables `CIRCUIT_BREAKER` by default with a **24-hour rolling quota** (`maxAttempts: 100`, `maxAttemptsPerSource: 50`, `windowSeconds: 86400`, `suppressReturns: true`).
  - **Windowed attempt budget:** When `windowSeconds` is configured, the window starts lazily on the first delivery attempt (`windowStartedAt`) and resets automatically once `windowSeconds` have elapsed (with no in-flight `'sending'` delivery), incrementing `generation` and clearing per-source counts. Every delivery attempt within the window decrements the budget regardless of whether it succeeds, retries, or fails, preserving loop protection while supporting long-running daily digests and notifications. Omitting `windowSeconds` retains legacy cumulative mode (manual `rearm` only).
  - **Existing DO upgrade & config changes:** On deploy with `windowSeconds` added, an existing Durable Object automatically migrates `delivery_breaker` columns and adopts the configured window without requiring manual `rearm` (starting the window timer if budget was already partially or fully used). Changes to `maxAttempts`, `maxAttemptsPerSource`, or an already-configured `windowSeconds` take effect on the next automatic window rollover or manual `POST /admin/breaker/rearm` (with matching `expected_generation`).

## Deployment Steps (Phase 2)

> For local development with `wrangler dev`, copy `.dev.vars.bridge.example` to `.dev.vars` and fill in separate random values for every token.

1. **Configure Cloudflare Secrets** (generate separate high-entropy random values for each token):
   ```sh
   npx wrangler secret put MULTICA_PAT
   npx wrangler secret put MULTICA_WORKSPACE_ID
   npx wrangler secret put MUSE_SDK_TOKEN
   npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY      # 64 hex chars (32 bytes)
   npx wrangler secret put MCP_MUSE_TO_MULTICA_TOKEN
   npx wrangler secret put MCP_MULTICA_TO_MUSE_TOKEN
   npx wrangler secret put ADMIN_RECOVERY_TOKEN
   npx wrangler secret put MCP_ADMIN_TOKEN
   ```

2. **Deploy Worker**:
   ```sh
   npm run deploy
   ```

3. **Pair Muse Gadget & Bind `Multica Ops` Side Chat (Human Browser Only)**:
   ```sh
   # Issue a 10-minute one-use browser pairing link for your Multica Ops side chat session ID
   curl -X POST "https://<worker-url>/admin/setup-link" \
     -H "Authorization: Bearer ${ADMIN_RECOVERY_TOKEN}" \
     -H "Content-Type: application/json" \
     -d '{"session_id":"<MULTICA_OPS_SIDE_CHAT_SESSION_ID>"}'

   # Or issue a settings link later to manage/select side chats
   curl -X POST "https://<worker-url>/admin/settings-link" \
     -H "Authorization: Bearer ${ADMIN_RECOVERY_TOKEN}"
   ```

4. **Connect Muse → Multica (`/mcp/multica`)**:
   - In Muse **Settings → Connectors**, add a Custom Connector pointing to `https://<worker-url>/mcp/multica` with Bearer token `MCP_MUSE_TO_MULTICA_TOKEN`.

5. **Connect Multica → Muse (`/mcp/muse`)**:
   - Register a Workspace MCP Server (`write-only` secret) pointing to `https://<worker-url>/mcp/muse` with Bearer token `MCP_MULTICA_TO_MUSE_TOKEN`.
   - Authorize **only** `Mika`, `Lead`, and `Runner` (daily digest only; never `Engineer` or `Reviewer`).

6. **Manual Circuit Breaker Recovery (Human Only)**:
   - With the default `windowSeconds: 86400`, a tripped circuit breaker (`maxAttemptsPerSource: 50` for `multica` or global `maxAttempts: 100`) automatically resets 24 hours after the first attempt in the window.
   - If you want to recover immediately without waiting for the 24-hour window to expire (or if `windowSeconds` is omitted for cumulative mode), inspect `generation` via `/admin/status` and run `POST /admin/breaker/rearm` with the matching `expected_generation` (which also applies any updated `CIRCUIT_BREAKER` limits right away).
   ```sh
   # 1. Inspect current generation
   curl "https://<worker-url>/admin/status" \
     -H "Authorization: Bearer ${ADMIN_RECOVERY_TOKEN}"

   # 2. Rearm with exact expected_generation (resets budgets and applies updated CIRCUIT_BREAKER config)
   curl -X POST "https://<worker-url>/admin/breaker/rearm" \
     -H "Authorization: Bearer ${ADMIN_RECOVERY_TOKEN}" \
     -H "Content-Type: application/json" \
     -d '{"expected_generation":1}'
   ```
