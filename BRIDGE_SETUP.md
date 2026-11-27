# Multica ↔ Muse Bridge Setup Guide

Unified Cloudflare Workers Free Plan bridge exposing:
- `/mcp/multica`: Remote MCP server (Streamable HTTP) for Muse Custom Connector (7 tools)
- `/mcp/muse`: Remote MCP server (Streamable HTTP) for Multica `Mika` & `Lead` via Workspace MCP (3 tools)
- `/mcp`: Admin/recovery/read MCP server inherited from MuseKnock for Gadget pairing & browser settings

---

## 1. Existing `museknock` Worker vs Fresh Deployment (Cutover & Rollback)

Because Cloudflare Durable Object SQLite storage is scoped by Worker script name:

- **Option A — Keep existing `museknock` Worker name (zero migration)**:
  If you already deployed `Code-Hex/MuseKnock` under `"name": "museknock"` and want to preserve existing Gadget pairings, registered Side Chats, queued deliveries, and circuit breaker state in-place, change `"name": "multica-muse-bridge"` back to `"name": "museknock"` in `wrangler.jsonc` before deploying.
- **Option B — Cut over to new `multica-muse-bridge` Worker (clean namespace)**:
  1. Deploy `multica-muse-bridge` (`npx wrangler deploy --minify`). Note that `keep_vars: true` applies only within the same Worker name and **will not copy secrets or DO state** from an old `museknock` Worker.
  2. Set all secrets on `multica-muse-bridge` (Section 3) and set `MULTICA_WORKSPACE_ID` in `wrangler.jsonc` `vars` (or via `wrangler deploy --var`).
  3. Complete Muse Gadget pairing and register the **`Multica Ops`** Side Chat via `https://multica-muse-bridge.<subdomain>.workers.dev/mcp` (Section 4).
  4. Wait for any in-flight messages in the old `museknock` Worker queue to drain (note: queued messages in the old DO do **not** migrate automatically during the cutover window).
  5. Switch Muse Custom Connectors and Multica Workspace MCP URLs to the new Worker URL and verify `/health` + one read/write test.
  6. Retire the old `museknock` Worker (`npx wrangler delete --name museknock`) once verified.
  - **Rollback**: If cutover verification fails before deleting the old Worker, simply point Muse Custom Connectors and Multica Workspace MCP back to the old `museknock` Worker URL (`https://museknock.<subdomain>.workers.dev/...`); old pairings and DO state remain intact until `wrangler delete`.

---

## 2. Cron & Circuit Breaker Configuration

- **Cron (`*/5 * * * *`)**: Preserved in `wrangler.jsonc` so upstream Bluesky / Discord `pollSources()` remains operational if configured (~288 req/day against Cloudflare Free Plan's 100,000 req/day quota; no-op when those source secrets are unset).
- **Circuit Breaker (`CIRCUIT_BREAKER`)**: Required for loop protection (`createCircuitBreaker` returns `undefined` when `CIRCUIT_BREAKER` is unset, which disables circuit breaking). `wrangler.jsonc` pre-populates a safe default in `vars`:
  `{"enabled":true,"maxAttempts":100,"maxAttemptsPerSource":50,"suppressReturns":true}`

---

## 3. Deploy & Configure Secrets / Vars

### Non-secret Vars (`wrangler.jsonc` `vars`)
Set these non-secret identifiers in `wrangler.jsonc` `vars` (already pre-populated with safe defaults except `MULTICA_WORKSPACE_ID`):
- `MULTICA_API_BASE_URL`: `https://api.multica.ai` (must use `https://`)
- `MULTICA_WORKSPACE_ID`: Target Multica Workspace UUID
- `CIRCUIT_BREAKER`: `{"enabled":true,"maxAttempts":100,"maxAttemptsPerSource":50,"suppressReturns":true}`

### Distinct Secrets (`npx wrangler secret put`)
Generate **distinct** random secrets (never reuse any token across roles):

```sh
openssl rand -hex 32    # CREDENTIAL_ENCRYPTION_KEY (64 hex chars - back up in password manager!)
openssl rand -base64 32 # MCP_ADMIN_TOKEN
openssl rand -base64 32 # MCP_MUSE_TO_MULTICA_TOKEN
openssl rand -base64 32 # MCP_MULTICA_TO_MUSE_TOKEN
```

Deploy and write secrets:

```sh
npm ci
npm run check
npm test
npx wrangler deploy --minify

npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY
npx wrangler secret put MCP_ADMIN_TOKEN
npx wrangler secret put MUSE_SDK_TOKEN
npx wrangler secret put MCP_MUSE_TO_MULTICA_TOKEN
npx wrangler secret put MCP_MULTICA_TO_MUSE_TOKEN
npx wrangler secret put MULTICA_PAT
```

Optional:
- `MCP_RECOVERY_TOKEN`: separate Bearer token if you want a dedicated recovery connector for `rearm_delivery_breaker`.
- `MULTICA_APP_URL`: e.g. `https://app.multica.ai` (used to build clickable issue links returned by `create_issue`).

---

## 4. Pair Muse Gadget & Bind `Multica Ops` Side Chat

1. In Muse **Settings → Connectors**, add an admin Custom Connector:
   - URL: `https://<your-worker>.workers.dev/mcp`
   - Auth: Bearer `MCP_ADMIN_TOKEN`
2. Open your dedicated **`Multica Ops`** Side Chat and ask Muse to call `create_browser_setup_link` with that side chat's `sessionId`.
3. Open the 10-minute one-time browser URL, verify the Worker domain, and sign in to mint encrypted Gadget credentials.
   - If browser login fails, run `npm run pair` (or `Pair MuseKnock.command`) on a Bluetooth-enabled Mac.

---

## 5. Connect Muse → Multica (`/mcp/multica`)

1. In Muse **Settings → Connectors**, add a Custom Connector:
   - URL: `https://<your-worker>.workers.dev/mcp/multica`
   - Auth: Bearer `MCP_MUSE_TO_MULTICA_TOKEN`
2. Exposed tools (7 whitelisted):
   - Read-only (5): `list_issues`, `get_issue`, `list_unread_inbox`, `list_workspace_catalog`, `check_execution_readiness`
   - Controlled write (2): `create_issue` (defaults to `backlog`; allows explicit `todo` when requested), `add_issue_comment`
3. **Write idempotency & retry guidance**: Both write tools enforce Durable Object idempotency (24h when `idempotency_key` is passed; 5-minute automatic payload-hash deduplication when omitted) and a 10 writes/minute rate limit. Always supply a stable `idempotency_key` before retrying a timed-out write request.

---

## 6. Connect Multica → Muse (`/mcp/muse`)

Register `/mcp/muse` as a **Workspace MCP Server** (credentials are stored write-only by Multica; avoid temp files via `--server-config-stdin`) and assign it **only** to `Mika` and `Lead`:

```sh
cat <<'EOF' | multica workspace mcp add muse-bridge --server-config-stdin
{
  "url": "https://<your-worker>.workers.dev/mcp/muse",
  "headers": {
    "Authorization": "Bearer <MCP_MULTICA_TO_MUSE_TOKEN>"
  }
}
EOF

multica workspace mcp list --output table
# Grant ONLY to Mika and Lead (not Engineer / Reviewer)
multica agent mcp add <MIKA_AGENT_ID> <SERVER_ID>
multica agent mcp add <LEAD_AGENT_ID> <SERVER_ID>
```

Exposed tools (3):
- `notify_muse_sidechat` (returns `status: "queued"` when accepted; asynchronous delivery runs via DO alarm)
- `get_muse_delivery_status` (checks final delivery status by `delivery_id`)
- `check_muse_bridge_health` (verifies Gadget pairing, active Side Chat, and circuit breaker configuration)

---

## 7. Live Multica API Smoke-Test Checklist (Post-Deploy)

1. Verify `GET https://<your-worker>.workers.dev/health` returns `200 {"ok":true,"service":"multica-muse-bridge"}`.
2. Call `/mcp/multica` with `MCP_MUSE_TO_MULTICA_TOKEN`:
   - `list_workspace_catalog` → verify Projects, Agents (`Mika`, `Lead`, `Engineer`, `Reviewer`), and Squads (`Website Team`) appear with zero secret fields.
   - `check_execution_readiness` → verify `Maple.local` online status and `Website Team` multi-runtime check match `multica runtime list --output json`.
   - `list_issues` & `get_issue` (`issue_id: "POLA-3"`) → verify `partial: false` and real thread/PR data.
   - `list_unread_inbox` → verify unread notifications parse `body`, `actor`, `issue_status`, and `comment_id` cleanly (note: PAT must be a human member PAT for `/api/inbox`).
3. Call `/mcp/muse` with `MCP_MULTICA_TO_MUSE_TOKEN`:
   - `check_muse_bridge_health` → verify `breaker_configured: true`, `gadget_paired: true`, `side_chat_bound: true`.
