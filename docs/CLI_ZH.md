# LocalMCP CLI 使用指南

[English](CLI.md) | **简体中文** | [日本語](CLI_JA.md)

适用于 Linux 服务器、无头主机（Headless）或仅需命令行运行的场景。桌面端安装包（MSI / DMG）已内置运行环境，无需使用本指南。

## 1. 环境与安装

需要 **Node.js >= 24.0.0**。

```bash
npm i -g localmcp-cli
localmcp --version
```

也可以免安装直接运行：`npx localmcp-cli`。

## 2. 启动服务

- **交互式启动（推荐首次使用）**：按提示选择全权控制或自定义模式，启动后自动输出公网 MCP 连接地址。

```bash
localmcp
```

- **后台守护模式（Daemon）**：

```bash
localmcp --daemon
```

- **只读受限模式**（仅允许读取指定目录，禁止写入与命令执行）：

```bash
localmcp --read-only --root . --daemon
```

- **前台运行**（适合 Docker / 容器入口）：

```bash
localmcp --foreground
```

## 3. 日常管理命令

| 命令 | 说明 |
| :--- | :--- |
| `localmcp status` | 查看当前后台实例的运行状态与进程信息 |
| `localmcp url` | 输出当前实例的 MCP 连接地址 |
| `localmcp ui` | 输出手机 / 平板 / PC 远程遥控工作台地址与终端二维码 |
| `localmcp stop` | 停止当前运行的后台实例 |
| `localmcp --resume` | 按上次保存的配置恢复启动 |

## 4. Linux 开机自启与本机技能桥接

- **systemd 用户级开机自启**（Linux，配合 `linger` 支持未登录自启）：

```bash
localmcp service install
localmcp service uninstall
```

- **安装 / 卸载本机 AI 技能桥接（`localmcp-mesh`）**：

```bash
localmcp mesh install
localmcp mesh uninstall
```

## 5. 配置、日志与安全提醒

- **数据目录**：配置、PID 文件与 5 MiB 轮转日志统一保存在 `~/.local-mcp/`。
- **安全提醒**：`localmcp` 生成的连接地址包含访问密钥（`secret-key`），请勿公开泄露；临时测试完成后请及时执行 `localmcp stop` 关闭服务。
