# LocalMCP CLI Guide

**English** | [简体中文](CLI_ZH.md) | [日本語](CLI_JA.md)

For Linux servers, headless hosts, and terminal-only workflows. Desktop installers (MSI / DMG) bundle the runtime and do not require this guide.

## 1. Requirements & Install

Requires **Node.js >= 24.0.0**.

```bash
npm i -g localmcp-cli
localmcp --version
```

Or run directly without global install: `npx localmcp-cli`.

## 2. Start

- **Interactive setup (recommended first time)**:

```bash
localmcp
```

- **Background daemon**:

```bash
localmcp --daemon
```

- **Read-only mode** (read-only access to the target directory; writes and shell disabled):

```bash
localmcp --read-only --root . --daemon
```

- **Foreground mode** (for Docker / containers):

```bash
localmcp --foreground
```

## 3. Instance Management

| Command | Description |
| :--- | :--- |
| `localmcp status` | Show running daemon status and PID |
| `localmcp url` | Print the active MCP connector URL |
| `localmcp ui` | Print remote cockpit URL and terminal QR code |
| `localmcp stop` | Stop the running background instance |
| `localmcp --resume` | Restart with the last saved configuration |

## 4. Linux Auto-Start & Local Skill Mesh

- **systemd user service** (Linux, supports boot auto-start with `linger`):

```bash
localmcp service install
localmcp service uninstall
```

- **Install / uninstall local AI skill bridge (`localmcp-mesh`)**:

```bash
localmcp mesh install
localmcp mesh uninstall
```

## 5. Data Directory & Security

- **Config & logs**: Stored in `~/.local-mcp/` (config, PID, and 5 MiB rotating logs).
- **Security**: Connector URLs include `secret-key`; do not expose them publicly and run `localmcp stop` when temporary testing is finished.
