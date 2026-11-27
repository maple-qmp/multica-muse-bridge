# Multica ↔ Muse Bridge Setup Guide

Unified Cloudflare Workers Free Plan bridge exposing:
- `/mcp/multica`: Remote MCP server (Streamable HTTP) for Muse Custom Connector
- `/mcp/muse`: Remote MCP server (Streamable HTTP) for Multica `Mika` & `Lead` (via Workspace MCP)
- `/mcp`: Admin/recovery/read MCP server inherited from MuseKnock for Gadget pairing & browser settings

## 1. Prerequisites

1. A Cloudflare account (Workers Free Plan supports SQLite-backed Durable Objects with 100k requests/day and 30s DO CPU limit).
2. A Muse Gadget SDK token (`MUSE_SDK_TOKEN`) from [gadgets.muse.ai/settings/sdk-tokens](https://gadgets.muse.ai/settings/sdk-tokens) (personal, non-commercial use).
3. A dedicated Muse Side Chat (recommended name: **`Multica Ops`**) to receive Multica notifications without polluting your Main Chat.
4. A Multica Personal Access Token (`MULTICA_PAT`) and your Workspace UUID (`MULTICA_WORKSPACE_ID`).

## 2. Generate Separate Secrets

Generate **distinct** random secrets (never reuse any token across roles):

```sh
openssl rand -hex 32   # CREDENTIAL_ENCRYPTION_KEY (64 hex chars - back up in password manager!)
openssl rand -base64 32 # MCP_ADMIN_TOKEN
openssl rand -base64 32 # MCP_MUSE_TO_MULTICA_TOKEN
openssl rand -base64 32 # MCP_MULTICA_TO_MUSE_TOKEN
```

Optional:
- `MCP_RECOVERY_TOKEN`: separate token if you want a dedicated recovery connector for `rearm_delivery_breaker`.
- `CIRCUIT_BREAKER`: defaults to `{"enabled":true,"maxAttempts":100,"maxAttemptsPerSource":50,"suppressReturns":true}` when configured.

## 3. Deploy to Cloudflare Workers

```sh
npm ci
npm run check
npm test
npx wrangler deploy --minify
```

Set the required secrets in Cloudflare:

```sh
npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY
npx wrangler secret put MCP_ADMIN_TOKEN
npx wrangler secret put MUSE_SDK_TOKEN
npx wrangler secret put MCP_MUSE_TO_MULTICA_TOKEN
npx wrangler secret put MCP_MULTICA_TO_MUSE_TOKEN
npx wrangler secret put MULTICA_PAT
npx wrangler secret put MULTICA_WORKSPACE_ID
npx wrangler secret put MULTICA_API_BASE_URL   # e.g. https://api.multica.ai
npx wrangler secret put CIRCUIT_BREAKER        # {"enabled":true,"maxAttempts":100,"maxAttemptsPerSource":50,"suppressReturns":true}
```

## 4. Pair Muse Gadget & Bind `Multica Ops` Side Chat

1. In Muse **Settings → Connectors**, add an admin Custom Connector:
   - URL: `https://<your-worker>.workers.dev/mcp`
   - Auth: Bearer `MCP_ADMIN_TOKEN`
2. Open your dedicated **`Multica Ops`** Side Chat and ask Muse to call `create_browser_setup_link` with that side chat's `sessionId`.
3. Open the 10-minute one-time browser URL, verify the Worker domain, and sign in to mint encrypted Gadget credentials.
   - If browser login fails, run `npm run pair` (or `Pair MuseKnock.command`) on a Bluetooth-enabled Mac.

## 5. Connect Muse → Multica (`/mcp/multica`)

1. In Muse **Settings → Connectors**, add a Custom Connector:
   - URL: `https://<your-worker>.workers.dev/mcp/multica`
   - Auth: Bearer `MCP_MUSE_TO_MULTICA_TOKEN`
2. Exposed tools (7 whitelisted):
   - Read-only: `list_issues`, `get_issue`, `list_unread_inbox`, `list_workspace_catalog`, `check_execution_readiness`
   - Controlled write: `create_issue` (defaults to `backlog`; allows `todo` when explicitly requested), `add_issue_comment`

## 6. Connect Multica → Muse (`/mcp/muse`)

Register `/mcp/muse` as a **Workspace MCP Server** (credentials stored write-only by Multica) and assign it **only** to `Mika` and `Lead`:

```sh
cat <<'EOF' > /tmp/muse-bridge-mcp.json
{
  "url": "https://<your-worker>.workers.dev/mcp/muse",
  "headers": {
    "Authorization": "Bearer <MCP_MULTICA_TO_MUSE_TOKEN>"
  }
}
EOF

multica workspace mcp add muse-bridge --server-config-file /tmp/muse-bridge-mcp.json
rm /tmp/muse-bridge-mcp.json

# Grant ONLY to Mika and Lead (not Engineer / Reviewer)
multica agent mcp add <MIKA_AGENT_ID> <SERVER_ID>
multica agent mcp add <LEAD_AGENT_ID> <SERVER_ID>
```
