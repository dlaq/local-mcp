# LocalMCP CLI ガイド

[English](CLI.md) | [简体中文](CLI_ZH.md) | **日本語**

Linux サーバーやヘッドレス環境、ターミナルのみでの運用向けガイドです。デスクトップ版（MSI / DMG）にはランタイムが同梱されているため不要です。

## 1. 動作要件とインストール

**Node.js >= 24.0.0** が必要です。

```bash
npm i -g localmcp-cli
localmcp --version
```

グローバル導入なしで直接実行することもできます：`npx localmcp-cli`。

## 2. 起動方法

- **対話モード（初回推奨）**：

```bash
localmcp
```

- **バックグラウンド常駐（Daemon）**：

```bash
localmcp --daemon
```

- **読み取り専用モード**（指定フォルダの読み取りのみ許可、書き込み・コマンド実行は無効）：

```bash
localmcp --read-only --root . --daemon
```

- **フォアグラウンド実行**（Docker / コンテナ向け）：

```bash
localmcp --foreground
```

## 3. 日常管理コマンド

| コマンド | 説明 |
| :--- | :--- |
| `localmcp status` | 稼働中インスタンスの状態と PID を表示 |
| `localmcp url` | 現在の MCP 接続 URL を表示 |
| `localmcp ui` | リモートコンソール URL と端末 QR コードを表示 |
| `localmcp stop` | 稼働中のバックグラウンドインスタンスを停止 |
| `localmcp --resume` | 前回の設定で再起動 |

## 4. Linux 自動起動とローカルスキル連携

- **systemd ユーザーサービス登録**（Linux、`linger` 併用でログアウト時も自動起動）：

```bash
localmcp service install
localmcp service uninstall
```

- **ローカル AI スキルブリッジ（`localmcp-mesh`）の導入 / 削除**：

```bash
localmcp mesh install
localmcp mesh uninstall
```

## 5. 設定・ログとセキュリティ

- **保存先**：設定・PID・5 MiB ローテーションログは `~/.local-mcp/` に保存されます。
- **注意**：接続 URL には `secret-key` が含まれます。公開しないでください。テスト終了後は `localmcp stop` で停止してください。
