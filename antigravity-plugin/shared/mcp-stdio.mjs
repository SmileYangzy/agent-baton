import readline from "node:readline";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

// A tool handler may attach a function under this key to its result: it runs once that result has been written to
// stdout without error (e.g. remove queued items only after their text has actually been handed back).
export const MCP_AFTER_SEND = Symbol.for("agent-baton.mcp.afterSend");

export function startMcpStdioServer({ name, version, instructions = "", tools = [], handlers = {} }) {
  const send = (obj, onWritten = null) => {
    process.stdout.write(JSON.stringify(obj) + "\n", onWritten ? (err) => onWritten(err || null) : undefined);
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== "object") return;
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }

    if (method === "initialize") {
      if (!isRequest) return;
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : "2025-03-26";
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name, version },
          ...(instructions ? { instructions } : {}),
        },
      });
      return;
    }

    if (method === "ping") {
      if (isRequest) send({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      if (!isRequest) return;
      send({
        jsonrpc: "2.0",
        id,
        result: { tools },
      });
      return;
    }

    if (method === "tools/call") {
      if (!isRequest) return;
      const toolName = params?.name;
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      const handler = handlers[toolName];
      if (!handler) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
          },
        });
        return;
      }
      try {
        const meta = params?._meta && typeof params._meta === "object" ? params._meta : null;
        const value = await handler(args, { meta, rawParams: params });
        const afterSend = value && typeof value === "object" && typeof value[MCP_AFTER_SEND] === "function" ? value[MCP_AFTER_SEND] : null;
        const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
          },
        }, afterSend ? (err) => { if (!err) Promise.resolve().then(afterSend).catch(() => {}); } : null);
      } catch (err) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
          },
        });
      }
      return;
    }

    if (isRequest) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      process.stderr.write(`[${name}] Failed to parse JSON-RPC line: ${err.message}\n`);
      return;
    }
    void handleMessage(msg).catch((err) => {
      process.stderr.write(`[${name}] Unhandled error: ${err?.stack || err}\n`);
    });
  });

  rl.on("close", () => {
    process.exit(0);
  });
}
