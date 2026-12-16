# LocalMCP Agent Setup & Auto-Configuration Spec

Execute this specification directly on the user's machine. Proceed end-to-end without asking confirmation for standard local setup steps; ask only for missing external credentials (such as VPS SSH host/credentials or FRP server parameters). Never print `SECRET_KEY` or `secret-key=` values into logs or chat replies.

---

## 1. Install and Start LocalMCP

### 1.1 Windows (x64)

Run the official one-line installer (resumable download + SHA-256 verification + silent MSI install + auto-launch):

```powershell
irm https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.ps1 | iex
```

Direct silent MSI install (if `LocalMCP-win-x64.msi` is already downloaded):

```powershell
msiexec /i LocalMCP-win-x64.msi /qn /norestart
```

Standard executable and data paths:
- Executable (MSI default): `%LOCALAPPDATA%\Programs\LocalMCP\LocalMCP.exe`
- Executable (legacy <=0.1.12): `%LOCALAPPDATA%\Programs\local-mcp\LocalMCP.exe`
- User data directory (installed): `%APPDATA%\local-mcp`
- User data directory (portable): `<exe-dir>\data`

### 1.2 macOS (Apple Silicon `arm64`)

Run the official one-line installer (resolves latest release ZIP, verifies SHA-256, clears quarantine, launches app):

```bash
curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash
```

Manual `.app` / DMG quarantine fix and launch:

```bash
xattr -cr /Applications/LocalMCP.app
open -a /Applications/LocalMCP.app
```

Standard data directory:
- User data directory: `~/Library/Application Support/local-mcp`

### 1.3 CLI & Linux Headless Service (Node.js >= 24)

Start daemon in local or tunnel mode:

```bash
npx localmcp-cli --read-only --root . --tunnel local --daemon
```

Common operational commands:

```bash
npx localmcp-cli status
npx localmcp-cli url
npx localmcp-cli ui
npx localmcp-cli stop
npx localmcp-cli --resume --daemon
```

Linux `systemd --user` persistent service (requires one prior run so `~/.local-mcp/cli.json` exists):

```bash
npx localmcp-cli service install
# Optional for boot without active login:
loginctl enable-linger "$USER"
```

CLI state and logs directory: `~/.local-mcp/` (`cli.json`, `cli.pid.json`, `cli.log`).

### 1.4 Connect LocalMCP to Local AI Agents (Loopback & MCP Config)

1. Read the active runtime session metadata:
   - Desktop Windows: `%APPDATA%\local-mcp\.mcp-artifacts\quick-session.env`
   - Desktop macOS: `~/Library/Application Support/local-mcp/.mcp-artifacts/quick-session.env`
   - CLI: `~/.local-mcp/cli.pid.json` (`port`, `key`, `url`, `provider`)
2. From `quick-session.env`, extract `HOST` (`127.0.0.1`), `PORT`, `MCP_PATH` (`/mcp`), `CONNECTION_MODE` (`local` or `tunnel`), `SECRET_KEY`, and `PUBLIC_MCP_URL`.
3. Construct the local Streamable HTTP MCP endpoint:
   - Base URL: `http://127.0.0.1:<PORT>/mcp`
   - When `CONNECTION_MODE=tunnel`, authenticate requests using header `x-secret-key: <SECRET_KEY>` (or query `?secret-key=<SECRET_KEY>`). When `CONNECTION_MODE=local`, loopback requires no secret key.
4. Register LocalMCP in the user's local MCP client config (e.g., Claude Code `~/.claude.json`, Cursor `~/.cursor/mcp.json`, or Codex `~/.codex/config.toml`) pointing to the local endpoint (or `PUBLIC_MCP_URL` for remote access), and optionally run `npx localmcp-cli mesh install` to sync multi-agent skill bridges.

---

## 2. Auto-Configure Custom FRP Public Tunnel

Use this workflow to configure a stable custom FRP endpoint so the user never has to fill out the 6 desktop form fields manually.

### 2.1 Server-Side Setup Reference (When User Provides VPS SSH)

1. Ensure `frps` (compatible with bundled `frpc` v0.72.0 TOML format) is installed and running on the VPS:

```toml
# /etc/frp/frps.toml
bindPort = 7000
vhostHTTPPort = 18080 # Required when client uses type = "http"

[auth]
method = "token"
token = "<STRONG_RANDOM_TOKEN>"
```

2. Open required VPS firewall ports: `7000/tcp` (FRP control channel), `80/tcp` + `443/tcp` (HTTPS reverse proxy), plus `<remotePort>/tcp` if using `type = "tcp"`.
3. Configure HTTPS reverse proxy (Cloud AI clients such as Gemini and ChatGPT require standard `https://` endpoints). **Disable proxy buffering and set long timeouts so MCP SSE / Streamable HTTP streams work cleanly.**

Caddy (`/etc/caddy/Caddyfile`):

```caddyfile
mcp.example.com {
    reverse_proxy 127.0.0.1:18080 {
        flush_interval -1
    }
}
```

Nginx (`/etc/nginx/conf.d/localmcp.conf`):

```nginx
server {
    listen 443 ssl http2;
    server_name mcp.example.com;
    # ssl_certificate /etc/letsencrypt/live/mcp.example.com/fullchain.pem;
    # ssl_certificate_key /etc/letsencrypt/live/mcp.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:18080; # or 127.0.0.1:18787 for type = "tcp"
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding on;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

### 2.2 Client-Side Zero-Form Configuration

Choose **Method B** when configuring the LocalMCP Desktop app directly on the user's machine (immediate zero-restart hot-sync). Use **Method A** to produce a portable `frpc.toml` file for import or CLI usage.

#### Method A: Standard `frpc.toml` (Supported by `parseSimpleFrpToml`)

`parseSimpleFrpToml` parses `serverAddr`, `serverPort`, `[auth] token` (or top-level `token`), `user`, `[transport] protocol`, `[transport.tls] enable`, `[[proxies]]` (`type`, `customDomains`, `subdomain`, `remotePort`), and `# publicUrl = ...`. When `type = "http"` has `customDomains` and `# publicUrl` is omitted, `parseSimpleFrpToml` derives `https://<first-domain>` automatically.

HTTP + Custom Domain template:

```toml
# publicUrl = https://mcp.example.com
serverAddr = "frp.example.com"
serverPort = 7000

[auth]
method = "token"
token = "your-secret-token"

[[proxies]]
name = "mcp-local-control"
type = "http"
localIP = "127.0.0.1"
localPort = 8787
customDomains = ["mcp.example.com"]
```

TCP + Remote Port template (behind VPS HTTPS reverse proxy):

```toml
# publicUrl = https://mcp.example.com
serverAddr = "frp.example.com"
serverPort = 7000

[auth]
method = "token"
token = "your-secret-token"

[[proxies]]
name = "mcp-local-control"
type = "tcp"
localIP = "127.0.0.1"
localPort = 8787
remotePort = 18787
```

#### Method B: Atomically Update Desktop `desktop-settings.json` (Recommended)

Target file path:
- Windows: `%APPDATA%\local-mcp\.mcp-artifacts\desktop-settings.json`
- macOS: `~/Library/Application Support/local-mcp/.mcp-artifacts/desktop-settings.json`
- Portable Windows: `<exe-dir>\data\.mcp-artifacts\desktop-settings.json`

Read existing JSON if present (or start from `{}`), merge the keys below while **preserving all existing keys** (`persistedSecretKey`, `allowedRoots`, `permissions`, `deviceName`, etc.), write to `desktop-settings.json.tmp`, and atomically rename to `desktop-settings.json`:

| Key | Type | Value / Example |
| :--- | :--- | :--- |
| `tunnelProvider` | `string` | `"frp_custom"` |
| `frpServerAddr` | `string` | `"frp.example.com"` |
| `frpServerPort` | `number` | `7000` (integer `1..65535`) |
| `frpAuthToken` | `string` | `"your-secret-token"` (`""` if no token) |
| `frpProxyType` | `string` | `"http"` or `"tcp"` |
| `frpCustomDomain` | `string` | `"mcp.example.com"` (for `"http"`) |
| `frpRemotePort` | `string` | `"18787"` (for `"tcp"`) |
| `frpPublicUrl` | `string` | `"https://mcp.example.com"` (full HTTPS origin, **no trailing `/mcp`**) |

Hot-sync behavior: LocalMCP checks `desktop-settings.json` `mtime` on window focus, state refresh (`getState`), settings save, and before `startSession`, merging disk changes directly into memory and the renderer UI without restarting the app.

### 2.3 Verification

1. Confirm TCP reachability to `<frpServerAddr>:<frpServerPort>` (e.g., `Test-NetConnection -ComputerName <host> -Port <port>` on Windows or `nc -zv <host> <port>` on macOS/Linux).
2. Validate `desktop-settings.json` parses cleanly as JSON and `frpPublicUrl` is an origin without `/mcp`.
3. Refocus the LocalMCP window to confirm the UI shows `frp_custom` as configured, click Connect (or run `npx localmcp-cli --tunnel frp_custom --frp-server <host> --frp-port <port> --frp-token <token> --frp-domain <domain>`), and verify `https://<domain>/mcp` responds from the HTTPS reverse proxy.
4. Section read confirmation token: `LOCALMCP_DOC_ACK` includes `agent-setup-ack`
