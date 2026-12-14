#!/usr/bin/env node
// test-harness.mjs
// 本地 MCP App Mock Host 宿主页：模拟 Antigravity 宿主 postMessage JSON-RPC 协议，
// 并将 tools/call 实时桥接到真实的 server/index.mjs，支持在真实浏览器中进行端到端视觉与交互测试。

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const APP_HTML_PATH = path.join(PLUGIN_ROOT, "ui", "index.html");
const PORT = Number(process.env.HARNESS_PORT || 18765);

// 启动真实 MCP Server 子进程并建立 JSON-RPC 桥接
const mcpProc = spawn("bash", [path.join(PLUGIN_ROOT, "bin", "start-server.sh")], {
  stdio: ["pipe", "pipe", "pipe"],
});

let nextRpcId = 1;
const pending = new Map();
let stdoutBuf = "";

mcpProc.stdout.on("data", (chunk) => {
  stdoutBuf += chunk.toString("utf8");
  const lines = stdoutBuf.split("\n");
  stdoutBuf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    } catch {}
  }
});

function callMcp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++;
    pending.set(id, { resolve, reject });
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`MCP timeout: ${method}`));
      }
    }, 15_000);
  });
}

// 完成 MCP initialize 握手
await callMcp("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "mock-host-harness", version: "1.0.0" },
});
mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Antigravity MCP App Mock Host — iOS Simulator E2E</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #090b10; color: #e2e8f0; font-family: -apple-system, system-ui, sans-serif; height: 100vh; display: flex; flex-direction: column; }
    .bar { display: flex; align-items: center; gap: 8px; padding: 8px 14px; background: #141821; border-bottom: 1px solid rgba(255,255,255,0.08); font-size: 12px; }
    .bar button { background: #232a3b; color: #e2e8f0; border: 1px solid rgba(255,255,255,0.12); border-radius: 6px; padding: 4px 10px; cursor: pointer; font-size: 11.5px; }
    .bar button.active { background: #3b82f6; border-color: #3b82f6; color: #fff; }
    .viewport-wrap { flex: 1; display: flex; justify-content: center; align-items: stretch; gap: 14px; padding: 14px; overflow: hidden; }
    iframe { height: 100%; width: 460px; border: 1px solid rgba(255,255,255,0.14); border-radius: 12px; background: #0e1015; transition: width 160ms ease; }
    #log { margin-left: auto; color: #94a3b8; font-size: 11px; max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  </style>
</head>
<body>
  <div class="bar">
    <strong>Mock Host</strong>
    <button data-w="420" class="active">窄侧边栏 (420px)</button>
    <button data-w="620">中栏 (620px)</button>
    <button data-w="960">宽屏 (960px)</button>
    <button id="btn-dual">开启双项目窗口并排</button>
    <button id="btn-theme">切亮色主题</button>
    <span id="log">等待 iframe 握手...</span>
  </div>
  <div id="vp-wrap" class="viewport-wrap">
    <iframe id="app-frame" src="/app.html"></iframe>
  </div>
  <script>
    const frame = document.getElementById("app-frame");
    const logEl = document.getElementById("log");
    let theme = "dark";

    const THEMES = {
      dark: {
        "--color-background-primary": "#0e1015",
        "--color-background-secondary": "#161922",
        "--color-background-tertiary": "#1f2430",
        "--color-text-primary": "#f3f5f8",
        "--color-text-secondary": "#98a2b3",
        "--color-text-tertiary": "#667085",
        "--color-border-primary": "rgba(255,255,255,0.09)",
        "--color-border-secondary": "rgba(255,255,255,0.05)",
      },
      light: {
        "--color-background-primary": "#f8fafc",
        "--color-background-secondary": "#ffffff",
        "--color-background-tertiary": "#f1f5f9",
        "--color-text-primary": "#0f172a",
        "--color-text-secondary": "#475569",
        "--color-text-tertiary": "#64748b",
        "--color-border-primary": "rgba(15,23,42,0.12)",
        "--color-border-secondary": "rgba(15,23,42,0.06)",
      }
    };

    const getHostContext = () => ({
      theme,
      platform: "web",
      displayMode: "inline",
      locale: "zh-CN",
      styles: { variables: THEMES[theme] },
    });

    window.addEventListener("message", async (event) => {
      const msg = event.data;
      const srcWin = event.source || frame.contentWindow;
      if (!msg || msg.jsonrpc !== "2.0" || !srcWin) return;

      const reply = (result) => srcWin.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
      const replyErr = (message) => srcWin.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message } }, "*");

      if (msg.method === "ui/initialize") {
        logEl.textContent = "Handshake OK (ui/initialize)";
        reply({
          protocolVersion: msg.params?.protocolVersion || "2026-01-26",
          hostInfo: { name: "Antigravity Mock Host", version: "1.0.0" },
          hostCapabilities: { serverTools: {}, message: {}, updateModelContext: {}, openLinks: {} },
          hostContext: getHostContext(),
        });
        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        const res = await fetch("/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "open_simulator", arguments: { autoBoot: false } }),
        }).then((r) => r.json());
        srcWin.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: res.result }, "*");
        logEl.textContent = "已推送 open_simulator 初始快照";
        return;
      }

      if (msg.method === "tools/call") {
        try {
          const res = await fetch("/rpc", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: msg.params?.name, arguments: msg.params?.arguments || {} }),
          }).then((r) => r.json());
          if (res.error) replyErr(res.error);
          else reply(res.result);
        } catch (e) {
          replyErr(String(e));
        }
        return;
      }

      if (msg.method === "ui/update-model-context" || msg.method === "ui/message") {
        logEl.textContent = "Host 收到 " + msg.method;
        reply({});
        return;
      }
    });

    document.querySelectorAll("[data-w]").forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll("[data-w]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        document.querySelectorAll("iframe").forEach((f) => (f.style.width = btn.dataset.w + "px"));
      };
    });

    document.getElementById("btn-dual").onclick = (e) => {
      const existing = document.getElementById("app-frame-2");
      if (existing) {
        existing.remove();
        e.target.classList.remove("active");
        e.target.textContent = "开启双项目窗口并排";
      } else {
        const f2 = document.createElement("iframe");
        f2.id = "app-frame-2";
        f2.src = "/app.html";
        f2.style.width = frame.style.width || "420px";
        document.getElementById("vp-wrap").appendChild(f2);
        e.target.classList.add("active");
        e.target.textContent = "关闭第二窗口";
      }
    };

    document.getElementById("btn-theme").onclick = (e) => {
      theme = theme === "dark" ? "light" : "dark";
      e.target.textContent = theme === "dark" ? "切亮色主题" : "切暗色主题";
      document.querySelectorAll("iframe").forEach((f) => {
        f.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: getHostContext() }, "*");
      });
    };
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HARNESS_HTML);
    return;
  }
  if (req.url === "/app.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fs.readFileSync(APP_HTML_PATH, "utf8"));
    return;
  }
  if (req.url === "/rpc" && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      try {
        const { name, arguments: args } = JSON.parse(body);
        const result = await callMcp("tools/call", { name, arguments: args || {} });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end("Not Found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`HARNESS_READY http://127.0.0.1:${PORT}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    try { mcpProc.kill("SIGTERM"); } catch {}
    server.close();
    process.exit(0);
  });
}
