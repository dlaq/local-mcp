import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const IPC_HELPER_CS = `using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class EverythingIpcHelper {
    const uint WM_USER = 0x0400;
    const uint WM_COPYDATA = 0x004A;
    const uint EVERYTHING_IPC_COPYDATAQUERYW = 2;
    const uint EVERYTHING_IPC_IS_DB_LOADED = 401;
    const uint EVERYTHING_IPC_FOLDER = 0x00000001;

    [StructLayout(LayoutKind.Sequential)]
    struct COPYDATASTRUCT {
        public IntPtr dwData;
        public int cbData;
        public IntPtr lpData;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MSG {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int ptX;
        public int ptY;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WNDCLASS {
        public uint style;
        public WndProc lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        public string lpszMenuName;
        public string lpszClassName;
    }

    delegate IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern ushort RegisterClass(ref WNDCLASS lpWndClass);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(int exStyle, string cls, string title, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);

    [DllImport("user32.dll")]
    static extern bool DestroyWindow(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, ref COPYDATASTRUCT lParam);

    [DllImport("user32.dll")]
    static extern bool ChangeWindowMessageFilterEx(IntPtr hWnd, uint msg, uint action, IntPtr changeInfo);

    [DllImport("user32.dll")]
    static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

    [DllImport("user32.dll")]
    static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    static extern IntPtr DispatchMessage(ref MSG lpMsg);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr GetModuleHandle(string lpModuleName);

    struct EntryItem {
        public string Path;
        public bool IsDirectory;
    }

    static readonly List<EntryItem> _items = new List<EntryItem>();
    static string _fileType = "file";
    static int _total = 0;
    static int _fetched = 0;
    static bool _done = false;

    static IntPtr MyWndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam) {
        if (msg == WM_COPYDATA) {
            var cds = Marshal.PtrToStructure<COPYDATASTRUCT>(lParam);
            if (cds.lpData != IntPtr.Zero && cds.cbData >= 28) {
                _total = Marshal.ReadInt32(cds.lpData, 8);
                int numItems = Marshal.ReadInt32(cds.lpData, 20);
                _fetched = numItems;
                for (int i = 0; i < numItems; i++) {
                    int itemOff = 28 + i * 12;
                    uint flags = (uint)Marshal.ReadInt32(cds.lpData, itemOff);
                    bool isDir = (flags & EVERYTHING_IPC_FOLDER) != 0;
                    if (_fileType == "file" && isDir) continue;
                    if (_fileType == "dir" && !isDir) continue;
                    int fnOff = Marshal.ReadInt32(cds.lpData, itemOff + 4);
                    int pathOff = Marshal.ReadInt32(cds.lpData, itemOff + 8);
                    string dir = Marshal.PtrToStringUni(IntPtr.Add(cds.lpData, pathOff)) ?? "";
                    string name = Marshal.PtrToStringUni(IntPtr.Add(cds.lpData, fnOff)) ?? "";
                    if (name.Length > 0) {
                        _items.Add(new EntryItem {
                            Path = dir.Length > 0 ? System.IO.Path.Combine(dir, name) : name,
                            IsDirectory = isDir
                        });
                    }
                }
            }
            _done = true;
            return (IntPtr)1;
        }
        return DefWindowProc(hWnd, msg, wParam, lParam);
    }

    static string EscapeJson(string s) {
        var sb = new StringBuilder(s.Length + 8);
        foreach (char c in s) {
            if (c == '\\\\') sb.Append("\\\\\\\\");
            else if (c == '"') sb.Append("\\\\\\"");
            else if (c == '\\r') sb.Append("\\\\r");
            else if (c == '\\n') sb.Append("\\\\n");
            else if (c == '\\t') sb.Append("\\\\t");
            else if (c < 0x20) sb.AppendFormat("\\\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        return sb.ToString();
    }

    public static int Main(string[] args) {
        Console.OutputEncoding = Encoding.UTF8;
        IntPtr target = FindWindow("EVERYTHING_TASKBAR_NOTIFICATION", null);
        if (target == IntPtr.Zero) return 2;
        IntPtr loaded = SendMessage(target, WM_USER, (IntPtr)EVERYTHING_IPC_IS_DB_LOADED, IntPtr.Zero);
        if (loaded == IntPtr.Zero) return 3;

        if (args.Length > 0 && args[0] == "--probe") {
            Console.Write("1");
            return 0;
        }

        string query = Environment.GetEnvironmentVariable("__MCP_EV_IPC_QUERY") ?? "";
        _fileType = (Environment.GetEnvironmentVariable("__MCP_EV_IPC_FILE_TYPE") ?? "file").Trim().ToLowerInvariant();
        if (_fileType != "dir" && _fileType != "any") _fileType = "file";
        int maxResults = 300;
        int.TryParse(Environment.GetEnvironmentVariable("__MCP_EV_IPC_MAX") ?? "300", out maxResults);
        if (maxResults < 1) maxResults = 1;
        if (maxResults > 5000) maxResults = 5000;
        uint offset = 0;
        uint.TryParse(Environment.GetEnvironmentVariable("__MCP_EV_IPC_OFFSET") ?? "0", out offset);

        string clsName = "LocalMcpIpc_" + Guid.NewGuid().ToString("N");
        WndProc proc = MyWndProc;
        var wc = new WNDCLASS { lpfnWndProc = proc, hInstance = GetModuleHandle(null), lpszClassName = clsName };
        RegisterClass(ref wc);
        IntPtr replyHwnd = CreateWindowEx(0, clsName, "", 0, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
        if (replyHwnd == IntPtr.Zero) return 4;
        ChangeWindowMessageFilterEx(replyHwnd, WM_COPYDATA, 1, IntPtr.Zero);

        try {
            byte[] searchBytes = Encoding.Unicode.GetBytes(query + "\\0");
            byte[] buf = new byte[20 + searchBytes.Length];
            BitConverter.GetBytes((uint)replyHwnd.ToInt64()).CopyTo(buf, 0);
            BitConverter.GetBytes((uint)1).CopyTo(buf, 4);
            BitConverter.GetBytes((uint)0).CopyTo(buf, 8);
            BitConverter.GetBytes(offset).CopyTo(buf, 12);
            BitConverter.GetBytes((uint)maxResults).CopyTo(buf, 16);
            searchBytes.CopyTo(buf, 20);

            IntPtr mem = Marshal.AllocHGlobal(buf.Length);
            try {
                Marshal.Copy(buf, 0, mem, buf.Length);
                var cds = new COPYDATASTRUCT {
                    dwData = (IntPtr)EVERYTHING_IPC_COPYDATAQUERYW,
                    cbData = buf.Length,
                    lpData = mem
                };
                IntPtr sent = SendMessage(target, WM_COPYDATA, replyHwnd, ref cds);
                if (sent == IntPtr.Zero) return 5;
                var start = Environment.TickCount;
                while (!_done && unchecked(Environment.TickCount - start) < 2500) {
                    MSG m;
                    if (PeekMessage(out m, replyHwnd, 0, 0, 1)) {
                        TranslateMessage(ref m);
                        DispatchMessage(ref m);
                    } else {
                        System.Threading.Thread.Sleep(1);
                    }
                }
            } finally {
                Marshal.FreeHGlobal(mem);
            }
        } finally {
            DestroyWindow(replyHwnd);
        }
        GC.KeepAlive(proc);
        if (!_done) return 6;

        var outSb = new StringBuilder();
        outSb.Append("{\\"total\\":");
        outSb.Append(_total);
        outSb.Append(",\\"fetched\\":");
        outSb.Append(_fetched);
        outSb.Append(",\\"paths\\":[");
        for (int i = 0; i < _items.Count; i++) {
            if (i > 0) outSb.Append(',');
            outSb.Append('"');
            outSb.Append(EscapeJson(_items[i].Path));
            outSb.Append('"');
        }
        outSb.Append("],\\"items\\":[");
        for (int i = 0; i < _items.Count; i++) {
            if (i > 0) outSb.Append(',');
            outSb.Append("{\\"path\\":\\"");
            outSb.Append(EscapeJson(_items[i].Path));
            outSb.Append("\\",\\"isDirectory\\":");
            outSb.Append(_items[i].IsDirectory ? "true" : "false");
            outSb.Append('}');
        }
        outSb.Append("]}");
        Console.Write(outSb.ToString());
        return 0;
    }
}
`;

const HELPER_HASH = createHash("sha256").update(IPC_HELPER_CS).digest("hex").slice(0, 12);
let cachedHelperExe = null;
let cachedProbe = { checkedAt: 0, available: false };

function findCscExe() {
  const windir = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const candidates = [
    path.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  return candidates.find((p) => existsSync(p)) || "";
}

export function ensureEverythingIpcHelper(baseDir = "") {
  if (process.platform !== "win32") return "";
  if (cachedHelperExe !== null) return cachedHelperExe;

  const rootDir = baseDir || path.join(process.env.LOCALAPPDATA || os.tmpdir(), "local-mcp", "everything");
  const exePath = path.join(rootDir, `everything-ipc-${HELPER_HASH}.exe`);
  if (existsSync(exePath)) {
    cachedHelperExe = exePath;
    return exePath;
  }

  const csc = findCscExe();
  if (!csc) {
    cachedHelperExe = "";
    return "";
  }

  try {
    mkdirSync(rootDir, { recursive: true });
    const csPath = path.join(rootDir, `everything-ipc-${HELPER_HASH}.cs`);
    if (!existsSync(csPath) || readFileSync(csPath, "utf8") !== IPC_HELPER_CS) {
      writeFileSync(csPath, IPC_HELPER_CS, "utf8");
    }
    execFileSync(csc, ["/nologo", "/optimize+", "/target:exe", `/out:${exePath}`, csPath], {
      timeout: 10000,
      windowsHide: true,
      stdio: "ignore",
    });
    cachedHelperExe = existsSync(exePath) ? exePath : "";
  } catch {
    cachedHelperExe = "";
  }
  return cachedHelperExe;
}

export async function probeSystemEverythingIpc(baseDir = "") {
  if (process.platform !== "win32") return false;
  if (process.env.LOCAL_MCP_DISABLE_EVERYTHING_IPC === "1") return false;
  if (process.env.LOCAL_MCP_FORCE_IPC_SEARCH !== "1" && (process.env.NODE_TEST_CONTEXT || process.env.CI)) {
    return false;
  }
  const now = Date.now();
  if (now - cachedProbe.checkedAt < 15_000) return cachedProbe.available;

  const helper = ensureEverythingIpcHelper(baseDir);
  if (!helper) {
    cachedProbe = { checkedAt: now, available: false };
    return false;
  }
  try {
    const { stdout } = await execFileAsync(helper, ["--probe"], {
      timeout: 1500,
      windowsHide: true,
    });
    const ok = String(stdout || "").trim() === "1";
    cachedProbe = { checkedAt: now, available: ok };
    return ok;
  } catch {
    cachedProbe = { checkedAt: now, available: false };
    return false;
  }
}

export async function querySystemEverythingIpc({ query, maxResults = 300, offset = 0, fileType = "file", baseDir = "" } = {}) {
  if (process.platform !== "win32") return null;
  if (process.env.LOCAL_MCP_DISABLE_EVERYTHING_IPC === "1") return null;
  if (process.env.LOCAL_MCP_FORCE_IPC_SEARCH !== "1" && (process.env.NODE_TEST_CONTEXT || process.env.CI)) {
    return null;
  }
  const helper = ensureEverythingIpcHelper(baseDir);
  if (!helper) return null;

  const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
  try {
    const { stdout } = await execFileAsync(helper, [], {
      timeout: 3500,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        __MCP_EV_IPC_QUERY: String(query || ""),
        __MCP_EV_IPC_MAX: String(maxResults || 300),
        __MCP_EV_IPC_OFFSET: String(safeOffset),
        __MCP_EV_IPC_FILE_TYPE: String(fileType || "file"),
      },
    });
    const parsed = JSON.parse(String(stdout || "{}"));
    if (!parsed || !Array.isArray(parsed.paths)) return null;
    const items = Array.isArray(parsed.items)
      ? parsed.items
          .filter((entry) => entry && typeof entry.path === "string" && entry.path.length > 0)
          .map((entry) => ({
            fullPath: entry.path,
            isDirectory: Boolean(entry.isDirectory),
            mtimeMs: null,
            birthtimeMs: null,
            size: entry.isDirectory ? 0 : null,
          }))
      : parsed.paths.map((fullPath) => ({
          fullPath,
          isDirectory: fileType === "dir",
          mtimeMs: null,
          birthtimeMs: null,
          size: fileType === "dir" ? 0 : null,
        }));
    const parsedTotal = Number(parsed.total);
    cachedProbe = { checkedAt: Date.now(), available: true };
    return {
      engine: "everything",
      paths: parsed.paths,
      items,
      rawTotal: Number.isFinite(parsedTotal) && parsedTotal >= 0 ? parsedTotal : null,
      rawFetchedCount: Number.isFinite(Number(parsed.fetched)) ? Number(parsed.fetched) : items.length,
      authoritativeZero: true,
      engineSortedBy: null,
    };
  } catch {
    cachedProbe = { checkedAt: Date.now(), available: false };
    return null;
  }
}
