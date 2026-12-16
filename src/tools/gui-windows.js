import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";
import { runPowerShell } from "./system.js";

const VK_MAP = new Map(
  Object.entries({
    BACKSPACE: 0x08,
    TAB: 0x09,
    ENTER: 0x0d,
    RETURN: 0x0d,
    SHIFT: 0x10,
    CTRL: 0x11,
    CONTROL: 0x11,
    ALT: 0x12,
    PAUSE: 0x13,
    CAPSLOCK: 0x14,
    CAPS_LOCK: 0x14,
    ESC: 0x1b,
    ESCAPE: 0x1b,
    SPACE: 0x20,
    PAGEUP: 0x21,
    PAGE_UP: 0x21,
    PAGEDOWN: 0x22,
    PAGE_DOWN: 0x22,
    END: 0x23,
    HOME: 0x24,
    LEFT: 0x25,
    UP: 0x26,
    RIGHT: 0x27,
    DOWN: 0x28,
    PRINTSCREEN: 0x2c,
    PRINT_SCREEN: 0x2c,
    INSERT: 0x2d,
    INS: 0x2d,
    DELETE: 0x2e,
    DEL: 0x2e,
    WIN: 0x5b,
    WINDOWS: 0x5b,
    META: 0x5b,
    COMMAND: 0x5b,
    NUMLOCK: 0x90,
    NUM_LOCK: 0x90,
    SCROLLLOCK: 0x91,
    SCROLL_LOCK: 0x91,
  })
);
for (let i = 1; i <= 24; i += 1) {
  VK_MAP.set(`F${i}`, 0x6f + i);
}

function resolveVirtualKey(key) {
  const norm = String(key || "").trim().toUpperCase().replace(/\s+/g, "_");
  if (/^[A-Z0-9]$/.test(norm)) return norm.charCodeAt(0);
  if (VK_MAP.has(norm)) return VK_MAP.get(norm);
  throw new Error(`Unsupported Windows key "${key}". Use names like CTRL, ALT, WIN, ENTER, ESC, A, 1, or F5.`);
}

export function createWindowsGuiTools({ config, auth }) {
  return [
    {
      name: "get_cursor_position",
      title: "Get cursor position",
      description: "Get Windows cursor coordinates.",
      inputSchema: {
        type: "object",
        properties: { control_pin: { type: "string" } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Reading cursor position", "Cursor position ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_GUI", config.state.allowGui, args.control_pin, authContext);
        const res = await runPowerShell(
          `Add-Type -AssemblyName System.Windows.Forms; $p = [System.Windows.Forms.Cursor]::Position; Write-Output "$($p.X),$($p.Y)"`,
          { config, timeoutMs: 5000, sta: true }
        );
        const [x, y] = res.stdout.text.trim().split(",").map(Number);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          throw new Error("Could not read Windows cursor position.");
        }
        const payload = { x, y };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "move_mouse",
      title: "Move mouse",
      description: "Move Windows cursor to (x, y).",
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "integer", minimum: -32768, maximum: 32767 },
          y: { type: "integer", minimum: -32768, maximum: 32767 },
          control_pin: { type: "string" },
        },
        required: ["x", "y"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Moving mouse", "Mouse moved", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_GUI", config.state.allowGui, args.control_pin, authContext);
        await runPowerShell(
          `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point([int]$env:LMCP_X, [int]$env:LMCP_Y)`,
          { config, timeoutMs: 5000, sta: true, env: { LMCP_X: String(args.x), LMCP_Y: String(args.y) } }
        );
        const payload = { ok: true, x: Number(args.x), y: Number(args.y) };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "mouse_click",
      title: "Mouse click",
      description: "Click Windows screen coordinates (x, y).",
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "integer", minimum: -32768, maximum: 32767 },
          y: { type: "integer", minimum: -32768, maximum: 32767 },
          button: { type: "string", enum: ["left", "right", "middle"] },
          clicks: { type: "integer", minimum: 1, maximum: 3 },
          control_pin: { type: "string" },
        },
        required: ["x", "y"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Clicking mouse", "Mouse click finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_GUI", config.state.allowGui, args.control_pin, authContext);
        const button = args.button || "left";
        const clicks = Math.min(Math.max(Number(args.clicks ?? 1) || 1, 1), 3);
        const flags = {
          left: { down: 0x0002, up: 0x0004 },
          right: { down: 0x0008, up: 0x0010 },
          middle: { down: 0x0020, up: 0x0040 },
        }[button];
        if (!flags) throw new Error(`Unsupported mouse button "${button}".`);

        await runPowerShell(
          `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class LocalMcpMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
}
"@
[LocalMcpMouse]::SetCursorPos([int]$env:LMCP_X, [int]$env:LMCP_Y) | Out-Null
Start-Sleep -Milliseconds 50
for ($i = 0; $i -lt [int]$env:LMCP_CLICKS; $i++) {
  [LocalMcpMouse]::mouse_event([uint32]$env:LMCP_DOWN, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 35
  [LocalMcpMouse]::mouse_event([uint32]$env:LMCP_UP, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 80
}
`,
          {
            config,
            timeoutMs: 10000,
            env: {
              LMCP_X: String(args.x),
              LMCP_Y: String(args.y),
              LMCP_DOWN: String(flags.down),
              LMCP_UP: String(flags.up),
              LMCP_CLICKS: String(clicks),
            },
          }
        );
        const payload = { ok: true, x: Number(args.x), y: Number(args.y), button, clicks };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "press_keys",
      title: "Press keys",
      description: "Send key chord to active Windows window (such as ['CTRL','L']).",
      inputSchema: {
        type: "object",
        properties: {
          keys: { type: "array", items: { type: "string" }, minItems: 1 },
          holdMs: { type: "integer", minimum: 10, maximum: 2000 },
          control_pin: { type: "string" },
        },
        required: ["keys"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Pressing keys", "Key press finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_GUI", config.state.allowGui, args.control_pin, authContext);
        if (!Array.isArray(args.keys) || args.keys.length === 0) {
          throw new Error("keys must be a non-empty array.");
        }
        const codes = args.keys.map(resolveVirtualKey);
        const holdMs = Math.min(Math.max(Number(args.holdMs ?? 60) || 60, 10), 2000);
        await runPowerShell(
          `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class LocalMcpKeyboard {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extraInfo);
}
"@
$codes = $env:LMCP_KEYS -split "," | ForEach-Object { [byte]$_ }
foreach ($c in $codes) { [LocalMcpKeyboard]::keybd_event($c, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 20 }
Start-Sleep -Milliseconds ([int]$env:LMCP_HOLD)
[array]::Reverse($codes)
foreach ($c in $codes) { [LocalMcpKeyboard]::keybd_event($c, 0, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 20 }
`,
          { config, timeoutMs: 10000, env: { LMCP_KEYS: codes.join(","), LMCP_HOLD: String(holdMs) } }
        );
        const payload = { ok: true, keys: args.keys, holdMs };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "type_text",
      title: "Type text",
      description: "Paste UTF-8 text into active Windows app.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string" },
          restoreClipboard: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Typing text", "Text typed", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_GUI", config.state.allowGui, args.control_pin, authContext);
        const text = String(args.text ?? "");
        if (Buffer.byteLength(text, "utf8") > 16000) {
          throw new Error("type_text is limited to 16KB of UTF-8 text. Use write_file for larger content.");
        }
        const restore = args.restoreClipboard !== false;
        await runPowerShell(
          `
Add-Type -AssemblyName System.Windows.Forms
$text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:LMCP_TEXT_B64))
$had = [System.Windows.Forms.Clipboard]::ContainsText()
$prev = if ($had) { [System.Windows.Forms.Clipboard]::GetText() } else { "" }
[System.Windows.Forms.Clipboard]::SetText($text)
Start-Sleep -Milliseconds 80
[System.Windows.Forms.SendKeys]::SendWait("^v")
Start-Sleep -Milliseconds 300
if ($env:LMCP_RESTORE -eq "1" -and $had) { [System.Windows.Forms.Clipboard]::SetText($prev) }
`,
          {
            config,
            timeoutMs: 15000,
            sta: true,
            env: {
              LMCP_TEXT_B64: Buffer.from(text, "utf8").toString("base64"),
              LMCP_RESTORE: restore ? "1" : "0",
            },
          }
        );
        const payload = { ok: true, length: text.length, restoreClipboard: restore };
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
