import path from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { TUNNEL_PROVIDERS } from "./tunnel.js";

const require = createRequire(import.meta.url);
const { sanitizeProfileSlug } = require("../core/instance-coordination.cjs");

const flags = ["resume", "daemon", "foreground", "full-control", "read-only", "local-only", "help"];
const strings = [
  "port",
  "lang",
  "root",
  "profile",
  "instance",
  "tunnel",
  "cf-token",
  "cf-hostname",
  "frp-server",
  "frp-port",
  "frp-token",
  "frp-domain",
  "ts-authkey",
  "ts-hostname",
];
export const translate = lang => (en, zh, ja = en) => lang === "zh" ? zh : lang === "ja" ? ja : en;
function detectLang(locale) {
  if (/^zh(?:[_@.-]|$)/i.test(locale)) return "zh";
  if (/^ja(?:[_@.-]|$)/i.test(locale)) return "ja";
  return "en";
}
export function options(args, env = process.env) {
  const schema = Object.fromEntries(flags.map(key => [key, { type: "boolean" }]));
  schema.help.short = "h";
  schema.version = { type: "boolean", short: "v" };
  for (const key of strings) schema[key] = { type: "string" };
  const { values, positionals } = parseArgs({ args, options: schema, allowPositionals: true });
  const lang = values.lang ?? detectLang(env.LC_ALL || env.LANG || "");
  const t = translate(lang);
  if (!["en", "zh", "ja"].includes(lang)) throw Error("--lang zh|en|ja");
  if (values.daemon && values.foreground || values["read-only"] && values["full-control"])
    throw Error(t("Conflicting options", "参数冲突", "オプションが競合しています"));
  if (values.tunnel !== undefined && !TUNNEL_PROVIDERS.includes(values.tunnel))
    throw Error(t("Supported tunnels: ", "支持的通道: ", "対応トンネル: ") + TUNNEL_PROVIDERS.join("|"));
  const command = positionals.join(" ") || "start";
  if (!["start", "status", "url", "ui", "stop", "mesh install", "mesh uninstall", "service install", "service uninstall"].includes(command))
    throw Error(t("Unknown command", "未知命令", "不明なコマンド"));
  const overrides = {};
  if (values["local-only"]) overrides.tunnel = "local";
  if (values.tunnel) overrides.tunnel = values.tunnel;
  if (values["cf-token"]) overrides.cfToken = values["cf-token"];
  if (values["cf-hostname"]) overrides.cfHostname = values["cf-hostname"];
  if (values["frp-server"]) overrides.frpServer = values["frp-server"];
  if (values["frp-port"]) overrides.frpPort = Number(values["frp-port"]);
  if (values["frp-token"]) overrides.frpToken = values["frp-token"];
  if (values["frp-domain"]) overrides.frpDomain = values["frp-domain"];
  if (values["ts-authkey"]) overrides.tsAuthKey = values["ts-authkey"];
  if (values["ts-hostname"]) overrides.tsHostname = values["ts-hostname"];
  if (values.port !== undefined) {
    const port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) throw Error("--port 1..65535");
    overrides.port = port;
  }
  if (values.root !== undefined) {
    if (!values.root.trim()) throw Error("--root <path>");
    overrides.root = path.resolve(values.root);
  }
  if (values.daemon || values.foreground) overrides.daemon = !!values.daemon;
  if (values["read-only"] || values["full-control"]) overrides.mode = values["read-only"] ? "read" : "full";
  const rawProfile = values.profile ?? values.instance ?? env.LOCAL_MCP_PROFILE ?? "";
  if (rawProfile) {
    const profileSlug = sanitizeProfileSlug(rawProfile);
    if (profileSlug) overrides.profile = profileSlug;
  }
  return { command, lang, overrides, resume: values.resume, help: values.help, version: values.version,
    interactive: !positionals.length && Object.keys(values).every(key => key === "lang" || key === "profile" || key === "instance") };
}

export function helpText(t) {
  return [
    "LocalMCP CLI",
    t("Usage: localmcp [command] [options]", "用法: localmcp [命令] [参数]", "使い方: localmcp [コマンド] [オプション]"),
    "",
    "  start                       " + t("Start MCP", "启动 MCP", "MCP を起動"),
    "  status | url | ui | stop    " + t("Show status, URL, Web UI QR, or stop", "查看状态、地址、遥控二维码或停止", "状態・URL・Web UI QR 表示または停止"),
    "  mesh install | mesh uninstall",
    "  service install | service uninstall",
    "",
    "  --root PATH                 " + t("Working directory", "工作目录", "作業ディレクトリ"),
    "  --profile NAME              " + t("Isolated instance profile", "独立实例配置档案", "分離インスタンスプロファイル"),
    "  --read-only | --full-control",
    "  --tunnel MODE               " + t(
      "auto|local|tunnl_gg|localhost_run|cloudflare_quick|cloudflare_auth|frp_custom|tailscale_funnel",
      "通道: auto|local|tunnl_gg|localhost_run|cloudflare_quick|cloudflare_auth|frp_custom|tailscale_funnel",
      "トンネル: auto|local|tunnl_gg|localhost_run|cloudflare_quick|cloudflare_auth|frp_custom|tailscale_funnel"
    ),
    "  --ts-authkey KEY            " + t("Tailscale auth key (optional)", "Tailscale 授权密钥（选填）", "Tailscale 認証キー（任意）"),
    "  --ts-hostname NAME          " + t("Tailscale node hostname (optional)", "Tailscale 节点名称（选填）", "Tailscale ホスト名（任意）"),
    "  --port N                    " + t("Listening port", "监听端口", "待ち受けポート"),
    "  --local-only                " + t("Local loopback only (alias for --tunnel local)", "仅本机回环运行（--tunnel local 别名）", "ローカルのみ起動（--tunnel local の別名）"),
    "  --daemon | --foreground",
    "  --resume                    " + t("Use saved settings", "使用保存的配置", "保存済み設定で起動"),
    "  --lang zh|en|ja",
    "  -h, --help                  " + t("Show help", "查看帮助", "ヘルプを表示"),
    "  -v, --version               " + t("Show version", "查看版本", "バージョンを表示"),
    "",
    "  " + t(
      "Author: Tong Li (QuietPhoenix) · https://www.quietphoenix.top · https://github.com/ssesweb",
      "作者: Tong Li (QuietPhoenix) · https://www.quietphoenix.top · https://github.com/ssesweb",
      "作者: Tong Li (QuietPhoenix) · https://www.quietphoenix.top · https://github.com/ssesweb"
    ),
    "  " + t(
      "Contact (custom dev / opportunities): QQ Group 801123215 · WeChat Quiet_Phoenix · Email tongfeng5861#foxmail.com (# -> @)",
      "联系与合作（定制开发 / 技术交流 / 团队机会）: QQ 群 801123215 · 微信 Quiet_Phoenix · 邮箱 tongfeng5861#foxmail.com（# 换 @）",
      "お問い合わせ（受託開発・技術交流・採用）: QQ 801123215 · WeChat Quiet_Phoenix · Email tongfeng5861#foxmail.com (# -> @)"
    ),
  ].join("\n");
}

export async function menu(config, t, input = process.stdin, output = process.stdout, opts = {}) {
  const rl = createInterface({ input, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  const back = t("Back", "返回上一级", "戻る");
  const def = t(" (default)", "（默认）", "（デフォルト）");
  const mainItems = [
    t("Automatic full-control MCP", "自动全权限 MCP", "自動フル権限 MCP") + def,
    t("Custom MCP", "自定义 MCP", "カスタム MCP"),
  ];
  if (opts.running) {
    mainItems.push(t("Disconnect running instance", "断开当前连接", "実行中の接続を切断"));
  }
  const stages = {
    main: ["LocalMCP CLI", mainItems, 1],
    mode: [
      t("Permissions", "权限", "権限"),
      [t("Read only", "只读", "読み取り専用"), t("Read and write", "文件读写", "読み書き"), t("Full control", "完全控制", "フル権限") + def],
      3,
    ],
    root: [
      t("Directory", "目录", "ディレクトリ"),
      [t("Entire disk /", "全盘 /", "ディスク全体 /") + def, t("Current directory", "当前目录", "カレントディレクトリ"), t("Specify path", "指定路径", "パスを指定")],
      1,
    ],
    tunnel: [
      t("Tunnel", "通道", "トンネル"),
      [
        t("Smart route", "智能路由", "スマートルート") + def,
        t("Local only (no auth)", "仅本机（免鉴权）", "ローカルのみ（認証なし）"),
        "Tunnl.gg",
        "localhost.run",
        t("CF quick tunnel", "CF 临时隧道", "CF クイックトンネル"),
        t("CF account auth", "CF 账号授权", "CF アカウント認証"),
        t("Custom FRP", "自定义 FRP", "カスタム FRP"),
        t("Tailscale Funnel (free fixed URL)", "Tailscale Funnel（免费固定域名）", "Tailscale Funnel（無料固定URL）"),
      ],
      1,
    ],
    run: [t("Run", "运行", "実行モード"), [t("Background", "后台常驻", "バックグラウンド常駐") + def, t("Foreground", "前台运行", "フォアグラウンド実行")], 1],
  };
  const tunnelValues = ["auto", "local", "tunnl_gg", "localhost_run", "cloudflare_quick", "cloudflare_auth", "frp_custom", "tailscale_funnel"];
  const disk = path.parse(process.cwd()).root;
  let stage = "main", mode, root, rootChoice, tunnel = "auto";
  const extra = {};
  async function askLine(label) {
    output.write(label);
    const { value, done } = await lines.next();
    if (done) return null;
    return value.trim();
  }
  try {
    while (true) {
      if (stage === "path") {
        const val = await askLine(t("Path: ", "路径: ", "パス: "));
        if (val === null) return null;
        if (val === "0") stage = "root";
        else if (val) {
          root = path.resolve(val);
          stage = "tunnel";
        }
        continue;
      }
      if (stage === "cf_auth") {
        const token = await askLine(t("CF Token (0 to back): ", "CF Token（0 返回）: ", "CF Token（0 で戻る）: "));
        if (token === null) return null;
        if (token === "0") { stage = "tunnel"; continue; }
        const host = await askLine(t("Hostname (0 to back): ", "访问域名（0 返回）: ", "ホスト名（0 で戻る）: "));
        if (host === null) return null;
        if (host === "0") { stage = "tunnel"; continue; }
        if (token && host) { extra.cfToken = token; extra.cfHostname = host; stage = "run"; }
        continue;
      }
      if (stage === "frp_cfg") {
        const server = await askLine(t("FRP Server (0 to back): ", "FRP 服务器（0 返回）: ", "FRP サーバー（0 で戻る）: "));
        if (server === null) return null;
        if (server === "0") { stage = "tunnel"; continue; }
        const portVal = await askLine(t("FRP Port [7000] (0 to back): ", "FRP 端口 [7000]（0 返回）: ", "FRP ポート [7000]（0 で戻る）: "));
        if (portVal === null) return null;
        if (portVal === "0") { stage = "tunnel"; continue; }
        const token = await askLine(t("FRP Token (0 to back): ", "FRP Token（0 返回）: ", "FRP Token（0 で戻る）: "));
        if (token === null) return null;
        if (token === "0") { stage = "tunnel"; continue; }
        const domain = await askLine(t("Custom Domain (0 to back): ", "访问域名（0 返回）: ", "カスタムドメイン（0 で戻る）: "));
        if (domain === null) return null;
        if (domain === "0") { stage = "tunnel"; continue; }
        if (server && domain) {
          extra.frpServer = server;
          extra.frpPort = Number(portVal || 7000);
          extra.frpToken = token;
          extra.frpDomain = domain;
          stage = "run";
        }
        continue;
      }
      if (stage === "ts_cfg") {
        const authKey = await askLine(
          t(
            "TS_AUTHKEY (optional, Enter for browser login, 0 to back): ",
            "TS_AUTHKEY（选填，回车走浏览器登录，0 返回）: ",
            "TS_AUTHKEY（任意、Enterでブラウザ認証、0で戻る）: "
          )
        );
        if (authKey === null) return null;
        if (authKey === "0") { stage = "tunnel"; continue; }
        const host = await askLine(
          t(
            "Device hostname (optional, Enter for auto, 0 to back): ",
            "设备名（选填，回车自动生成，0 返回）: ",
            "デバイス名（任意、Enterで自動生成、0で戻る）: "
          )
        );
        if (host === null) return null;
        if (host === "0") { stage = "tunnel"; continue; }
        if (authKey) extra.tsAuthKey = authKey;
        if (host) extra.tsHostname = host;
        stage = "run";
        continue;
      }
      const [heading, items, fallback] = stages[stage];
      output.write(heading + "\n" + items.map((item, i) => "  " + (i + 1) + ". " + item).join("\n") +
        "\n  0. " + (stage === "main" ? t("Exit", "退出", "終了") : back) + "\n" + t("Choose", "选择", "選択") + " [" + fallback + "]: ");
      const { value, done } = await lines.next();
      if (done) return null;
      const answer = value.trim() || String(fallback);
      if (!/^\d+$/.test(answer) || Number(answer) > items.length) continue;
      const n = Number(answer);
      if (n === 0) {
        if (stage === "main") return null;
        stage = { mode: "main", root: "mode", tunnel: rootChoice === 3 ? "path" : "root", run: "tunnel" }[stage];
      } else if (stage === "main") {
        if (n === 1) return { ...config, mode: "full", root: disk, daemon: true, tunnel: "auto" };
        if (n === 3 && opts.running) return { action: "stop" };
        stage = "mode";
      } else if (stage === "mode") {
        mode = ["read", "write", "full"][n - 1];
        stage = "root";
      } else if (stage === "root") {
        rootChoice = n;
        root = n === 1 ? disk : process.cwd();
        stage = n === 3 ? "path" : "tunnel";
      } else if (stage === "tunnel") {
        tunnel = tunnelValues[n - 1];
        if (tunnel === "cloudflare_auth") stage = "cf_auth";
        else if (tunnel === "frp_custom") stage = "frp_cfg";
        else if (tunnel === "tailscale_funnel") stage = "ts_cfg";
        else stage = "run";
      } else return { ...config, ...extra, mode, root, daemon: n === 1, tunnel };
    }
  } finally { rl.close(); }
}
