<div align="center">

<h1>LocalMCP</h1>

<p><strong>Local MCP Desktop for Cloud Gemini &amp; ChatGPT, Multi-Engine Agent Orchestration, and Remote Workbench</strong></p>

<p>Zero-Login Tunneling · Multi-Engine Session Orchestration · 5-Breakpoint Remote Workbench · Millisecond Search · Cua Background Control</p>

<p>
  <a href="https://localmcp.net"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="Official Website" /></a>
  <a href="https://github.com/dlaq/local-mcp/releases/latest"><img src="https://raw.githubusercontent.com/dlaq/local-mcp/main/docs/badges/version.svg" alt="version" /></a>
  <img src="https://raw.githubusercontent.com/dlaq/local-mcp/main/docs/badges/platform.svg" alt="platform" />
  <a href="https://www.npmjs.com/package/localmcp-cli"><img src="https://img.shields.io/npm/v/localmcp-cli?label=npx%20localmcp-cli" alt="npx localmcp-cli" /></a>
  <a href="https://skillhub.cn/skills/localmcp"><img src="https://img.shields.io/badge/SkillHub-localmcp-151412?labelColor=dfb053" alt="SkillHub" /></a>
  <a href="https://clawhub.ai/skills/localmcp"><img src="https://img.shields.io/badge/ClawHub-localmcp-151412" alt="ClawHub" /></a>
  <a href="https://github.com/dlaq/local-mcp/actions/workflows/ci.yml"><img src="https://github.com/dlaq/local-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://raw.githubusercontent.com/dlaq/local-mcp/main/docs/badges/license.svg" alt="Apache-2.0 License" /></a>
  <a href="https://github.com/dlaq/local-mcp/stargazers"><img src="https://img.shields.io/github/stars/dlaq/local-mcp?style=flat&color=dfb053" alt="GitHub Stars" /></a>
</p>

<p>
  <strong>English</strong> · <a href="docs/README_ZH.md">简体中文</a> · <a href="docs/README_JA.md">日本語</a> · <a href="https://localmcp.net"><strong>localmcp.net</strong></a>
</p>

<p>
  <a href="https://localmcp.net">Website</a> · <a href="https://localmcp.net/llms.txt">AI Docs (<code>llms.txt</code>)</a> · <a href="https://localmcp.net/privacy">Privacy Policy</a> · <a href="#download">Download</a> · <a href="#core-capabilities">Capabilities</a> · <a href="#quick-start">Quick Start</a> · <a href="#built-in-tools--skills">Tools & Skills</a> · <a href="https://skillhub.cn/skills/localmcp">SkillHub</a> · <a href="https://clawhub.ai/skills/localmcp">ClawHub</a> · <a href="https://github.com/dlaq/local-mcp/releases/latest">Releases</a> · <a href="https://github.com/dlaq/local-mcp/issues">Issues</a>
</p>

</div>

<br>

<p align="center">
  <img src="https://raw.githubusercontent.com/dlaq/local-mcp/assets/demos/step1-en.webp" width="820" alt="LocalMCP One-Click Connect and Copy URL Demo" />
</p>
<p align="center"><sub>Step 01 · One-Click Smart Tunnel Connect &amp; Copy URL (Secret Key Masked by Default)</sub></p>


<br>

## Download

> **Official Website**: [https://localmcp.net](https://localmcp.net) · **AI Docs Index**: [https://localmcp.net/llms.txt](https://localmcp.net/llms.txt) (machine-readable docs index for AI agents & LLMs)

### Desktop App (Bundled Runtime, Tunnel & Search Binaries)

| Platform | Type | Direct Download (Always Latest) |
| :--- | :--- | :--- |
| Windows x64 | One-Click Silent MSI Installer | [LocalMCP-win-x64.msi](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| Windows x64 | Portable ZIP | [LocalMCP-win-x64-portable.zip](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| macOS Apple Silicon | Disk Image (DMG) | [LocalMCP-mac-arm64.dmg](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| Ubuntu 24.04 x64 | Debian package (.deb) | [LocalMCP-linux-amd64.deb](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-linux-amd64.deb) |
| Linux x64 | AppImage | [LocalMCP-linux-x64.AppImage](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-linux-x64.AppImage) |

> Releases & `SHA256SUMS.txt`: [GitHub Releases](https://github.com/dlaq/local-mcp/releases/latest) · Preview (incl. Android APK): [preview tag](https://github.com/dlaq/local-mcp/releases/tag/preview) · macOS unsigned: `System Settings > Privacy & Security > Open Anyway`

- **Agent Auto-Setup**: [docs/AGENT_SETUP.md](docs/AGENT_SETUP.md) (`Install > Launch > FRP`)

```text
Read https://raw.githubusercontent.com/dlaq/local-mcp/main/docs/AGENT_SETUP.md and auto-install & start LocalMCP on this machine (or my Linux host)
```

- **CLI (Node >= 24)**: [docs/CLI.md](docs/CLI.md) (`npm i -g localmcp-cli` > `localmcp` > `status / ui / stop`)

<br>

## Ubuntu 24.04 / Linux Installation & Usage

LocalMCP runs natively on **Ubuntu 24.04 LTS (x86_64)** with full Electron GUI, system tray, XDG autostart, AppArmor unprivileged userns compatibility, bundled `cloudflared` + `cua-driver`, and in-app updates.

### Option 1: One-Line Installer (Recommended)

Automatically detects your environment (`.deb` on Ubuntu/Debian desktop, `.AppImage` on other Linux desktops, or headless CLI when no display is attached) with SHA-256 verification:

```bash
curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash
```

Force a specific install mode if needed:

```bash
# Install .deb package (recommended on Ubuntu 24.04 desktop)
LOCALMCP_INSTALL_MODE=deb curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash

# Install portable AppImage to ~/.local/bin/LocalMCP.AppImage
LOCALMCP_INSTALL_MODE=appimage curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash
```

### Option 2: Manual `.deb` Installation (Ubuntu 24.04 Desktop)

Download `LocalMCP-linux-amd64.deb` from [Releases](https://github.com/dlaq/local-mcp/releases/latest), then install with `apt` so tray, notification, AT-SPI, and `unzip` dependencies are resolved automatically:

```bash
sudo apt update
sudo apt install -y ./LocalMCP-linux-amd64.deb
```

- Automatically installs `/etc/apparmor.d/local-mcp` and sets `chrome-sandbox` permissions so Electron launches cleanly under Ubuntu 24.04's `apparmor_restrict_unprivileged_userns=1` policy.
- Launch **LocalMCP (本地智控)** from your Application Menu, or run `/opt/LocalMCP/local-mcp`.

### Option 3: Portable `.AppImage`

```bash
chmod +x LocalMCP-linux-x64.AppImage
./LocalMCP-linux-x64.AppImage
```

- Automatically handles Ubuntu 24.04 sandbox restrictions out of the box (no extra flags required).
- Supports in-app atomic self-update with automatic rollback and relaunch.

### Option 4: Run or Build from Source (Ubuntu 24.04)

Requires **Node.js 22.12+**:

```bash
git clone https://github.com/dlaq/local-mcp.git
cd local-mcp
npm ci
npx install-electron
npm run desktop:ui
npm run desktop
```

To build `.deb` and `.AppImage` packages locally on Ubuntu 24.04:

```bash
npm run desktop:release-linux
# Artifacts are written to dist-release/
```

### Headless Linux Server (CLI + `systemd --user`)

```bash
# Start read-only background daemon
npx localmcp-cli --read-only --root . --tunnel local --daemon

# Print remote cockpit URL + QR code
npx localmcp-cli ui

# Register systemd user service (auto-start on boot)
npx localmcp-cli service install
sudo loginctl enable-linger "$USER"
```

### Ubuntu 24.04 Tips, Paths & Uninstall

- **Recommended Optional Packages**:
  ```bash
  # Screenshots (Wayland / X11) + millisecond file indexing
  sudo apt install -y gnome-screenshot grim scrot plocate
  sudo updatedb
  ```
- **System Tray**: On Ubuntu 24.04 GNOME, ensure the built-in *Ubuntu AppIndicators* extension is enabled; closing the window keeps LocalMCP running in the tray.
- **Autostart**: Enabling **Launch at Startup** in Settings creates `~/.config/autostart/local-mcp.desktop` (with `--silent` when silent startup is enabled).
- **Config & Logs**: Desktop user data is stored in `~/.config/local-mcp` (CLI daemon data in `~/.local-mcp`).
- **Uninstall**: Use **Settings → Uninstall** inside the app, or run `sudo apt remove local-mcp` (for `.deb`).

<br>

## Quick Start

> Full guides & latest downloads: [https://localmcp.net](https://localmcp.net) · Let your AI assistant read [https://localmcp.net/llms.txt](https://localmcp.net/llms.txt) for structured documentation.

### 1. Start & Copy URL

`Open App > Click Ring > Copy Connector URL` · Mobile: `Workbench > Scan QR`

### 2. Connect Cloud AI

<details open>
<summary><strong>Gemini</strong> (More > Customize > Paste URL > Confirm)</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/dlaq/local-mcp/assets/demos/step2-gemini-en.webp" width="820" alt="Connect LocalMCP in Gemini Web Demo" />
</p>
</details>

<details>
<summary><strong>ChatGPT</strong> (Plugins > Add Custom MCP > No Auth)</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/dlaq/local-mcp/assets/demos/step2-chatgpt-en.webp" width="820" alt="Connect LocalMCP in ChatGPT Web Demo" />
</p>
</details>

### 3. Invoke Live in Chat

`Type @LocalMCP > Status / Search / Shell` (stays lightweight in tray on close)

<p align="center">
  <img src="https://raw.githubusercontent.com/dlaq/local-mcp/assets/demos/step3-live-en.webp" width="820" alt="Invoke @LocalMCP Live in Gemini Chat Demo" />
</p>

<details>
<summary><strong>Good to Know (URL Privacy · Lightweight Tray Mode · Permanent Domain · Preset AGENTS.md &amp; Top Skills)</strong></summary>
<br>

- **Keep your connector URL private**: Temporary encrypted URLs expire on disconnect and restrict access to your selected folders, but any URL containing `secret-key` acts as a key to your workspace—paste it only into your own AI client, and click **Random** anytime to revoke old links.
- **Close the window to save memory**: Clicking `×` while connected keeps the tunnel running lightweight in the system tray and frees the UI renderer memory automatically.
- **Pin a permanent URL**: Bind a Cloudflare domain or copy the one-click Agent Prompt under **Settings → Custom FRP** so your connector URL never changes across reboots.
- **Preset instructions &amp; top skills**: Link your global `AGENTS.md` in `05 Guide` and pin up to 10 go-to skills in `06 Skills` so cloud AI applies your preferences immediately on connect.

</details>

<br>

## Core Capabilities

### Multi-Engine Cross-Session Orchestration
Unifies discovery, scheduling, and collaboration across **67+** local outer-shell AI engines—including **Antigravity**, **Codex**, **Claude Code**, **ZCode**, **OpenCode**, **DSH**, **WorkBuddy**, **CodeBuddy**, **Cursor / Grok Build**, **MiniMax Design**, **Claw** derivative shells, and **50** standard ACP CLIs (plus dynamic heuristic discovery)—in a single control plane.
- **Cross-Session Dispatch & Receipts**: Delegate tasks across engines and workspaces (`agent_dispatch`), track progress, and collect structured results (`agent_result` / `agent_notify`) without switching windows.
- **Global Quota & Readiness**: Observe engine availability, auth status, and live quota usage across connected engines at a glance.

### Remote Workbench
A five-breakpoint adaptive web cockpit built for phone, tablet, and desktop browsers—accessible locally or over your encrypted tunnel (`/remote/chat`).
- **Millisecond Session Search & Workspace**: Filter cross-engine sessions in milliseconds, browse project trees, and preview or edit files directly in the browser.
- **Media Streaming & Online Terminal**: Adaptive WebP image preview, HTTP `206` range streaming for audio and video, and an interactive web terminal.
- **One-Tap Mobile Access**: Scan the desktop QR code in `Workbench` to jump straight into Remote Workbench with session authentication ready.

<br>

## Built-in Tools & Skills

Auto-pruned per OS on connect, with `GUIDE.md` rules and localized local skills synced (`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`).

<details>
<summary><strong>View full tool &amp; skill list</strong></summary>

<br>

| Category | Tool / Skill | Description |
| :--- | :--- | :--- |
| Files & Search | `list_directory` | List files in authorized roots |
| Files & Search | `read_file` | Read file contents |
| Files & Search | `write_file` | Create or overwrite files |
| Files & Search | `edit_file` | Replace targeted text snippets |
| Files & Search | `apply_patch` | Apply multi-file patches |
| Files & Search | `transfer_file` | Transfer files across endpoints |
| Files & Search | `search_files` | Millisecond search via Windows Everything IPC / macOS Spotlight |
| Shell & Tunnel | `computer_status` | Inspect host OS and runtime state |
| Shell & Tunnel | `code_diagnostics` | Collect code diagnostics and errors |
| Shell & Tunnel | `run_shell` / `run_powershell` / `run_command` | Run guarded shell commands |
| Shell & Tunnel | `expose_port` | SSH-free local port & reverse sandbox preview over active tunnel |
| Shell & Tunnel | `localmcp_info` | Metadata, call stats, issue report, live reload & silent upgrade |
| Desktop Control | `desktop_inspect` | Read accessibility UI tree in background without stealing focus |
| Desktop Control | `desktop_act` | Background click / type & pointer fallback |
| Desktop Control | `take_screenshot` | Capture screen or window screenshot |
| Desktop Control | `open_target` | Open local files, apps, or URLs |
| Desktop Control | `run_applescript` | Native macOS AppleScript automation |
| Multi-Agent | `agent_list` / `agent_project` / `agent_register` | Discover agents, create/register projects, and register sessions |
| Multi-Agent | `agent_dispatch` / `agent_result` / `agent_notify` | Cross-session dispatch, preview links, results, and notifications |
| Skill Packs | `localmcp-mesh` | Multi-agent collaboration skill pack |
| Skill Packs | `localmcp-calendar` | Local calendar & reminders skill pack (Windows + macOS) |

</details>

<br>

## Community

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) — Release updates, workflows, and direct feedback.
- **GitHub Issues**: [github.com/dlaq/local-mcp/issues](https://github.com/dlaq/local-mcp/issues) — Bug reports and feature requests.
- **LINUX DO**: [linux.do](https://linux.do) — A new ideal tech community for developers and AI builders.

<details>
<summary>WeChat Community Group (微信交流群) &amp; QQ Group (<code>801123215</code>) QR Codes</summary>
<br>
<table>
  <tr>
    <td align="center">
      <img src="https://raw.githubusercontent.com/dlaq/local-mcp/assets/community/wechat-group-qr.webp" width="156" alt="LocalMCP WeChat Community Group QR" /><br />
      <sub>WeChat Group (LocalMCP)</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/dlaq/local-mcp/assets/community/qq-group-qr.webp" width="156" alt="LocalMCP QQ Group QR (801123215)" /><br />
      <sub>QQ Group (801123215)</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/dlaq/local-mcp/assets/community/wechat-qr.webp" width="156" alt="Author WeChat QR (Quiet_Phoenix)" /><br />
      <sub>Author WeChat (Quiet_Phoenix)</sub>
    </td>
  </tr>
</table>
</details>

<br>

## Star History

<a href="https://www.star-history.com/#dlaq/local-mcp&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=dlaq/local-mcp&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=dlaq/local-mcp&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=dlaq/local-mcp&type=Date" />
 </picture>
</a>

<br>

## License & Author

Keep URLs containing `secret-key` strictly private to your own trusted clients.

Released under the [Apache License 2.0](LICENSE) (Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)). Per Section 4(d) of the license, redistributions and derivative works must retain the [NOTICE](NOTICE) attribution file. Third-party component notices are listed in [THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md), and the official [Privacy Policy](https://localmcp.net/privacy) is published at `localmcp.net/privacy`.

Designed and maintained by **Tong Li (QuietPhoenix)**. Open to **AI / Agent engineering roles**, enterprise adoption, and technical collaboration — reach out via X [@sses_alain](https://x.com/sses_alain), `tongfeng5861#foxmail.com` (replace `#` with `@`), or [www.quietphoenix.top](https://www.quietphoenix.top).
