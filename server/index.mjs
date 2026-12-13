#!/usr/bin/env node
// index.mjs
// Antigravity iOS Simulator MCP Server
// 同时提供：
// 1. MCP App UI（右侧栏 aux_pane + 左侧全屏 global + 对话内联）
// 2. 面向 Antigravity Agent 的全套 iOS 模拟器操控与视觉调试工具
// 3. 本地高速 WebSocket 实时画面流与 HID 输入通道

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SimulatorManager, resolveSwipePreset } from "./sim-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

// 解析 --data_dir 参数
let dataDir = "";
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--data_dir=")) {
    dataDir = arg.slice("--data_dir=".length);
  }
}

const APP_URI = "ui://ios-simulator/app.html";
const APP_HTML_PATH = process.env.IOS_SIM_APP_HTML || path.join(PLUGIN_ROOT, "ui", "index.html");

const sim = new SimulatorManager({ pluginRoot: PLUGIN_ROOT, dataDir });

// 提前启动本地 WebSocket 桥接以获取端口，写入资源 CSP
const bridge = await sim.startBridgeServer();

const server = new McpServer(
  {
    name: "antigravity-ios-simulator",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

// ============================================================================
// 1. UI Resource 与 截图 Resource 注册
// ============================================================================

const UI_RESOURCE_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [
        `ws://127.0.0.1:${bridge.port}`,
        `http://127.0.0.1:${bridge.port}`,
      ],
    },
  },
};

server.registerResource(
  "ios-simulator-app",
  APP_URI,
  {
    title: "iOS Simulator",
    description: "无头镜像 iOS 模拟器交互面板与 UI 标注工具",
    mimeType: "text/html;profile=mcp-app",
    _meta: UI_RESOURCE_META,
  },
  async () => {
    let html = "";
    if (fs.existsSync(APP_HTML_PATH)) {
      html = fs.readFileSync(APP_HTML_PATH, "utf8");
    } else {
      html = `<!doctype html><html><body style="font-family:system-ui;padding:24px;"><h3>iOS Simulator UI 尚未构建</h3><p>请运行 npm run build:ui</p></body></html>`;
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: "text/html;profile=mcp-app",
          text: html,
          _meta: UI_RESOURCE_META,
        },
      ],
    };
  }
);

// 允许模型通过 resource_link 读取保存的截图或带标注图片
server.registerResource(
  "ios-simulator-screenshot",
  new ResourceTemplate("sim://screenshot/{id}", { list: undefined }),
  {
    title: "iOS Simulator Screenshot",
    description: "模拟器高清截图或带标注画面",
    mimeType: "image/png",
  },
  async (uri, { id }) => {
    const meta = sim.savedScreenshots.get(String(id));
    if (!meta || !fs.existsSync(meta.path)) {
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `未找到截图资源: ${id}`,
          },
        ],
      };
    }
    const data = fs.readFileSync(meta.path).toString("base64");
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: meta.mimeType,
          blob: data,
        },
      ],
    };
  }
);

// ============================================================================
// 2. 主面板入口 Tool (支持 aux_pane 右侧栏 + global 左侧栏全屏 + 对话内联)
// ============================================================================

async function buildViewSnapshot({ autoBoot = false, udid = "" } = {}) {
  const preflight = await sim.preflight();
  let devices = [];
  if (preflight.simctlOk) {
    devices = await sim.listDevices();
  }
  if (udid) {
    const target = devices.find((d) => d.udid === udid);
    if (target && target.state !== "Booted") {
      await sim.bootDevice(udid);
      devices = await sim.listDevices();
    } else if (target) {
      await sim.selectDevice(udid);
    }
  } else if (autoBoot && preflight.simctlOk && devices.length > 0 && !devices.some((d) => d.state === "Booted")) {
    try {
      await sim.bootDevice("");
      devices = await sim.listDevices();
    } catch {
      // 自动启动失败时不阻塞 UI 打开
    }
  }

  const hasBooted = devices.some((d) => d.state === "Booted");
  if (preflight.isMac && preflight.hasFullXcode && hasBooted) {
    await sim.ensureStreaming().catch(() => {});
    // 若尚未锚定活跃屏幕设备，最多微等 280ms 让 sim-capture 自动跳过无屏假死设备并锁定健康模拟器
    if (!sim.streamMeta.deviceUDID) {
      const deadline = Date.now() + 280;
      while (!sim.streamMeta.deviceUDID && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  }

  let appearance = "light";
  let slimInfo = null;
  if (hasBooted) {
    const activeTarget = udid || sim.targetUDID || sim.streamMeta.deviceUDID;
    [appearance, slimInfo] = await Promise.all([
      sim.getAppearance(activeTarget).catch(() => "light"),
      sim.getSlimInfo(activeTarget).catch(() => null),
    ]);
  }

  return {
    wsUrl: `ws://127.0.0.1:${bridge.port}/?token=${bridge.token}`,
    preflight,
    devices,
    streamMeta: sim.streamMeta,
    appearance,
    slimInfo,
    quality: sim.quality,
    maxFps: sim.maxFps,
    annotations: sim.annotations,
    reviews: sim.listReviews(),
  };
}

server.registerTool(
  "open_simulator",
  {
    title: "iOS Simulator",
    description:
      "在 Antigravity 侧边栏或全屏视图中打开无头镜像 iOS 模拟器，支持实时触控、键盘转发、深浅色切换、Deep Link、定位模拟以及 UI 区域标注直通对话。",
    inputSchema: {
      udid: z.string().optional().describe("可选：指定要连接或启动的模拟器 UDID"),
      autoBoot: z.boolean().optional().describe("若无已启动设备，是否自动启动首选 iPhone 模拟器"),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "iOS Simulator" },
          { type: "global", title: "iOS Simulator" },
        ],
      },
    },
  },
  async (args = {}) => {
    const snapshot = await buildViewSnapshot({
      udid: args?.udid || "",
      autoBoot: args?.autoBoot ?? true,
    });
    const booted = snapshot.devices.filter((d) => d.state === "Booted");
    const summary = booted.length
      ? `iOS Simulator 面板已就绪。当前已启动设备：${booted.map((d) => `${d.name} (${d.osVersion})`).join(", ")}。`
      : snapshot.preflight.hints.length
        ? `iOS Simulator 面板已打开，但检测到环境提示：${snapshot.preflight.hints.join("；")}`
        : "iOS Simulator 面板已打开，当前无运行中的模拟器，可在面板中一键启动。";

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: snapshot,
    };
  }
);

// ============================================================================
// 3. App-Only 内部工具（仅 MCP App 前端可调用，不暴露给模型）
// ============================================================================

const APP_ONLY_META = { ui: { visibility: ["app"] } };

server.registerTool(
  "app_get_state",
  {
    title: "获取模拟器实时状态",
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const snapshot = await buildViewSnapshot({ autoBoot: false });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
  "app_get_frame",
  {
    title: "降级获取最新视频帧（带序号去重）",
    inputSchema: {
      sinceSeq: z.number().optional(),
      viewportWidth: z.number().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sinceSeq = -1, viewportWidth } = {}) => {
    sim._cancelIdleStop();
    if (typeof viewportWidth === "number" && viewportWidth > 0) {
      sim.setMaxWidth(viewportWidth);
    }
    if (!sim.captureProc) {
      await sim.ensureStreaming().catch(() => {});
    }
    const unchanged = sim.frameSeq === sinceSeq && sim.frameSeq > 0;
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        meta: sim.streamMeta,
        seq: sim.frameSeq,
        unchanged,
        wsUrl: `ws://127.0.0.1:${bridge.port}/?token=${bridge.token}`,
        frameBase64: !unchanged && sim.latestFrame ? sim.latestFrame.toString("base64") : "",
        frameTime: sim.latestFrameTime,
      },
    };
  }
);

server.registerTool(
  "app_select_device",
  {
    title: "切换或启动目标模拟器",
    inputSchema: {
      udid: z.string().optional(),
      boot: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ udid, boot }) => {
    if (boot || !udid) {
      await sim.bootDevice(udid || "");
    } else {
      await sim.selectDevice(udid);
    }
    await sim.ensureStreaming().catch(() => {});
    const snapshot = await buildViewSnapshot({ autoBoot: false });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
  "app_shutdown_device",
  {
    title: "关闭模拟器",
    inputSchema: { udid: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ udid }) => {
    await sim.shutdownDevice(udid);
    const snapshot = await buildViewSnapshot({ autoBoot: false });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
  "app_shutdown_others",
  {
    title: "关闭除当前设备外的其他运行中模拟器",
    inputSchema: { keepUdid: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ keepUdid }) => {
    const res = await sim.shutdownOtherDevices(keepUdid);
    const snapshot = await buildViewSnapshot({ autoBoot: false });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { ...snapshot, closedCount: res.closed.length },
    };
  }
);

server.registerTool(
  "app_delete_device",
  {
    title: "彻底删除指定模拟器",
    inputSchema: { udid: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ udid }) => {
    await sim.deleteDevice(udid);
    const snapshot = await buildViewSnapshot({ autoBoot: false });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
  "app_slim_device",
  {
    title: "一键瘦身或恢复原厂模拟器后台服务",
    inputSchema: {
      enable: z.boolean(),
      exceptCategories: z.array(z.string()).optional(),
      udid: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ enable, exceptCategories = [], udid = "" }) => {
    const res = await sim.setSlimMode({ udid, enable, exceptCategories, reboot: true });
    const snapshot = await buildViewSnapshot({ autoBoot: false });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { ...snapshot, slimResult: res },
    };
  }
);

server.registerTool(
  "app_refresh",
  {
    title: "刷新或强制重启假死的模拟器连接",
    inputSchema: {
      hardReboot: z.boolean().optional(),
      udid: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ hardReboot = false, udid = "" } = {}) => {
    await sim.refreshConnection({ hardReboot, udid });
    const snapshot = await buildViewSnapshot({ autoBoot: false });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snapshot,
    };
  }
);

server.registerTool(
  "app_inspect_elements",
  {
    title: "主动扫描当前界面可悬停吸附的 UI 元素框",
    inputSchema: { udid: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ udid } = {}) => {
    const res = await sim.inspectUIElements(udid);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "app_save_recording",
  {
    title: "保存框选录屏与 AI 时序分镜大图",
    inputSchema: {
      storyboardDataUrl: z.string().optional(),
      videoBase64: z.string().optional(),
      videoMimeType: z.string().optional(),
      meta: z.record(z.any()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ storyboardDataUrl, videoBase64, videoMimeType, meta }) => {
    const saved = sim.saveRecording({ storyboardDataUrl, videoBase64, videoMimeType, meta });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: saved,
    };
  }
);

server.registerTool(
  "app_send_input",
  {
    title: "发送 HID 输入事件",
    inputSchema: {
      event: z.record(z.any()),
    },
    _meta: APP_ONLY_META,
  },
  async ({ event }) => {
    await sim.sendInput(event);
    return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
  }
);

server.registerTool(
  "app_device_action",
  {
    title: "执行模拟器工具箱操作",
    inputSchema: {
      action: z.enum([
        "appearance",
        "shake",
        "open_url",
        "set_location",
        "clear_location",
        "status_bar",
        "pbcopy",
        "pbpaste",
        "list_apps",
        "launch_app",
        "terminate_app",
        "screenshot",
        "stream_config",
        "type_text",
      ]),
      udid: z.string().optional(),
      payload: z.record(z.any()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ action, udid, payload = {} }) => {
    let result = { ok: true };
    switch (action) {
      case "appearance":
        result = await sim.setAppearance(payload.mode || "dark", udid);
        break;
      case "shake":
        result = await sim.shake(udid);
        break;
      case "open_url":
        result = await sim.openUrl(String(payload.url || ""), udid);
        break;
      case "set_location":
        result = await sim.setLocation(Number(payload.lat), Number(payload.lon), udid);
        break;
      case "clear_location":
        result = await sim.clearLocation(udid);
        break;
      case "status_bar":
        result = await sim.setStatusBarDemo(Boolean(payload.enabled), udid);
        break;
      case "pbcopy":
        result = await sim.pasteToSimulator(String(payload.text || ""), udid);
        break;
      case "pbpaste":
        result = await sim.copyFromSimulator(udid);
        break;
      case "list_apps":
        result = { ok: true, apps: await sim.listApps(udid) };
        break;
      case "launch_app":
        result = await sim.launchApp(String(payload.bundleId || ""), udid);
        break;
      case "terminate_app":
        result = await sim.terminateApp(String(payload.bundleId || ""), udid);
        break;
      case "screenshot": {
        const shot = await sim.takeScreenshot(udid, { format: "png" });
        result = {
          ok: true,
          id: shot.id,
          uri: `sim://screenshot/${shot.id}`,
          path: shot.path,
          deviceName: shot.deviceName,
        };
        break;
      }
      case "stream_config":
        if (typeof payload.quality === "number") sim.setQuality(payload.quality);
        if (typeof payload.maxFps === "number") sim.setMaxFps(payload.maxFps);
        result = { ok: true, quality: sim.quality, maxFps: sim.maxFps };
        break;
      case "type_text":
        await sim.typeText(String(payload.text || ""), udid);
        result = { ok: true };
        break;
    }
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: result,
    };
  }
);

server.registerTool(
  "app_save_annotation",
  {
    title: "保存带标注截图并生成资源 URI",
    inputSchema: {
      imageDataUrl: z.string(),
      label: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ imageDataUrl, label }) => {
    const saved = sim.saveAnnotatedImage(imageDataUrl, label || "annotated");
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        ok: true,
        id: saved.id,
        uri: `sim://screenshot/${saved.id}`,
        path: saved.path,
        mimeType: saved.mimeType,
      },
    };
  }
);

server.registerTool(
  "app_sync_annotations",
  {
    title: "同步标注列表到服务端状态",
    inputSchema: {
      annotations: z.array(z.record(z.any())),
    },
    _meta: APP_ONLY_META,
  },
  async ({ annotations }) => {
    sim.annotations = annotations;
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { ok: true, count: annotations.length },
    };
  }
);

server.registerTool(
  "app_review_manage",
  {
    title: "管理跨页面持久化 UI 评审清单",
    inputSchema: {
      action: z.enum(["list", "add", "toggle", "delete", "clear_resolved"]),
      id: z.string().optional(),
      title: z.string().optional(),
      imageDataUrl: z.string().optional(),
      thumbDataUrl: z.string().optional(),
      items: z.array(z.record(z.any())).optional(),
      strokeCount: z.number().optional(),
      deviceName: z.string().optional(),
      appearance: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ action, id, title, imageDataUrl, thumbDataUrl, items, strokeCount, deviceName, appearance }) => {
    let added = null;
    if (action === "add") {
      added = sim.addReview({ title, imageDataUrl, thumbDataUrl, items, strokeCount, deviceName, appearance });
    } else if (action === "toggle" && id) {
      sim.toggleReviewStatus(id);
    } else if (action === "delete" && id) {
      sim.deleteReview(id);
    } else if (action === "clear_resolved") {
      sim.clearResolvedReviews();
    }
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { ok: true, added, reviews: sim.listReviews() },
    };
  }
);

// ============================================================================
// 4. 面向 Antigravity Agent 的全套模拟器操控工具（人机协同）
// ============================================================================

server.registerTool(
  "sim_list_devices",
  {
    title: "列出可用 iOS 模拟器",
    description: "列出本机所有可用的 iOS 模拟器设备（UDID、名称、运行状态与 iOS 版本）。",
    inputSchema: {},
  },
  async () => {
    const devices = await sim.listDevices();
    const lines = devices.map(
      (d) => `- ${d.state === "Booted" ? "[运行中]" : "[关机]"} ${d.name} (${d.osVersion}) — ${d.udid}`
    );
    return {
      content: [{ type: "text", text: lines.length ? lines.join("\n") : "未找到可用的 iOS 模拟器。" }],
      structuredContent: { devices },
    };
  }
);

server.registerTool(
  "sim_boot",
  {
    title: "启动 iOS 模拟器",
    description: "启动指定 UDID 的 iOS 模拟器；若不传 UDID 则自动选择并启动首选 iPhone 模拟器。",
    inputSchema: {
      udid: z.string().optional().describe("可选：模拟器 UDID"),
    },
  },
  async ({ udid }) => {
    const dev = await sim.bootDevice(udid || "");
    await sim.ensureStreaming().catch(() => {});
    return {
      content: [{ type: "text", text: `已启动模拟器：${dev.name || dev.udid} (${dev.udid})` }],
      structuredContent: { device: dev },
    };
  }
);

server.registerTool(
  "sim_inspect_screen",
  {
    title: "极速识别屏幕元素与文字 (Vision OCR)",
    description:
      "使用 macOS 原生神经引擎 OCR 毫秒级识别当前屏幕所有可见文字与精确坐标，分配短引用 (@t1, @t2...)。比传大图快 5 倍且省 90% token，配合 sim_tap(ref/text) 可实现近 100% 精准点击。",
    inputSchema: {
      udid: z.string().optional().describe("可选：目标模拟器 UDID"),
    },
  },
  async ({ udid }) => {
    const res = await sim.inspectScreen(udid, { som: false, grid: false });
    const lines = res.items.map(
      (it) => `${it.ref} "${it.text}" (x:${it.x.toFixed(3)}, y:${it.y.toFixed(3)})`
    );
    const text = lines.length
      ? `屏幕共识别到 ${res.items.length} 个文本元素（可直接传 ref 或 text 给 sim_tap）：\n${lines.join("\n")}`
      : "当前画面未识别到可见文字（可能是纯图像界面，建议调用 sim_screenshot(grid: true) 定位图标）。";
    return {
      content: [{ type: "text", text }],
      structuredContent: { items: res.items, width: res.width, height: res.height },
    };
  }
);

server.registerTool(
  "sim_screenshot",
  {
    title: "截取 iOS 模拟器画面",
    description:
      "获取当前运行中 iOS 模拟器的原生高清截图。可选开启 som (叠加 @t1/@t2 元素编号框) 或 grid (叠加 10×20 坐标标尺网格)，让无文字图标也能精确点击。",
    inputSchema: {
      udid: z.string().optional().describe("可选：目标模拟器 UDID"),
      waitSettled: z.boolean().optional().describe("是否等待画面稳定后再截图，默认 true"),
      som: z.boolean().optional().describe("是否在截图上叠加 Set-of-Mark (@t1/@t2) 编号框，默认 false"),
      grid: z.boolean().optional().describe("是否在截图上叠加 10×20 归一化坐标参考网格，默认 false"),
    },
  },
  async ({ udid, waitSettled = true, som = false, grid = false }) => {
    if (waitSettled) {
      await sim.waitSettled({ quietMs: 220, timeoutMs: 2500 });
    }
    if (som || grid) {
      const vis = await sim.inspectScreen(udid, { som, grid, useLiveFrame: false });
      const list = vis.items.length
        ? `\n\n识别到的元素引用：\n` +
          vis.items.map((it) => `${it.ref} "${it.text}" (${it.x.toFixed(2)}, ${it.y.toFixed(2)})`).join("\n")
        : "";
      return {
        content: [
          {
            type: "text",
            text: `已截取带辅助标注的模拟器画面（${som ? "SoM 编号框" : ""}${som && grid ? " + " : ""}${grid ? "10×20 坐标网格" : ""}，逻辑尺寸 ${sim.streamMeta.pointWidth || "?"}×${sim.streamMeta.pointHeight || "?"} pt）。${list}`,
          },
          {
            type: "image",
            data: vis.overlayBase64,
            mimeType: vis.mimeType,
          },
        ],
      };
    }
    const shot = await sim.takeScreenshot(udid, { format: "jpeg" });
    return {
      content: [
        {
          type: "text",
          text: `已截取模拟器高清画面（${shot.deviceName}，逻辑尺寸 ${sim.streamMeta.pointWidth || "?"}×${sim.streamMeta.pointHeight || "?"} pt @${sim.streamMeta.scale || 3}x，文件：${shot.path}）。`,
        },
        {
          type: "image",
          data: shot.base64,
          mimeType: shot.mimeType,
        },
      ],
    };
  }
);

server.registerTool(
  "sim_tap",
  {
    title: "点击 iOS 模拟器屏幕",
    description:
      "在模拟器屏幕上执行点击或长按。优先推荐使用语义定位：text (屏幕文字如 '登录') 或 ref (如 '@t3')；也支持归一化坐标 (x, y: 0..1) 或 iOS 逻辑点坐标 (pointX, pointY)。",
    inputSchema: {
      text: z.string().optional().describe("推荐：按屏幕上显示的文字自动定位并点击（支持中英文精确/包含匹配）"),
      ref: z.string().optional().describe("推荐：按 sim_inspect_screen 或 SoM 截图中的短引用（如 '@t3'）点击"),
      index: z.number().int().min(0).optional().describe("当屏幕有多个相同文字时，指定点击第几个（从 0 开始）"),
      x: z.number().min(0).max(1).optional().describe("归一化横坐标 (0..1)"),
      y: z.number().min(0).max(1).optional().describe("归一化纵坐标 (0..1)"),
      pointX: z.number().min(0).optional().describe("iOS 逻辑点横坐标 (pt)"),
      pointY: z.number().min(0).optional().describe("iOS 逻辑点纵坐标 (pt)"),
      offsetX: z.number().min(-0.5).max(0.5).optional().describe("可选：在定位点基础上的归一化横坐标微调"),
      offsetY: z.number().min(-0.5).max(0.5).optional().describe("可选：在定位点基础上的归一化纵坐标微调（如点标签下方的输入框可传 0.05）"),
      holdMs: z.number().min(20).max(3000).optional().describe("按住时长（毫秒），默认 70ms，长按可传 600"),
      label: z.string().optional().describe("可选：本次点击的目标描述，会在侧边栏高亮提示给用户"),
      udid: z.string().optional(),
    },
  },
  async ({ text, ref, index = 0, x, y, pointX, pointY, offsetX = 0, offsetY = 0, holdMs = 70, label, udid }) => {
    let pt;
    let desc = label || "";
    if (ref || text) {
      const matched = await sim.resolveTargetByTextOrRef({ ref, text, index, udid });
      pt = {
        x: Math.min(1, Math.max(0, matched.x + offsetX)),
        y: Math.min(1, Math.max(0, matched.y + offsetY)),
      };
      desc = desc || `${matched.ref} "${matched.matchedText}"`;
    } else {
      const base = sim.normalizeCoords({ x, y, pointX, pointY });
      pt = {
        x: Math.min(1, Math.max(0, base.x + offsetX)),
        y: Math.min(1, Math.max(0, base.y + offsetY)),
      };
    }
    sim.broadcastAgentAction({ type: "tap", x: pt.x, y: pt.y, label: desc || "点击" });
    await sim.sendInput({ type: "tap", x: pt.x, y: pt.y, hold: holdMs });
    return {
      content: [
        {
          type: "text",
          text: `已点击 (${pt.x.toFixed(3)}, ${pt.y.toFixed(3)})${desc ? ` [${desc}]` : ""}，按住 ${holdMs}ms。`,
        },
      ],
    };
  }
);

server.registerTool(
  "sim_swipe",
  {
    title: "滑动 iOS 模拟器屏幕",
    description:
      "在模拟器屏幕上执行平滑滑动手势。推荐优先使用语义预设 preset（back 边缘侧滑返回 / scroll_down 向下滚动 / scroll_up 向上滚动 / scroll_left / scroll_right / pull_refresh 下拉刷新 / dismiss_modal 下拉关闭弹窗），也支持自定义归一化坐标 (x1,y1 -> x2,y2) 或逻辑点坐标。",
    inputSchema: {
      preset: z
        .enum(["back", "scroll_down", "scroll_up", "scroll_left", "scroll_right", "pull_refresh", "dismiss_modal"])
        .optional()
        .describe("推荐：标准 iOS 语义手势预设（如 'back' 为左边缘侧滑返回上一页，'scroll_down' 为上推浏览下方内容）"),
      x1: z.number().min(0).max(1).optional(),
      y1: z.number().min(0).max(1).optional(),
      x2: z.number().min(0).max(1).optional(),
      y2: z.number().min(0).max(1).optional(),
      pointX1: z.number().min(0).optional(),
      pointY1: z.number().min(0).optional(),
      pointX2: z.number().min(0).optional(),
      pointY2: z.number().min(0).optional(),
      durationMs: z.number().min(50).max(3000).optional().describe("滑动耗时（毫秒），默认 260ms"),
      label: z.string().optional().describe("可选：滑动目的描述"),
    },
  },
  async ({ preset, x1, y1, x2, y2, pointX1, pointY1, pointX2, pointY2, durationMs, label }) => {
    const pre = resolveSwipePreset(preset);
    const p1 = pre ? { x: pre.x1, y: pre.y1 } : sim.normalizeCoords({ x: x1, y: y1, pointX: pointX1, pointY: pointY1 });
    const p2 = pre ? { x: pre.x2, y: pre.y2 } : sim.normalizeCoords({ x: x2, y: y2, pointX: pointX2, pointY: pointY2 });
    const dur = durationMs ?? pre?.durationMs ?? 260;
    const desc = label || pre?.label || "滑动";
    sim.broadcastAgentAction({
      type: "swipe",
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
      label: desc,
    });
    await sim.sendInput({ type: "swipe", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, duration: dur, steps: 18 });
    return {
      content: [
        {
          type: "text",
          text: `已执行${desc} (${p1.x.toFixed(2)}, ${p1.y.toFixed(2)}) -> (${p2.x.toFixed(2)}, ${p2.y.toFixed(2)})。`,
        },
      ],
    };
  }
);

server.registerTool(
  "sim_type",
  {
    title: "向 iOS 模拟器输入文本",
    description: "向当前聚焦的输入框键入文本（自动支持英文 ASCII 与中文剪贴板粘贴）。",
    inputSchema: {
      text: z.string().describe("要输入的文本内容"),
      udid: z.string().optional().describe("可选：目标模拟器 UDID"),
    },
  },
  async ({ text, udid }) => {
    sim.broadcastAgentAction({ type: "type", label: `输入 "${text.slice(0, 16)}${text.length > 16 ? "…" : ""}"` });
    await sim.typeText(text, udid);
    return {
      content: [{ type: "text", text: `已输入文本（长度 ${text.length} 字符）。` }],
    };
  }
);

server.registerTool(
  "sim_wait_settled",
  {
    title: "等待模拟器画面稳定",
    description: "等待模拟器界面转场动画或加载完成（连续指定毫秒无新帧变化），避免过早截图或点击。",
    inputSchema: {
      quietMs: z.number().min(100).max(2000).optional().describe("判定稳定的静默时长（毫秒），默认 260"),
      timeoutMs: z.number().min(500).max(15000).optional().describe("最大等待时长（毫秒），默认 4000"),
    },
  },
  async ({ quietMs = 260, timeoutMs = 4000 }) => {
    const res = await sim.waitSettled({ quietMs, timeoutMs });
    return {
      content: [
        {
          type: "text",
          text: res.settled
            ? `画面已稳定（耗时 ${res.elapsedMs}ms）。`
            : `等待超时（${res.elapsedMs}ms），画面可能仍有持续动画。`,
        },
      ],
    };
  }
);

server.registerTool(
  "sim_wait_text",
  {
    title: "等待屏幕上出现或消失指定文字",
    description:
      "类似 Playwright 的 waitForText：持续检测屏幕 OCR，直到目标文字出现（或 disappear: true 等待其消失），避免盲目 sleep。",
    inputSchema: {
      text: z.string().describe("要等待的目标文字（子串匹配）"),
      disappear: z.boolean().optional().describe("设为 true 时等待该文字从屏幕消失（如等待 '加载中...' 结束）"),
      timeoutMs: z.number().min(500).max(30000).optional().describe("超时时间（毫秒），默认 8000"),
      udid: z.string().optional(),
    },
  },
  async ({ text, disappear = false, timeoutMs = 8000, udid }) => {
    const res = await sim.waitForText({ text, disappear, timeoutMs, udid });
    if (res.matched) {
      return {
        content: [
          {
            type: "text",
            text: disappear
              ? `文字 "${text}" 已消失（耗时 ${res.elapsedMs}ms）。`
              : `已检测到文字 "${res.item.text}" (${res.item.ref}，位置 ${res.item.x.toFixed(2)}, ${res.item.y.toFixed(2)}，耗时 ${res.elapsedMs}ms)。`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `等待超时（${res.elapsedMs}ms）：文字 "${text}" 未${disappear ? "消失" : "出现"}。`,
        },
      ],
    };
  }
);

server.registerTool(
  "sim_batch",
  {
    title: "批量执行多步模拟器操作",
    description:
      "在一次调用中顺序执行多个模拟器动作（tap 支持 text/ref/坐标，以及 swipe / type / button / sleep / wait_settled / wait_text），并在完成后可选返回高清截图。",
    inputSchema: {
      steps: z
        .array(
          z.object({
            action: z.enum(["tap", "swipe", "type", "button", "sleep", "wait_settled", "wait_text"]),
            text: z.string().optional().describe("tap 时按文字定位，type 时为输入文本，wait_text 时为等待的目标文字"),
            ref: z.string().optional().describe("tap 时按 @t1/@t2 引用定位"),
            index: z.number().int().min(0).optional(),
            offsetX: z.number().min(-0.5).max(0.5).optional(),
            offsetY: z.number().min(-0.5).max(0.5).optional(),
            disappear: z.boolean().optional(),
            x: z.number().min(0).max(1).optional(),
            y: z.number().min(0).max(1).optional(),
            pointX: z.number().min(0).optional(),
            pointY: z.number().min(0).optional(),
            x2: z.number().min(0).max(1).optional(),
            y2: z.number().min(0).max(1).optional(),
            pointX2: z.number().min(0).optional(),
            pointY2: z.number().min(0).optional(),
            preset: z
              .enum(["back", "scroll_down", "scroll_up", "scroll_left", "scroll_right", "pull_refresh", "dismiss_modal"])
              .optional(),
            button: z.enum(["home", "lock", "side", "siri", "shake", "keyboard"]).optional(),
            durationMs: z.number().min(20).max(15000).optional(),
            label: z.string().optional(),
          })
        )
        .min(1)
        .max(20),
      returnScreenshot: z.boolean().optional().describe("全部步骤完成后是否返回稳定后的高清截图，默认 true"),
      udid: z.string().optional(),
    },
  },
  async ({ steps, returnScreenshot = true, udid }) => {
    const log = [];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s.action === "tap") {
        let pt;
        let desc = s.label || "";
        if (s.ref || s.text) {
          const matched = await sim.resolveTargetByTextOrRef({ ref: s.ref, text: s.text, index: s.index || 0, udid });
          pt = {
            x: Math.min(1, Math.max(0, matched.x + (s.offsetX || 0))),
            y: Math.min(1, Math.max(0, matched.y + (s.offsetY || 0))),
          };
          desc = desc || `${matched.ref} "${matched.matchedText}"`;
        } else {
          const base = sim.normalizeCoords(s);
          pt = {
            x: Math.min(1, Math.max(0, base.x + (s.offsetX || 0))),
            y: Math.min(1, Math.max(0, base.y + (s.offsetY || 0))),
          };
        }
        sim.broadcastAgentAction({ type: "tap", x: pt.x, y: pt.y, label: desc || `步骤 ${i + 1}: 点击` });
        await sim.sendInput({ type: "tap", x: pt.x, y: pt.y, hold: s.durationMs || 70 });
        await new Promise((r) => setTimeout(r, 150));
        log.push(`${i + 1}. 点击 ${desc || `(${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`}`);
      } else if (s.action === "swipe") {
        const pre = resolveSwipePreset(s.preset);
        const p1 = pre ? { x: pre.x1, y: pre.y1 } : sim.normalizeCoords(s);
        const p2 = pre ? { x: pre.x2, y: pre.y2 } : sim.normalizeCoords({ x: s.x2, y: s.y2, pointX: s.pointX2, pointY: s.pointY2 });
        const dur = s.durationMs || pre?.durationMs || 260;
        const desc = s.label || pre?.label || `步骤 ${i + 1}: 滑动`;
        sim.broadcastAgentAction({ type: "swipe", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, label: desc });
        await sim.sendInput({ type: "swipe", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, duration: dur, steps: 16 });
        await new Promise((r) => setTimeout(r, dur + 120));
        log.push(`${i + 1}. ${desc} (${p1.x.toFixed(2)},${p1.y.toFixed(2)})->(${p2.x.toFixed(2)},${p2.y.toFixed(2)})`);
      } else if (s.action === "type") {
        sim.broadcastAgentAction({ type: "type", label: `步骤 ${i + 1}: 输入文本` });
        await sim.typeText(s.text || "", udid);
        await new Promise((r) => setTimeout(r, 120));
        log.push(`${i + 1}. 输入 "${(s.text || "").slice(0, 20)}"`);
      } else if (s.action === "button") {
        const btn = s.button || "home";
        sim.broadcastAgentAction({ type: "button", label: `步骤 ${i + 1}: ${btn}` });
        if (btn === "shake") await sim.shake(udid);
        else if (btn === "keyboard") await sim.sendInput({ type: "key-tap", usage: 14, modifiers: [227] });
        else await sim.sendInput({ type: "button-tap", name: btn });
        await new Promise((r) => setTimeout(r, 180));
        log.push(`${i + 1}. 按键 ${btn}`);
      } else if (s.action === "sleep") {
        const ms = Math.min(5000, Math.max(50, s.durationMs || 300));
        await new Promise((r) => setTimeout(r, ms));
        log.push(`${i + 1}. 等待 ${ms}ms`);
      } else if (s.action === "wait_settled") {
        const res = await sim.waitSettled({ quietMs: 240, timeoutMs: s.durationMs || 3000 });
        log.push(`${i + 1}. 等待画面稳定 (${res.elapsedMs}ms)`);
      } else if (s.action === "wait_text") {
        const res = await sim.waitForText({
          text: s.text || "",
          disappear: Boolean(s.disappear),
          timeoutMs: s.durationMs || 8000,
          udid,
        });
        log.push(`${i + 1}. 等待文字 "${s.text}" ${s.disappear ? "消失" : "出现"}: ${res.matched ? `成功 (${res.elapsedMs}ms)` : "超时"}`);
      }
    }

    const content = [{ type: "text", text: `批量执行完成：\n${log.join("\n")}` }];
    if (returnScreenshot) {
      await sim.waitSettled({ quietMs: 220, timeoutMs: 2500 });
      const shot = await sim.takeScreenshot(udid, { format: "jpeg" });
      content.push({ type: "image", data: shot.base64, mimeType: shot.mimeType });
    }
    return { content };
  }
);

server.registerTool(
  "sim_diagnose",
  {
    title: "模拟器视觉与日志联合诊断",
    description:
      "一次调用同时获取当前稳定高清截图、设备屏幕信息与最近 20 秒的模拟器日志，快速排查白屏、崩溃或点击无响应问题。",
    inputSchema: {
      processName: z.string().optional().describe("可选：按 App 进程名过滤日志"),
      udid: z.string().optional(),
    },
  },
  async ({ processName = "", udid }) => {
    await sim.waitSettled({ quietMs: 200, timeoutMs: 2000 });
    const [shot, logs] = await Promise.all([
      sim.takeScreenshot(udid, { format: "jpeg" }),
      sim.getRecentLogs(udid, { processName, lastSeconds: 20, limit: 60 }).catch((e) => `日志获取失败: ${e.message}`),
    ]);
    return {
      content: [
        {
          type: "text",
          text: `### 模拟器诊断报告\n- 设备：${shot.deviceName} (${sim.streamMeta.pointWidth || "?"}×${sim.streamMeta.pointHeight || "?"} pt @${sim.streamMeta.scale || 3}x)\n- 截图路径：${shot.path}\n\n#### 近期日志：\n\`\`\`\n${logs || "无匹配日志"}\n\`\`\``,
        },
        {
          type: "image",
          data: shot.base64,
          mimeType: shot.mimeType,
        },
      ],
    };
  }
);

server.registerTool(
  "sim_button",
  {
    title: "按下模拟器硬件键或系统快捷键",
    description: "触发模拟器硬件按键或高频快捷动作（home 主屏 / lock 锁屏 / side 侧边键 / siri / shake 摇一摇 / keyboard 切换虚拟软键盘显隐）。",
    inputSchema: {
      button: z.enum(["home", "lock", "side", "siri", "shake", "keyboard"]).describe("按键名称"),
      udid: z.string().optional(),
    },
  },
  async ({ button, udid }) => {
    if (button === "shake") {
      await sim.shake(udid);
    } else if (button === "keyboard") {
      // HID KeyK = 14, Left GUI (Command) = 227 -> Simulator Cmd+K 切换软键盘
      await sim.sendInput({ type: "key-tap", usage: 14, modifiers: [227] });
    } else {
      await sim.sendInput({ type: "button-tap", name: button });
    }
    return {
      content: [{ type: "text", text: `已触发模拟器按键：${button}` }],
    };
  }
);

server.registerTool(
  "sim_open_url",
  {
    title: "打开 Deep Link 或 URL",
    description: "在模拟器中打开指定 URL、Universal Link 或自定义 Scheme Deep Link。",
    inputSchema: {
      url: z.string().describe("目标 URL，如 myapp://detail/123 或 https://example.com"),
      udid: z.string().optional(),
    },
  },
  async ({ url, udid }) => {
    await sim.openUrl(url, udid);
    return { content: [{ type: "text", text: `已在模拟器打开链接：${url}` }] };
  }
);

server.registerTool(
  "sim_appearance",
  {
    title: "切换模拟器深浅色模式",
    description: "一键切换 iOS 模拟器的系统外观（light / dark）。",
    inputSchema: {
      mode: z.enum(["light", "dark"]).describe("目标外观模式"),
      udid: z.string().optional(),
    },
  },
  async ({ mode, udid }) => {
    await sim.setAppearance(mode, udid);
    return { content: [{ type: "text", text: `已切换模拟器外观为：${mode}` }] };
  }
);

server.registerTool(
  "sim_app_control",
  {
    title: "管理模拟器上的 App",
    description: "列出用户已安装 App，或安装/启动/终止指定 App。",
    inputSchema: {
      action: z.enum(["list", "launch", "terminate", "install"]),
      bundleId: z.string().optional().describe("launch/terminate 时必填的 Bundle ID"),
      appPath: z.string().optional().describe("install 时必填的 .app 路径"),
      udid: z.string().optional(),
    },
  },
  async ({ action, bundleId, appPath, udid }) => {
    if (action === "list") {
      const apps = await sim.listApps(udid);
      const text = apps.length
        ? apps.map((a) => `- ${a.name} (${a.bundleId}) ${a.version}`).join("\n")
        : "当前模拟器未安装第三方用户 App。";
      return { content: [{ type: "text", text }], structuredContent: { apps } };
    }
    if (action === "launch") {
      const res = await sim.launchApp(bundleId || "", udid);
      return { content: [{ type: "text", text: `已启动 ${bundleId} (${res.output})` }] };
    }
    if (action === "terminate") {
      await sim.terminateApp(bundleId || "", udid);
      return { content: [{ type: "text", text: `已终止 ${bundleId}` }] };
    }
    if (action === "install") {
      await sim.installApp(appPath || "", udid);
      return { content: [{ type: "text", text: `已安装应用：${appPath}` }] };
    }
    return { content: [{ type: "text", text: "不支持的操作" }] };
  }
);

server.registerTool(
  "sim_slim",
  {
    title: "一键瘦身或恢复原厂 iOS 模拟器（最高降 78% 内存）",
    description:
      "通过原子写入 launchd disabled.plist 禁用 Siri/小组件/Spotlight/iCloud/健康/遥测等 ~170 个开发无关的后台服务并重启生效，大幅降低内存与进程数；可传 enable: false 一键恢复原厂，或用 exceptCategories 保留推送/内购/相册等指定分类。",
    inputSchema: {
      enable: z.boolean().describe("true 开启极速瘦身，false 恢复原厂全部后台服务"),
      exceptCategories: z
        .array(z.string())
        .optional()
        .describe("可选：瘦身时希望保留的分类 ID，如 ['store', 'photos', 'web', 'icloud', 'health']"),
      udid: z.string().optional().describe("可选：目标模拟器 UDID"),
    },
  },
  async ({ enable, exceptCategories = [], udid = "" }) => {
    const res = await sim.setSlimMode({ udid, enable, exceptCategories, reboot: true });
    const b = res.beforeStats;
    const a = res.afterStats;
    const diff =
      b.ok && a.ok
        ? `\n- 进程数：${b.processCount} → ${a.processCount}\n- 进程树内存：${(b.memoryMB / 1024).toFixed(2)} GB → ${(a.memoryMB / 1024).toFixed(2)} GB`
        : "";
    return {
      content: [
        {
          type: "text",
          text: `${enable ? "已开启极速瘦身模式" : "已恢复原厂后台服务"}（已禁用 ${res.status.disabledCount}/${res.status.managedTotal} 个后台服务）。${diff}`,
        },
      ],
      structuredContent: res,
    };
  }
);

server.registerTool(
  "sim_logs",
  {
    title: "获取模拟器近期日志",
    description: "读取模拟器的近期系统或指定进程日志，辅助排查崩溃与运行时问题。",
    inputSchema: {
      processName: z.string().optional().describe("可选：按进程名过滤日志"),
      lastSeconds: z.number().min(5).max(300).optional().describe("回溯秒数，默认 30"),
      limit: z.number().min(10).max(300).optional().describe("最大返回行数，默认 80"),
      udid: z.string().optional(),
    },
  },
  async ({ processName = "", lastSeconds = 30, limit = 80, udid }) => {
    const logs = await sim.getRecentLogs(udid, { processName, lastSeconds, limit });
    return {
      content: [{ type: "text", text: logs || "近期无匹配日志。" }],
    };
  }
);

// ============================================================================
// 启动 STDIO 传输并绑定退出清理
// ============================================================================

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    sim.dispose();
    process.exit(0);
  });
}

process.stdin.on("end", () => {
  sim.dispose();
  process.exit(0);
});

const transport = new StdioServerTransport();
await server.connect(transport);
