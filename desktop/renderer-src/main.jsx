import React from "react";
import { createRoot } from "react-dom/client";
import { Minus, Terminal, X } from "lucide-react";
import App from "./App.jsx";
import { ICON_CLS, ICON_SIZE, ICON_STROKE, ICON_STROKE_BRAND } from "./lib/icons.js";
import "./styles.css";

const desktopApi = typeof window !== "undefined" ? window.mcpDesktop : null;
const RELEASE_URL = "https://github.com/dlaq/local-mcp/releases/latest";

function detectPlatform() {
  if (desktopApi?.platform) return desktopApi.platform;
  if (typeof navigator !== "undefined") {
    const ua = navigator.platform || navigator.userAgent || "";
    if (/Mac|Darwin/i.test(ua)) return "darwin";
    if (/Linux|X11/i.test(ua)) return "linux";
  }
  return "win32";
}

function defaultCliRepairCmd(platform) {
  if (platform === "darwin") {
    return "curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash";
  }
  if (platform === "linux") {
    return "curl -fsSL https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.sh | bash";
  }
  return "irm https://raw.githubusercontent.com/dlaq/local-mcp/main/scripts/install.ps1 | iex";
}

class DesktopErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    const platform = detectPlatform();
    this.state = {
      error: null,
      report: "",
      agentPrompt: "",
      cliRepairCmd: defaultCliRepairCmd(platform),
      releaseUrl: RELEASE_URL,
      platform,
      statusTip: "",
      busy: false,
    };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    const stack = [
      error?.stack || error?.message || String(error),
      info?.componentStack ? `Component Stack:${info.componentStack}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    if (desktopApi?.invoke) {
      desktopApi
        .invoke("getDiagnosticReport", { error: stack })
        .then((res) => {
          if (!res) return;
          this.setState({
            report: res.report || stack,
            agentPrompt: res.agentPrompt || res.report || stack,
            cliRepairCmd: res.cliRepairCmd || this.state.cliRepairCmd,
            releaseUrl: res.releaseUrl || RELEASE_URL,
            platform: res.platform || this.state.platform,
          });
        })
        .catch(() => {
          this.setState({ report: stack, agentPrompt: stack });
        });
    } else {
      this.setState({ report: stack, agentPrompt: stack });
    }
  }

  async copyTextWithTip(text, okTip) {
    try {
      if (desktopApi?.invoke) {
        await desktopApi.invoke("copyText", { text });
      } else {
        await navigator.clipboard.writeText(text);
      }
      this.setState({ statusTip: okTip });
    } catch (err) {
      this.setState({ statusTip: `复制失败：${err?.message || err}` });
    }
  }

  async handleRepairUpdate() {
    this.setState({ busy: true, statusTip: "正在检查并拉取最新修复版..." });
    try {
      const res = await desktopApi?.invoke?.("repairViaUpdate");
      if (res?.upToDate) {
        this.setState({
          busy: false,
          statusTip: "当前已是最新版本，请点击「打开最新下载页」或复制下方终端命令覆盖安装。",
        });
      } else {
        this.setState({ statusTip: "已拉取最新修复版，正在自动安装并重启..." });
      }
    } catch (err) {
      this.setState({
        busy: false,
        statusTip: `在线修复失败：${err?.message || err}，请打开下载页或使用终端单行命令覆盖安装。`,
      });
    }
  }

  async handleOpenRelease() {
    const url = this.state.releaseUrl || RELEASE_URL;
    try {
      if (desktopApi?.invoke) {
        await desktopApi.invoke("openExternalUrl", { url });
      } else {
        window.open(url, "_blank", "noopener");
      }
    } catch (err) {
      this.setState({ statusTip: `打开下载页失败：${err?.message || err}` });
    }
  }

  async handleResetDefaults() {
    this.setState({ busy: true, statusTip: "正在备份原配置并重置为默认配置..." });
    try {
      if (desktopApi?.invoke) {
        await desktopApi.invoke("resetSettingsToDefaults", { reload: true });
      } else {
        window.location.reload();
      }
    } catch (err) {
      this.setState({ busy: false, statusTip: `重置失败：${err?.message || err}` });
    }
  }

  render() {
    if (!this.state.error) {
      return this.props.children;
    }
    const isMac = this.state.platform === "darwin" || detectIsMac();
    const msg = this.state.error?.message || String(this.state.error);
    const diagText = this.state.report || this.state.error?.stack || msg;
    const agentText = this.state.agentPrompt || diagText;
    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        <header className={`win-dragbar ${isMac ? "is-mac" : ""}`}>
          <div className="flex h-full items-center gap-2.5">
            {isMac && <span className="mac-divider" aria-hidden="true" />}
            <span className="hg-accent-chip inline-flex size-5 items-center justify-center rounded-[2px]">
              <Terminal size={12} strokeWidth={ICON_STROKE_BRAND} />
            </span>
            <span className="text-[14px] font-semibold">LocalMCP</span>
            <span className="font-mono text-[13px] text-muted-foreground">// RECOVERY</span>
          </div>
          {!isMac && (
            <div className="win-controls">
              <button
                type="button"
                className="win-btn"
                aria-label="最小化"
                onClick={() => desktopApi?.invoke?.("winMinimize")}
              >
                <Minus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              </button>
              <button
                type="button"
                className="win-btn is-close"
                aria-label="关闭"
                onClick={() => desktopApi?.invoke?.("winClose")}
              >
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              </button>
            </div>
          )}
        </header>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 overflow-y-auto p-6">
          <div className="w-full max-w-2xl rounded-[3px] border border-border border-t-2 border-t-[#e0ac42] bg-card p-5 dark:border-t-[#dfb053]">
            <div className="font-mono text-[13px] text-muted-foreground">[ UI // RECOVER ]</div>
            <div className="mt-1 text-[16px] font-semibold">界面渲染出现异常 · 恢复救生艇</div>
            <div className="mt-1 break-all font-mono text-[13px] text-muted-foreground select-text">
              {msg}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              {desktopApi?.invoke && (
                <button
                  type="button"
                  disabled={this.state.busy}
                  className="cursor-pointer rounded-[2px] border border-foreground/20 bg-[#dfb053] px-3.5 py-1.5 text-[13.5px] font-semibold text-[#16130d] hover:bg-[#e7be6a] disabled:opacity-60"
                  onClick={() => this.handleRepairUpdate()}
                >
                  一键拉取最新修复版
                </button>
              )}
              <button
                type="button"
                className="cursor-pointer rounded-[2px] border border-border bg-muted/40 px-3.5 py-1.5 text-[13.5px] font-medium text-foreground hover:bg-muted/70"
                onClick={() =>
                  this.copyTextWithTip(
                    agentText,
                    "已复制！直接发给 Codex / Claude / Antigravity 助手即可自动解锁修复"
                  )
                }
              >
                复制给 AI 助手（解锁/自动修复）
              </button>
              <button
                type="button"
                className="cursor-pointer rounded-[2px] border border-border bg-muted/40 px-3.5 py-1.5 text-[13.5px] font-medium text-foreground hover:bg-muted/70"
                onClick={() => this.handleOpenRelease()}
              >
                打开最新下载页
              </button>
              <button
                type="button"
                disabled={this.state.busy}
                className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3.5 py-1.5 text-[13.5px] font-medium text-muted-foreground hover:text-foreground"
                onClick={() => window.location.reload()}
              >
                重新加载界面
              </button>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3 py-1 text-[13px] font-medium text-foreground/90 hover:bg-muted/50"
                onClick={() =>
                  this.copyTextWithTip(
                    this.state.cliRepairCmd,
                    "已复制终端命令，粘贴到终端回车即可覆盖升级（保留原有配置）"
                  )
                }
              >
                复制终端命令
              </button>
              <button
                type="button"
                disabled={this.state.busy}
                className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3 py-1 text-[13px] font-medium text-muted-foreground hover:text-foreground"
                onClick={() => this.handleResetDefaults()}
              >
                重置默认配置
              </button>
              {desktopApi?.invoke && (
                <button
                  type="button"
                  className="cursor-pointer rounded-[2px] border border-border bg-transparent px-3 py-1 text-[13px] font-medium text-muted-foreground hover:text-foreground"
                  onClick={() => desktopApi.invoke("openDataDir")}
                >
                  打开配置目录
                </button>
              )}
            </div>

            {this.state.statusTip && (
              <div className="mt-2.5 text-[13px] text-[#b8821e] dark:text-[#dfb053]">
                {this.state.statusTip}
              </div>
            )}

            <details className="mt-3">
              <summary className="cursor-pointer text-[13px] text-muted-foreground select-none hover:text-foreground">
                查看终端一键重装命令
              </summary>
              <div className="mt-2 rounded-[2px] border border-border bg-background px-2.5 py-2 font-mono text-[12px] break-all text-muted-foreground select-all">
                {this.state.cliRepairCmd}
              </div>
            </details>

            <textarea
              readOnly
              value={diagText}
              className="mt-2.5 h-40 w-full resize-y rounded-[2px] border border-border bg-background p-2.5 font-mono text-[12.5px] text-muted-foreground"
            />
          </div>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <DesktopErrorBoundary>
      <App />
    </DesktopErrorBoundary>
  </React.StrictMode>
);
