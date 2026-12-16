import { createHash, randomBytes } from "node:crypto";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";

export const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_KEEPALIVE_MS = 25_000;
const MAX_HTTP_UPGRADE_HEADER_BYTES = 16 * 1024;

/**
 * Compute RFC 6455 Sec-WebSocket-Accept response header value.
 */
export function computeWebSocketAccept(wsKey) {
  return createHash("sha1").update(String(wsKey || "").trim() + WS_GUID).digest("base64");
}

/**
 * Encode a single RFC 6455 WebSocket frame (unmasked by default, optionally masked for client frames).
 */
export function encodeWsFrame(opcode, payloadBuf, { masked = false } = {}) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
  const len = payload.length;
  const maskBit = masked ? 0x80 : 0x00;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) {
    return Buffer.concat([header, payload]);
  }
  const mask = randomBytes(4);
  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    maskedPayload[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, maskedPayload]);
}

/**
 * Manage an upgraded server-side RFC 6455 WebSocket connection over a raw net/tls socket.
 */
export function createServerWsConnection(
  socket,
  initialHead,
  {
    maxMessageBytes = DEFAULT_MAX_WS_MESSAGE_BYTES,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
    maskOutgoing = false,
    onText,
    onBinary,
    onPong,
    onClose,
  } = {}
) {
  let buffer = initialHead && initialHead.length > 0 ? Buffer.from(initialHead) : Buffer.alloc(0);
  let fragChunks = [];
  let fragOpcode = 0;
  let closed = false;
  const maxBytes = Math.max(1024, Number(maxMessageBytes) || DEFAULT_MAX_WS_MESSAGE_BYTES);

  try {
    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, 10_000);
  } catch {}

  const sendFrame = (opcode, payload) => {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(encodeWsFrame(opcode, payload, { masked: maskOutgoing }));
      return true;
    } catch {
      return false;
    }
  };

  let pingTimer = null;
  let currentKeepaliveMs = Math.max(0, Number(keepaliveMs) || 0);

  const resetKeepaliveTimer = (nextMs) => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    currentKeepaliveMs = Math.max(0, Number(nextMs) || 0);
    if (!closed && currentKeepaliveMs > 0) {
      pingTimer = setInterval(() => {
        sendFrame(0x9, Buffer.from(String(Date.now()), "utf8"));
      }, currentKeepaliveMs);
      pingTimer.unref?.();
    }
  };

  const close = (code = 1000, reason = "") => {
    if (closed) return;
    closed = true;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    try {
      const reasonBuf = reason ? Buffer.from(String(reason).slice(0, 120), "utf8") : Buffer.alloc(0);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      if (reasonBuf.length > 0) reasonBuf.copy(body, 2);
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWsFrame(0x8, body, { masked: maskOutgoing }));
      }
    } catch {}
    try {
      socket.end();
      socket.destroy();
    } catch {}
    onClose?.(code, reason);
  };

  resetKeepaliveTimer(currentKeepaliveMs);

  const processBuffer = () => {
    while (!closed && buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(maxBytes)) {
          close(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > maxBytes) {
        close(1009);
        return;
      }

      if ((opcode & 0x08) !== 0 && (!fin || payloadLen > 125)) {
        close(1002);
        return;
      }

      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + payloadLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const start = offset + 4;
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = buffer[start + i] ^ mask[i & 3];
        }
      } else {
        buffer.copy(payload, 0, offset, offset + payloadLen);
      }

      buffer = buffer.subarray(offset + maskBytes + payloadLen);

      if (opcode === 0x8) {
        let closeCode = 1000;
        let closeReason = "";
        if (payload.length >= 2) {
          closeCode = payload.readUInt16BE(0);
          if (payload.length > 2) closeReason = payload.subarray(2).toString("utf8");
        }
        close(closeCode, closeReason);
        return;
      }
      if (opcode === 0x9) {
        sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        onPong?.(payload);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fragOpcode) {
          close(1002);
          return;
        }
        if (fin) {
          if (opcode === 0x1) onText?.(payload.toString("utf8"), api);
          else onBinary?.(payload, api);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
        }
      } else if (opcode === 0x0 && fragOpcode) {
        fragChunks.push(payload);
        const total = fragChunks.reduce((acc, c) => acc + c.length, 0);
        if (total > maxBytes) {
          close(1009);
          return;
        }
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const doneOpcode = fragOpcode;
          fragChunks = [];
          fragOpcode = 0;
          if (doneOpcode === 0x1) onText?.(full.toString("utf8"), api);
          else if (doneOpcode === 0x2) onBinary?.(full, api);
        }
      } else {
        close(1002);
        return;
      }
    }
  };

  socket.on("data", (chunk) => {
    if (closed) return;
    buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
    processBuffer();
  });
  socket.on("close", () => close(1000));
  socket.on("end", () => close(1000));
  socket.on("error", () => close(1006));

  const api = {
    get closed() {
      return closed;
    },
    socket,
    sendFrame,
    sendText(text) {
      return sendFrame(0x1, Buffer.from(String(text ?? ""), "utf8"));
    },
    sendBinary(buf) {
      return sendFrame(0x2, Buffer.isBuffer(buf) ? buf : Buffer.from(buf || ""));
    },
    sendJson(obj) {
      return sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
    },
    ping(payload = "") {
      return sendFrame(0x9, Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ""), "utf8"));
    },
    setKeepaliveMs(nextMs) {
      resetKeepaliveTimer(nextMs);
    },
    close,
  };

  if (buffer.length > 0) {
    queueMicrotask(() => {
      if (!closed && buffer.length > 0) processBuffer();
    });
  }

  return api;
}

function parseHttpHeadersBlock(blockText) {
  const lines = blockText.split("\r\n");
  const firstLine = lines[0] || "";
  const headers = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    headers[key] = val;
  }
  return { firstLine, headers };
}

function readHttpHeaderChunk(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let raw = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error("WebSocket HTTP upgrade timeout"));
    }, Math.max(200, timeoutMs));
    timer.unref?.();

    const finish = (err, res = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onErr);
      socket.removeListener("close", onClose);
      socket.removeListener("end", onClose);
      if (err) reject(err);
      else resolve(res);
    };

    const onErr = (err) => finish(err || new Error("Socket error during WebSocket upgrade"));
    const onClose = () => finish(new Error("Socket closed during WebSocket upgrade"));
    const onData = (chunk) => {
      raw = raw.length > 0 ? Buffer.concat([raw, chunk]) : chunk;
      const markerIdx = raw.indexOf("\r\n\r\n");
      if (markerIdx >= 0) {
        const headerText = raw.subarray(0, markerIdx).toString("latin1");
        const head = raw.subarray(markerIdx + 4);
        finish(null, { headerText, head });
        return;
      }
      if (raw.length > MAX_HTTP_UPGRADE_HEADER_BYTES) {
        finish(new Error("HTTP upgrade headers too large"));
      }
    };

    socket.on("data", onData);
    socket.on("error", onErr);
    socket.on("close", onClose);
    socket.on("end", onClose);
  });
}

/**
 * Perform client-side RFC 6455 HTTP Upgrade handshake over an already-connected net/tls socket.
 */
export async function upgradeRawSocketAsWsClient(
  socket,
  {
    hostHeader = "localhost",
    path = "/",
    headers = {},
    timeoutMs = 8000,
    maxMessageBytes = DEFAULT_MAX_WS_MESSAGE_BYTES,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
    onText,
    onBinary,
    onPong,
    onClose,
  } = {}
) {
  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = computeWebSocketAccept(wsKey);
  const reqLines = [
    `GET ${path || "/"} HTTP/1.1`,
    `Host: ${hostHeader}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${wsKey}`,
    "Sec-WebSocket-Version: 13",
  ];
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    const cleanKey = String(k).replace(/[\r\n:]+/g, "").trim();
    const cleanVal = String(v).replace(/[\r\n]+/g, " ").trim();
    if (cleanKey) reqLines.push(`${cleanKey}: ${cleanVal}`);
  }
  reqLines.push("", "");

  const headerPromise = readHttpHeaderChunk(socket, timeoutMs);
  socket.write(reqLines.join("\r\n"));
  const { headerText, head } = await headerPromise;
  const { firstLine, headers: resHeaders } = parseHttpHeadersBlock(headerText);
  const statusMatch = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
  const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
  if (statusCode !== 101) {
    throw new Error(`WebSocket upgrade rejected with HTTP ${statusCode || "invalid"}`);
  }
  if (String(resHeaders["sec-websocket-accept"] || "").trim() !== expectedAccept) {
    throw new Error("Invalid Sec-WebSocket-Accept header");
  }
  return createServerWsConnection(socket, head, {
    maxMessageBytes,
    keepaliveMs,
    maskOutgoing: true,
    onText,
    onBinary,
    onPong,
    onClose,
  });
}

/**
 * Accept an incoming RFC 6455 HTTP Upgrade handshake directly on a raw TCP socket (used for simultaneous open).
 */
export async function acceptRawSocketUpgrade(
  socket,
  { timeoutMs = 5000, expectedPath = "", extraHeaders = {}, ...wsOptions } = {}
) {
  const { headerText, head } = await readHttpHeaderChunk(socket, timeoutMs);
  const { firstLine, headers } = parseHttpHeadersBlock(headerText);
  const reqMatch = firstLine.match(/^GET\s+(\S+)\s+HTTP\/1\.[01]$/i);
  if (!reqMatch) {
    try {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
    } catch {}
    return null;
  }
  if (expectedPath) {
    const reqUrl = new URL(reqMatch[1], "http://localhost");
    if (reqUrl.pathname !== expectedPath) {
      try {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {}
      return null;
    }
  }
  return acceptWebSocketUpgrade({ headers }, socket, head, { extraHeaders, ...wsOptions });
}

/**
 * Open an outbound RFC 6455 WebSocket client connection over ws:// or wss:// with optional localAddress/localPort/family.
 */
export async function connectWebSocket(
  targetUrl,
  {
    headers = {},
    timeoutMs = 8000,
    localAddress,
    localPort,
    family,
    rejectUnauthorized = true,
    servername,
    maxMessageBytes = DEFAULT_MAX_WS_MESSAGE_BYTES,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
    onText,
    onBinary,
    onPong,
    onClose,
  } = {}
) {
  const parsed = typeof targetUrl === "string" ? new URL(targetUrl) : targetUrl;
  const isTls = parsed.protocol === "wss:";
  if (!isTls && parsed.protocol !== "ws:") {
    throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`);
  }
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port ? Number(parsed.port) : isTls ? 443 : 80;
  const reqPath = `${parsed.pathname || "/"}${parsed.search || ""}`;
  const hostHeader = parsed.host || (rawHost.includes(":") ? `[${rawHost}]:${port}` : `${rawHost}:${port}`);
  const inferredFamily = family || (rawHost.includes(":") ? 6 : undefined);

  const socket = await new Promise((resolve, reject) => {
    let settled = false;
    const connectOpts = {
      host: rawHost,
      port,
      ...(localAddress ? { localAddress } : {}),
      ...(localPort ? { localPort } : {}),
      ...(inferredFamily ? { family: inferredFamily } : {}),
      ...(isTls
        ? {
            rejectUnauthorized,
            servername: servername || (!rawHost.includes(":") && !/^\d+\.\d+\.\d+\.\d+$/.test(rawHost) ? rawHost : undefined),
          }
        : {}),
    };

    const rawSock = isTls ? tlsConnect(connectOpts) : netConnect(connectOpts);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { rawSock.destroy(); } catch {}
      reject(new Error(`WebSocket connect timeout after ${timeoutMs}ms`));
    }, Math.max(200, timeoutMs));
    timer.unref?.();

    const readyEvent = isTls ? "secureConnect" : "connect";
    const onReady = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rawSock.removeListener("error", onErr);
      resolve(rawSock);
    };
    const onErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rawSock.removeListener(readyEvent, onReady);
      try { rawSock.destroy(); } catch {}
      reject(err || new Error("WebSocket connect failed"));
    };
    rawSock.once(readyEvent, onReady);
    rawSock.once("error", onErr);
  });

  try {
    return await upgradeRawSocketAsWsClient(socket, {
      hostHeader,
      path: reqPath,
      headers,
      timeoutMs,
      maxMessageBytes,
      keepaliveMs,
      onText,
      onBinary,
      onPong,
      onClose,
    });
  } catch (err) {
    try { socket.destroy(); } catch {}
    throw err;
  }
}

/**
 * Validate WebSocket Upgrade request headers, complete HTTP 101 handshake, and return connection wrapper.
 */
export function acceptWebSocketUpgrade(req, socket, head, { extraHeaders = {}, ...wsOptions } = {}) {
  const upgradeHdr = String(req.headers.upgrade || "").trim().toLowerCase();
  const wsKey = req.headers["sec-websocket-key"];
  if (!upgradeHdr.includes("websocket") || !wsKey || typeof wsKey !== "string" || !wsKey.trim()) {
    try {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
    } catch {}
    return null;
  }

  const accept = computeWebSocketAccept(wsKey);
  const lines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v !== undefined && v !== null) {
      lines.push(`${k}: ${v}`);
    }
  }
  lines.push("", "");
  try {
    socket.write(lines.join("\r\n"));
  } catch {
    try { socket.destroy(); } catch {}
    return null;
  }

  return createServerWsConnection(socket, head, wsOptions);
}
