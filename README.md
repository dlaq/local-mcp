<div align="center">

<h1>LocalMCP</h1>

<p><strong>One-Click Open-Source Desktop Bridge Connecting Your PC / Mac / Ubuntu Linux to Cloud Gemini & ChatGPT</strong></p>

<p>Zero-Login Tunneling · Millisecond Everything / Spotlight / plocate Search · Cua Background Desktop Control · Responsive Mobile Cockpit · Built-in Skill Packs</p>

<p>
  <a href="https://github.com/dlaq/local-mcp/releases/latest"><img src="docs/badges/version.svg" alt="version" /></a>
  <img src="docs/badges/platform.svg" alt="platform" />
  <a href="https://www.npmjs.com/package/localmcp-cli"><img src="https://img.shields.io/npm/v/localmcp-cli?label=npx%20localmcp-cli" alt="npx localmcp-cli" /></a>
  <a href="https://github.com/dlaq/local-mcp/actions/workflows/ci.yml"><img src="https://github.com/dlaq/local-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="docs/badges/license.svg" alt="Apache-2.0 License" /></a>
</p>

<p>
  <strong>English</strong> · <a href="docs/README_ZH.md">简体中文</a> · <a href="docs/README_JA.md">日本語</a>
</p>

<p>
  <a href="#download">Download</a> · <a href="#ubuntu-2404--linux-installation--usage">Ubuntu 24.04 Guide</a> · <a href="#quick-start">Quick Start</a> · <a href="#built-in-tools--skills">Tools & Skills</a> · <a href="https://github.com/dlaq/local-mcp/releases/latest">Releases</a> · <a href="https://github.com/dlaq/local-mcp/issues">Issues</a>
</p>

</div>

<br>

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-en.webp" width="820" alt="LocalMCP One-Click Connect and Copy URL Demo" />
</p>
<p align="center"><sub>Step 01 · One-Click Smart Tunnel Connect &amp; Copy URL (Secret Key Masked by Default)</sub></p>

<details>
<summary>View macOS Apple Silicon native desktop &amp; menu bar screenshot</summary>
<br>
<p align="center">
  <img src="docs/screenshots/desktop-mac-standby.jpg" width="820" alt="macOS Desktop & Menu Bar" />
</p>
<p align="center"><sub>macOS · Native Apple Silicon Desktop &amp; Menu Bar App</sub></p>
</details>

<br>

## Download

### Desktop App (Bundled Runtime, Tunnel & Search Binaries)

| Platform | Type | Direct Download (Always Latest) |
| :--- | :--- | :--- |
| Windows x64 | One-Click Silent MSI Installer | [LocalMCP-win-x64.msi](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| Windows x64 | Portable ZIP | [LocalMCP-win-x64-portable.zip](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| macOS Apple Silicon (M1–M4) | Disk Image (DMG) | [LocalMCP-mac-arm64.dmg](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| Ubuntu 24.04 / Debian x64 | DEB Package (AppArmor + Tray Ready) | [LocalMCP-linux-amd64.deb](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-linux-amd64.deb) |
| Linux x64 | Portable AppImage | [LocalMCP-linux-x64.AppImage](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-linux-x64.AppImage) |

> On macOS first launch, if prompted about an unsigned app, open **System Settings → Privacy & Security** and click **Open Anyway**, or use the one-line installer below (automatically clears quarantine attributes).
>
> Checksums (`SHA256SUMS.txt`) and all assets are available on [GitHub Releases](https://github.com/dlaq/local-mcp/releases/latest).

#### One-Line Quick Install (Resumable Download + SHA-256 Verification + Silent Install)

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.ps1 | iex
```

```bash
# macOS (Apple Silicon) & Ubuntu 24.04 / Linux (x64)
curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash
```

### CLI

On Node.js 20+, run `npx localmcp-cli` directly (`npx localmcp-cli ui` prints the responsive mobile / tablet / PC remote cockpit URL).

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

### 1. Start Tunnel & Copy Connector URL

Open **LocalMCP** and click the center ring to connect (shown in the hero demo above; supports **Auto / 简体中文 / English / 日本語**), then click **Copy Connector URL** or open **Mobile Remote** to scan the QR code.

### 2. Connect LocalMCP in Cloud AI

<details open>
<summary><strong>Gemini Web Setup</strong> (More → Customize → Paste MCP URL → Confirm Tools)</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-en.webp" width="820" alt="Connect LocalMCP in Gemini Web Demo" />
</p>
</details>

<details>
<summary><strong>ChatGPT Web Setup</strong> (Plugins → Add Custom MCP Server → No Authentication)</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-en.webp" width="820" alt="Connect LocalMCP in ChatGPT Web Demo" />
</p>
</details>

### 3. Invoke `@LocalMCP` Live in Chat

Type `@` in your cloud chat to pick your linked LocalMCP instance and run guarded local queries, file search, or shell actions live; closing the window keeps LocalMCP lightweight in the system tray with real-time folder, permission, and skill-pack toggles.

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-en.webp" width="820" alt="Invoke @LocalMCP Live in Gemini Chat Demo" />
</p>

<br>

## Built-in Tools & Skills

On connect, LocalMCP prunes tools to the active OS, pins `GUIDE.md` rules to the top of instructions, and syncs auto-localized skills (`~/.agents`, `~/.codex`, `~/.claude`, `~/.cursor`, `~/.dsh`):

- **Files & Millisecond Search**: `list_directory`, `read_file`, `write_file`, `edit_file`, `apply_patch`, `transfer_file`, `search_files` (native Windows Everything IPC reuse + bundled fallback, native Spotlight `mdfind` on macOS, `plocate` / `locate` on Linux)
- **Shell, Port Preview & Zero-Drop Updates**: `computer_status`, `code_diagnostics`, `run_shell`, `run_powershell`, `run_command`, `expose_port` (SSH-free local port & reverse cloud-sandbox preview over active tunnel), `self_update` (~300ms live hot-swap without dropping active tunnels)
- **Background Desktop Control**: `desktop_inspect`, `desktop_act`, `take_screenshot` (Windows / macOS / Linux Wayland & X11), `open_target`, `run_applescript` + pointer fallback (Cua accessibility tree inspection & actions without stealing mouse focus)
- **Multi-Agent Mesh & Skill Packs**: `agent_list`, `agent_register`, `agent_dispatch`, `agent_result`, `agent_notify`, plus auto-localized `localmcp-mesh` and cross-platform `localmcp-calendar` (Windows + macOS)

<br>

## Community

- [LINUX DO](https://linux.do) — A new ideal tech community for developers and AI builders.

<br>

## License & Author

Keep URLs containing `secret-key` strictly private to your own trusted clients.

Released under the [Apache License 2.0](LICENSE) (Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)). Per Section 4(d) of the license, redistributions and derivative works must retain the [NOTICE](NOTICE) attribution file. Third-party component notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Designed and maintained by **Tong Li (QuietPhoenix)**. Open to **AI / Agent engineering roles**, enterprise adoption, and technical collaboration — reach out at `tongfeng5861#foxmail.com` (replace `#` with `@`) or [www.quietphoenix.top](https://www.quietphoenix.top).
