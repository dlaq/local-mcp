<div align="center">

<h1>LocalMCP · 本地智控</h1>

<p><strong>一键把本地 Windows / macOS / Ubuntu Linux 接进云端 Gemini / ChatGPT 的开源桌面端</strong></p>

<p>免登录穿透 · Everything / Spotlight / plocate 毫秒检索 · Cua 无焦点桌面操控 · 手机多端遥控 · 内置跨平台技能包</p>

<p>
  <a href="https://github.com/dlaq/local-mcp/releases/latest"><img src="badges/version.svg" alt="version" /></a>
  <img src="badges/platform.svg" alt="platform" />
  <a href="https://www.npmjs.com/package/localmcp-cli"><img src="https://img.shields.io/npm/v/localmcp-cli?label=npx%20localmcp-cli" alt="npx localmcp-cli" /></a>
  <a href="https://github.com/dlaq/local-mcp/actions/workflows/ci.yml"><img src="https://github.com/dlaq/local-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="../LICENSE"><img src="badges/license.svg" alt="Apache-2.0 License" /></a>
</p>

<p>
  <a href="../README.md">English</a> · <strong>简体中文</strong> · <a href="README_JA.md">日本語</a>
</p>

<p>
  <a href="#下载">立即下载</a> · <a href="#ubuntu-2404--linux-安装与使用">Ubuntu 24.04 指南</a> · <a href="#快速使用">快速使用</a> · <a href="#内置工具与技能">内置工具</a> · <a href="https://github.com/dlaq/local-mcp/releases/latest">版本发布</a> · <a href="https://github.com/dlaq/local-mcp/issues">问题反馈</a>
</p>

</div>

<br>

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-zh.webp" width="820" alt="LocalMCP 一键建立连接并复制地址演示" />
</p>
<p align="center"><sub>Step 01 · 一键建立加密隧道并复制连接地址（连接密钥默认掩码保护）</sub></p>

<details>
<summary>查看 macOS Apple Silicon 原生界面与菜单栏常驻截图</summary>
<br>
<p align="center">
  <img src="screenshots/desktop-mac-standby.jpg" width="820" alt="macOS 桌面端与菜单栏常驻" />
</p>
<p align="center"><sub>macOS · 原生 Apple Silicon 桌面端与菜单栏常驻</sub></p>
</details>

<br>

## 下载

### 桌面端（内置完整运行环境、隧道与索引组件，下载即用）

| 平台 | 类型 | 直接下载（始终最新） |
| :--- | :--- | :--- |
| Windows x64 | 安装版（MSI 一键静默安装与升级） | [LocalMCP-win-x64.msi](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| Windows x64 | 绿色便携版（解压即用） | [LocalMCP-win-x64-portable.zip](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| macOS Apple Silicon (M1–M4) | 安装镜像（DMG） | [LocalMCP-mac-arm64.dmg](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |
| Ubuntu 24.04 / Debian x64 | DEB 安装包（内置 AppArmor 与托盘依赖） | [LocalMCP-linux-amd64.deb](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-linux-amd64.deb) |
| Linux x64 | 便携版 AppImage | [LocalMCP-linux-x64.AppImage](https://github.com/dlaq/local-mcp/releases/latest/download/LocalMCP-linux-x64.AppImage) |

> macOS 首次启动如遇未签名提示，在「系统设置 → 隐私与安全性」点击「仍要打开」即可，或直接使用下方一行命令安装（自动清除隔离属性）。
>
> 历史版本与校验文件 `SHA256SUMS.txt` 见 [GitHub Releases](https://github.com/dlaq/local-mcp/releases/latest)。

#### 一行命令极速安装（自动断点续传下载 + SHA-256 校验 + 静默安装启动）

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.ps1 | iex
```

```bash
# macOS (Apple Silicon) 与 Ubuntu 24.04 / Linux (x64)
curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash
```

### 命令行（CLI）

Node.js 20+ 环境可直接运行 `npx localmcp-cli` 启动服务；执行 `npx localmcp-cli ui` 输出手机 / 平板 / PC 自适应遥控工作台地址。

<br>

## Ubuntu 24.04 / Linux 安装与使用

LocalMCP 原生支持 **Ubuntu 24.04 LTS (x86_64)**，提供完整 Electron 图形界面、系统托盘、XDG 开机自启、AppArmor 非特权 userns 沙箱适配、内置 `cloudflared` + `cua-driver` 以及应用内静默更新。

### 方式一：一行命令安装（推荐）

自动识别当前环境（Ubuntu/Debian 桌面端自动安装 `.deb`，其它 Linux 桌面端安装 `.AppImage`，无图形界面自动引导 CLI），内置 SHA-256 校验：

```bash
curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash
```

如需手动指定安装模式：

```bash
# 指定安装 .deb 安装包（Ubuntu 24.04 桌面端推荐）
LOCALMCP_INSTALL_MODE=deb curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash

# 指定安装便携 AppImage 到 ~/.local/bin/LocalMCP.AppImage
LOCALMCP_INSTALL_MODE=appimage curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash
```

### 方式二：手动安装 `.deb`（Ubuntu 24.04 桌面端推荐）

前往 [GitHub Releases](https://github.com/dlaq/local-mcp/releases/latest) 下载 `LocalMCP-linux-amd64.deb`，使用 `apt` 安装以自动补齐托盘、通知、AT-SPI 与 `unzip` 依赖：

```bash
sudo apt update
sudo apt install -y ./LocalMCP-linux-amd64.deb
```

- 安装脚本会自动部署 `/etc/apparmor.d/local-mcp` 并配置 `chrome-sandbox` 权限，解决 Ubuntu 24.04 默认 `apparmor_restrict_unprivileged_userns=1` 导致的 Electron 沙箱报错。
- 安装后可直接从系统应用菜单启动 **本地智控 (LocalMCP)**，或在终端运行 `/opt/LocalMCP/local-mcp`。

### 方式三：运行便携版 `.AppImage`

```bash
chmod +x LocalMCP-linux-x64.AppImage
./LocalMCP-linux-x64.AppImage
```

- 自动适配 Ubuntu 24.04 沙箱限制，无需手动追加启动参数。
- 支持应用内原子覆盖热替换升级（含备份回滚与自动重启）。

### 方式四：Ubuntu 24.04 源码运行与本地打包

需要 **Node.js 22.12+**：

```bash
git clone https://github.com/dlaq/local-mcp.git
cd local-mcp
npm ci
npx install-electron
npm run desktop:ui
npm run desktop
```

在 Ubuntu 24.04 本机构建 `.deb` 与 `.AppImage` 安装包：

```bash
npm run desktop:release-linux
# 构建产物输出至 dist-release/
```

### 无头 Linux 服务器（CLI + `systemd --user` 常驻）

```bash
# 启动只读后台服务
npx localmcp-cli --read-only --root . --tunnel local --daemon

# 输出远程工作台地址与终端二维码
npx localmcp-cli ui

# 注册用户级 systemd 开机自启
npx localmcp-cli service install
sudo loginctl enable-linger "$USER"
```

### Ubuntu 24.04 使用说明与卸载

- **推荐可选组件（截图与毫秒快搜）**：
  ```bash
  sudo apt install -y gnome-screenshot grim scrot plocate
  sudo updatedb
  ```
- **系统托盘**：Ubuntu 24.04 GNOME 请确保已启用内置的 *Ubuntu AppIndicators* 扩展；关闭主窗口后自动轻量驻留托盘。
- **开机自启**：在设置页开启「开机自动启动」后会自动生成 `~/.config/autostart/local-mcp.desktop`（勾选静默启动时自动附带 `--silent`）。
- **配置与日志目录**：桌面端位于 `~/.config/local-mcp`（CLI 模式位于 `~/.local-mcp`）。
- **卸载**：可直接在应用「设置 → 卸载」一键卸载，或执行 `sudo apt remove local-mcp`（`.deb` 版）。

<br>

## 快速使用

### 1. 一键启动并复制连接地址

打开 **本地智控**，点击中心圆环建立连接（见顶部演示，支持自动跟随系统或切换 **简体中文 / English / 日本語**），点击 **复制连接地址** 即可使用，或点击 **手机遥控** 扫码进入远程会话工作台。

### 2. 在云端 AI 中接入 LocalMCP

<details open>
<summary><strong>Gemini 网页版接入演示</strong>（自定义 → 粘贴地址 → 确认工具并关联）</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-zh.webp" width="820" alt="Gemini 网页版接入 LocalMCP 演示" />
</p>
</details>

<details>
<summary><strong>ChatGPT 网页版接入演示</strong>（插件 → 添加自定义 MCP → 无需身份验证）</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-zh.webp" width="820" alt="ChatGPT 网页版接入 LocalMCP 演示" />
</p>
</details>

### 3. 对话中 `@LocalMCP` 实时控制本机

在云端对话中输入 `@` 选中已关联的 LocalMCP 即可实时读取本机状态、检索文件或执行受控命令；关闭窗口后自动轻量驻留系统托盘，随时在面板实时开关授权目录、细粒度权限与内置技能包。

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-zh.webp" width="820" alt="Gemini 对话中 @LocalMCP 实时调用本机演示" />
</p>

<br>

## 内置工具与技能

连接后按运行平台精简暴露核心工具，自动置顶注入 `GUIDE.md` 偏好规则与本机技能索引（自动同步 `~/.agents`、`~/.codex`、`~/.claude`、`~/.cursor`、`~/.dsh` 等目录，随界面语言自动切换中/英/日技能文档）：

- **文件与毫秒检索**：`list_directory`、`read_file`、`write_file`、`edit_file`、`apply_patch`、`transfer_file`、`search_files`（Windows 优先走原生 IPC 复用本机 Everything 或内置索引、macOS 调 Spotlight `mdfind`、Linux 调 `plocate` / `locate` 毫秒检索）
- **终端、端口预览与热更新**：`computer_status`、`code_diagnostics`、`run_shell`、`run_powershell`、`run_command`、`expose_port`（免 SSH 复用现有隧道透出本地端口或云端沙箱反向预览）、`self_update`（约 300ms 无损热更新，不断隧道不变密钥）
- **无焦点桌面操控**：`desktop_inspect`、`desktop_act`、`take_screenshot`（支持 Windows / macOS / Linux Wayland & X11）、`open_target`、`run_applescript` 及键鼠兜底（内置 Cua Driver 后台读取无障碍树并点按输入，不抢占鼠标焦点）
- **多智能体协同与技能包**：`agent_list`、`agent_register`、`agent_dispatch`、`agent_result`、`agent_notify`，内置 `localmcp-mesh` 多智能体协作与 `localmcp-calendar`（Windows + macOS 本地日程提醒）一键技能包

<br>

## 关于与联系

由 **Tong Li（QuietPhoenix）** 独立设计与维护。工具本体持续开源；如需 MCP / Agent 工具链定制开发、企业私有化接入、桌面与浏览器自动化方案，或有技术交流与团队机会，欢迎联系：

- **QQ 交流群**：`801123215`
- **微信**：`Quiet_Phoenix`（请备注 `LocalMCP`）
- **邮箱**：`tongfeng5861#foxmail.com`（请将 `#` 替换为 `@`）
- **个人博客**：[www.quietphoenix.top](https://www.quietphoenix.top)
- **GitHub**：[@ssesweb](https://github.com/ssesweb)
- **友链社区**：[LINUX DO](https://linux.do) — 新的理想型开发者社区

<p>
  <img src="qq-group-qr.webp" width="168" alt="本地智控 QQ 交流群二维码 (801123215)" />
</p>

<br>

## 安全与许可

带 `secret-key` 的连接地址等同本机控制权限，仅限本人可信客户端使用。

本项目采用 [Apache License 2.0](../LICENSE) 开源（Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)）。根据协议第 4(d) 条，任何分发或衍生作品均需保留根目录 [NOTICE](../NOTICE) 署名文件；内置二进制与第三方依赖声明见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。

欢迎技术交流、企业集成合作与 **AI / Agent 工程方向全职团队机会**，可直接通过上方邮箱或微信联系作者。
