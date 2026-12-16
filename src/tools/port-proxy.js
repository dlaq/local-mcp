import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";

export function createPortProxyTools({ config, auth, portProxy }) {
  return [
    {
      name: "expose_port",
      title: "Expose local port preview",
      description: "Expose localhost port (mode='local') or reverse relay (mode='reverse') over active tunnel (open/list/close).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: toolMeta(
        "Exposing port preview...",
        "Port preview updated.",
        CONTROL_SECURITY_SCHEMES
      ),
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: { type: "string", enum: ["open", "list", "close"] },
          mode: { type: "string", enum: ["local", "reverse"] },
          port: { type: "integer", minimum: 1, maximum: 65535 },
          ttlMinutes: { type: "integer", minimum: 1, maximum: 120 },
          label: { type: "string", maxLength: 60 },
          token: { type: "string", maxLength: 64 },
          control_pin: { type: "string" },
        },
      },
      handler: async (args, { authContext }) => {
        if (!portProxy) {
          throw new Error("Port preview proxy is not initialized.");
        }
        const action = String(args.action || "open").trim().toLowerCase();
        if (action === "list") {
          auth.requireReadAuth(authContext);
          const tunnels = portProxy.list();
          const payload = { ok: true, count: tunnels.length, tunnels };
          return okResult(JSON.stringify(payload), payload);
        }
        auth.requireCapability("ALLOW_OPEN", config.state.allowOpen, args.control_pin, authContext);

        if (action === "close") {
          const payload = {
            ok: true,
            ...portProxy.close({ token: args.token, port: args.port }),
          };
          return okResult(JSON.stringify(payload), payload);
        }

        const mode = String(args.mode || "local").trim().toLowerCase();
        if (mode === "local" && args.port === undefined) {
          throw new Error("port is required when action='open' and mode='local'.");
        }
        const payload = {
          ok: true,
          ...portProxy.open({
            port: args.port,
            mode,
            ttlMinutes: args.ttlMinutes,
            label: args.label,
          }),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
