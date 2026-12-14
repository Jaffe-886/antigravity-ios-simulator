#!/usr/bin/env node
// index.mjs
// Antigravity iOS Simulator MCP Server（多项目多面板独立会话隔离版）
// 同时提供：
// 1. MCP App UI（右侧栏 aux_pane + 左侧全屏 global + 对话内联），支持多个项目窗口各自独立锁定不同模拟器
// 2. Project ↔ Simulator 绑定工具（sim_bind_project）与多开防串台保护锁
// 3. 本地高速 WebSocket 多路复用实时画面流与 HID 输入通道

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SimulatorManager, resolveSwipePreset } from "./sim-manager.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

let dataDir = "";
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--data_dir=")) {
    dataDir = arg.slice("--data_dir=".length);
  }
}

const APP_URI = "ui://ios-simulator/app.html";
const APP_HTML_PATH = process.env.IOS_SIM_APP_HTML || path.join(PLUGIN_ROOT, "ui", "index.html");

const sim = new SimulatorManager({ pluginRoot: PLUGIN_ROOT, dataDir });
const bridge = await sim.startBridgeServer();

const server = new McpServer(
  {
    name: "antigravity-ios-simulator",
    version: "2.1.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

// ============================================================================
// 1. 注册 MCP App UI 资源与带标注截图资源
// ============================================================================

const UI_RESOURCE_META = {
  ui: {
    csp: {
      connectDomains: [`ws://127.0.0.1:${bridge.port}`, `http://127.0.0.1:${bridge.port}`],
    },
    prefersBorder: false,
  },
};

server.registerResource(
  "ios-simulator-ui",
  APP_URI,
  {
    title: "iOS Simulator 交互工作台",
    description: "在 Antigravity 中无头实时镜像与操控 iOS 模拟器，支持多项目并行与 UI 标注反馈。",
    mimeType: "text/html;profile=mcp-app",
    _meta: UI_RESOURCE_META,
  },
  async (uri) => {
    const html = fs.existsSync(APP_HTML_PATH)
      ? fs.readFileSync(APP_HTML_PATH, "utf8")
      : "<!doctype html><html><body>UI bundle missing. Run npm run build:ui</body></html>";

    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "text/html;profile=mcp-app",
          text: html,
          _meta: UI_RESOURCE_META,
        },
      ],
    };
  }
);

server.registerResource(
  "ios-simulator-screenshot",
  new ResourceTemplate("sim://screenshot/{id}", { list: undefined }),
  {
    title: "iOS Simulator 截图或 UI 标注图",
    mimeType: "image/png",
  },
  async (uri, { id }) => {
    const meta = sim.savedScreenshots.get(String(id));
    if (!meta || !fs.existsSync(meta.path)) {
      throw new Error(`找不到截图资源: ${id}`);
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
// 2. 主面板入口 Tool (按面板视角构建独立快照，绝不强制篡改其他项目窗口的画面)
// ============================================================================

async function buildViewSnapshot({ autoBoot = false, udid = "", project = "" } = {}) {
  const preflight = await sim.preflight();
  let devices = preflight.simctlOk ? await sim.listDevices() : [];

  let requestedUdid = sim._normUdid(udid);
  if (!requestedUdid && project) {
    const bound = sim.findBindingByProject(project);
    if (bound) requestedUdid = sim._normUdid(bound.udid);
  }

  if (requestedUdid) {
    const target = devices.find((d) => sim._normUdid(d.udid) === requestedUdid);
    if (target && target.state !== "Booted") {
      await sim.bootDevice(requestedUdid);
      devices = await sim.listDevices({ force: true });
    }
    if (project && target) {
      sim.bindProject({ project, udid: requestedUdid });
      devices = await sim.listDevices();
    }
  } else if (autoBoot && preflight.simctlOk && devices.length > 0 && !devices.some((d) => d.state === "Booted")) {
    try {
      const booted = await sim.bootDevice("");
      requestedUdid = sim._normUdid(booted.udid);
      if (project && requestedUdid) sim.bindProject({ project, udid: requestedUdid });
      devices = await sim.listDevices({ force: true });
    } catch {}
  }

  const bootedList = devices.filter((d) => d.state === "Booted");
  const hasBooted = bootedList.length > 0;
  let activeUDID = requestedUdid;
  if (!activeUDID && hasBooted) {
    activeUDID = await sim.resolveTargetUDID("").catch(() => sim._normUdid(bootedList[0]?.udid || ""));
  }

  if (preflight.isMac && preflight.hasFullXcode && activeUDID) {
    await sim.ensureStreaming(activeUDID).catch(() => {});
    const sessSnap = sim.getSessionSnapshot(activeUDID);
    if (sessSnap.streamMeta.status !== "streaming") {
      const deadline = Date.now() + 260;
      while (sim.getSessionSnapshot(activeUDID).streamMeta.status !== "streaming" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      // 若默认挑中的首台设备无显示屏（如折叠实验设备 waiting-display），自动切到下一台有屏健康设备
      if (!requestedUdid && sim.sessions.get(activeUDID)?.hasNoDisplay && bootedList.length > 1) {
        const nextHealthy = await sim.resolveTargetUDID("").catch(() => "");
        if (nextHealthy && nextHealthy !== activeUDID) {
          activeUDID = nextHealthy;
          await sim.ensureStreaming(activeUDID).catch(() => {});
        }
      }
    }
  }

  let appearance = "light";
  let slimInfo = null;
  if (hasBooted && activeUDID) {
    [appearance, slimInfo] = await Promise.all([
      sim.getAppearance(activeUDID).catch(() => "light"),
      sim.getSlimInfo(activeUDID).catch(() => null),
    ]);
  }

  const sess = sim.getSessionSnapshot(activeUDID);
  return {
    wsUrl: `ws://127.0.0.1:${bridge.port}/?token=${bridge.token}`,
    activeUDID,
    preflight,
    devices: preflight.simctlOk ? await sim.listDevices() : devices,
    projectBindings: sim.listProjectBindings(),
    streamMeta: sess.streamMeta,
    appearance,
    slimInfo,
    quality: sess.quality,
    maxFps: sess.maxFps,
    annotations: sess.annotations,
    reviews: sim.listReviews(),
  };
}

const PROJECT_PARAM_DESC = "可选：当前项目工作区路径或项目名称（多项目并行时用于自动锁定该项目绑定的专属模拟器，避免串台）";
const UDID_PARAM_DESC = "可选：目标模拟器 UDID（多台模拟器并行运行时优先传入以精准指定设备）";

server.registerTool(
  "open_simulator",
  {
    title: "iOS Simulator",
    description:
      "在 Antigravity 侧边栏或全屏视图中打开无头镜像 iOS 模拟器，支持多项目窗口各自独立投屏不同模拟器、实时触控、键盘转发、深浅色切换及 UI 区域标注直通对话。",
    inputSchema: {
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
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
      project: args?.project || "",
      autoBoot: args?.autoBoot ?? true,
    });
    const booted = snapshot.devices.filter((d) => d.state === "Booted");
    const summary = booted.length
      ? `iOS Simulator 面板已就绪（当前窗口锁定设备 UDID: ${snapshot.activeUDID || booted[0].udid}）。运行中设备 (${booted.length})：${booted.map((d) => `${d.name} [${d.udid}]`).join(", ")}。`
      : snapshot.preflight.hints.length
        ? `iOS Simulator 面板已打开，但检测到环境提示：${snapshot.preflight.hints.join("；")}`
        : "iOS Simulator 面板已打开，当前无运行中的模拟器，可在面板中一键启动或新建项目专属模拟器。";

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: snapshot,
    };
  }
);

// ============================================================================
// 3. App-Only 内部工具（所有调用均支持面板独立的 udid 参数，多窗口零干扰）
// ============================================================================

const APP_ONLY_META = { ui: { visibility: ["app"] } };

server.registerTool(
  "app_get_state",
  {
    title: "获取指定面板关联模拟器的实时状态",
    inputSchema: {
      udid: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ udid = "" } = {}) => {
    const snapshot = await buildViewSnapshot({ autoBoot: false, udid });
    return { content: [{ type: "text", text: "ok" }], structuredContent: snapshot };
  }
);

server.registerTool(
  "app_get_frame",
  {
    title: "降级获取指定模拟器最新视频帧（带序号去重）",
    inputSchema: {
      udid: z.string().optional(),
      sinceSeq: z.number().optional(),
      viewportWidth: z.number().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ udid = "", sinceSeq = -1, viewportWidth } = {}) => {
    let target = sim._normUdid(udid);
    if (!target) {
      target = await sim.resolveTargetUDID("").catch(() => "");
    }
    if (target) {
      const sessObj = sim._getOrCreateSession(target);
      sim._cancelSessionIdleStop(sessObj);
      if (typeof viewportWidth === "number" && viewportWidth > 0) {
        sim.setMaxWidth(viewportWidth, target);
      }
      if (!sessObj.captureProc) {
        await sim.ensureStreaming(target).catch(() => {});
      }
    }
    const snap = sim.getSessionSnapshot(target);
    const unchanged = snap.frameSeq === sinceSeq && snap.frameSeq > 0;
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        activeUDID: target,
        meta: snap.streamMeta,
        seq: snap.frameSeq,
        unchanged,
        wsUrl: `ws://127.0.0.1:${bridge.port}/?token=${bridge.token}`,
        frameBase64: !unchanged && snap.latestFrame ? snap.latestFrame.toString("base64") : "",
        frameTime: snap.latestFrameTime,
      },
    };
  }
);

server.registerTool(
  "app_select_device",
  {
    title: "为当前面板切换或启动目标模拟器（不影响其他项目窗口）",
    inputSchema: {
      udid: z.string().optional(),
      boot: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ udid, boot }) => {
    let targetUdid = sim._normUdid(udid);
    if (boot || !targetUdid) {
      const dev = await sim.bootDevice(targetUdid || "");
      targetUdid = sim._normUdid(dev.udid);
    } else {
      await sim.selectDevice(targetUdid);
    }
    if (targetUdid) await sim.ensureStreaming(targetUdid).catch(() => {});
    const snapshot = await buildViewSnapshot({ autoBoot: false, udid: targetUdid });
    return { content: [{ type: "text", text: "ok" }], structuredContent: snapshot };
  }
);

server.registerTool(
  "app_create_device",
  {
    title: "一键新建开机即瘦身的项目专属模拟器",
    inputSchema: {
      name: z.string().optional(),
      preSlim: z.boolean().optional(),
      boot: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name = "", preSlim = true, boot = true } = {}) => {
    const created = await sim.createDevice({ name, preSlim, boot });
    if (boot && created.udid) {
      await sim.ensureStreaming(created.udid).catch(() => {});
    }
    const snapshot = await buildViewSnapshot({ autoBoot: false, udid: created.udid });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { ...snapshot, createdDevice: created },
    };
  }
);

server.registerTool(
  "app_shutdown_device",
  {
    title: "关闭模拟器",
    inputSchema: {
      udid: z.string().optional(),
      activeUdid: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ udid, activeUdid = "" }) => {
    const closed = await sim.shutdownDevice(udid);
    const nextViewUdid = sim._normUdid(activeUdid) && sim._normUdid(activeUdid) !== closed.udid ? activeUdid : "";
    const snapshot = await buildViewSnapshot({ autoBoot: false, udid: nextViewUdid });
    return { content: [{ type: "text", text: "ok" }], structuredContent: snapshot };
  }
);

server.registerTool(
  "app_shutdown_others",
  {
    title: "关闭闲置模拟器（自动保护其他项目窗口正在投屏的设备）",
    inputSchema: { keepUdid: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ keepUdid }) => {
    const res = await sim.shutdownOtherDevices(keepUdid);
    const snapshot = await buildViewSnapshot({ autoBoot: false, udid: res.kept });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        ...snapshot,
        closedCount: res.closed.length,
        protectedCount: res.protectedDevices.length,
        protectedDevices: res.protectedDevices,
      },
    };
  }
);

server.registerTool(
  "app_delete_device",
  {
    title: "彻底删除指定模拟器",
    inputSchema: {
      udid: z.string(),
      activeUdid: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ udid, activeUdid = "" }) => {
    const deleted = await sim.deleteDevice(udid);
    const nextViewUdid = sim._normUdid(activeUdid) && sim._normUdid(activeUdid) !== deleted.deleted ? activeUdid : "";
    const snapshot = await buildViewSnapshot({ autoBoot: false, udid: nextViewUdid });
    return { content: [{ type: "text", text: "ok" }], structuredContent: snapshot };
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
    const snapshot = await buildViewSnapshot({ autoBoot: false, udid: res.udid });
    return { content: [{ type: "text", text: "ok" }], structuredContent: { ...snapshot, slimResult: res } };
  }
);

server.registerTool(
  "app_refresh",
  {
    title: "刷新或强制重启当前面板关联的模拟器连接",
    inputSchema: {
      hardReboot: z.boolean().optional(),
      udid: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ hardReboot = false, udid = "" } = {}) => {
    const refreshed = await sim.refreshConnection({ hardReboot, udid });
    const snapshot = await buildViewSnapshot({ autoBoot: false, udid: refreshed.target || udid });
    return { content: [{ type: "text", text: "ok" }], structuredContent: snapshot };
  }
);

server.registerTool(
  "app_inspect_elements",
  {
    title: "主动扫描指定模拟器当前界面可悬停吸附的 UI 元素框",
    inputSchema: { udid: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ udid } = {}) => {
    const res = await sim.inspectUIElements(udid);
    return { content: [{ type: "text", text: "ok" }], structuredContent: res };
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
    return { content: [{ type: "text", text: "ok" }], structuredContent: saved };
  }
);

server.registerTool(
  "app_send_input",
  {
    title: "发送 HID 输入事件到当前面板锁定的模拟器",
    inputSchema: {
      udid: z.string().optional(),
      event: z.record(z.any()),
    },
    _meta: APP_ONLY_META,
  },
  async ({ udid = "", event }) => {
    await sim.sendInput(event, udid);
    return { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } };
  }
);

server.registerTool(
  "app_device_action",
  {
    title: "对指定模拟器执行工具箱操作",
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
          udid: shot.udid,
          deviceName: shot.deviceName,
        };
        break;
      }
      case "stream_config":
        if (typeof payload.quality === "number") sim.setQuality(payload.quality, udid);
        if (typeof payload.maxFps === "number") sim.setMaxFps(payload.maxFps, udid);
        result = { ok: true, quality: sim.quality, maxFps: sim.maxFps };
        break;
      case "type_text":
        await sim.typeText(String(payload.text || ""), udid);
        result = { ok: true };
        break;
    }
    return { content: [{ type: "text", text: "ok" }], structuredContent: result };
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
    title: "按设备隔离同步标注列表",
    inputSchema: {
      udid: z.string().optional(),
      annotations: z.array(z.record(z.any())),
    },
    _meta: APP_ONLY_META,
  },
  async ({ udid = "", annotations }) => {
    sim.setAnnotations(annotations, udid);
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
      deviceUDID: z.string().optional(),
      appearance: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ action, id, title, imageDataUrl, thumbDataUrl, items, strokeCount, deviceName, deviceUDID, appearance }) => {
    let added = null;
    if (action === "add") {
      added = sim.addReview({ title, imageDataUrl, thumbDataUrl, items, strokeCount, deviceName, deviceUDID, appearance });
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
// 4. 面向 Antigravity Agent 的多项目安全隔离操控工具集
// ============================================================================

server.registerTool(
  "sim_list_devices",
  {
    title: "列出可用 iOS 模拟器与项目绑定状态",
    description: "列出本机所有可用的 iOS 模拟器设备（UDID、名称、运行状态、iOS 版本、当前投屏面板数以及绑定的项目）。",
    inputSchema: {},
  },
  async () => {
    const devices = await sim.listDevices();
    const lines = devices.map((d) => {
      const status = d.state === "Booted" ? "[运行中]" : "[关机]";
      const views = d.viewerCount > 0 ? ` [${d.viewerCount}窗口投屏中]` : "";
      const projs = d.boundProjects?.length ? ` [绑定项目: ${d.boundProjects.join(", ")}]` : "";
      return `- ${status}${views}${projs} ${d.name} (${d.osVersion}) — ${d.udid}`;
    });
    return {
      content: [{ type: "text", text: lines.length ? lines.join("\n") : "未找到可用的 iOS 模拟器。" }],
      structuredContent: { devices, bindings: sim.listProjectBindings() },
    };
  }
);

server.registerTool(
  "sim_bind_project",
  {
    title: "绑定或新建当前项目专属的 iOS 模拟器（多项目并行防串台）",
    description:
      "当同时开发两个或多个 iOS 项目时，将当前项目工作区路径（或项目名）与指定模拟器 UDID 绑定，或传 action='create' 一键为当前项目新建一台开机即瘦身 (~0.9GB) 的独立模拟器并自动绑定，彻底防止不同窗口的 AI 互相抢设备。",
    inputSchema: {
      action: z
        .enum(["bind", "create", "unbind", "list"])
        .optional()
        .describe("bind: 绑定已有模拟器(默认)；create: 新建开机即瘦身的专属模拟器并绑定；unbind: 解除绑定；list: 查看全部绑定"),
      project: z.string().optional().describe("当前项目工作区路径或项目名称（bind/create/unbind 时传入）"),
      udid: z.string().optional().describe("bind 时要绑定的目标模拟器 UDID"),
      bundleId: z.string().optional().describe("可选：关联的 App Bundle ID"),
      newDeviceName: z.string().optional().describe("action='create' 时新模拟器的名称，如 'iPhone · 项目B'"),
      preSlim: z.boolean().optional().describe("action='create' 时是否在首次开机前预开启极速瘦身（默认 true，省 ~78% 内存）"),
    },
  },
  async ({ action = "bind", project = "", udid = "", bundleId = "", newDeviceName = "", preSlim = true }) => {
    if (action === "list") {
      const list = sim.listProjectBindings();
      const text = list.length
        ? list.map((b) => `- 项目 "${b.label}" (${b.project}) -> UDID: ${b.udid}${b.bundleId ? ` (${b.bundleId})` : ""}`).join("\n")
        : "当前暂无任何项目绑定记录。";
      return { content: [{ type: "text", text }], structuredContent: { bindings: list } };
    }
    if (action === "unbind") {
      const res = sim.unbindProject({ project, udid });
      return { content: [{ type: "text", text: `已解除 ${res.removed} 条项目模拟器绑定。` }], structuredContent: res };
    }
    if (action === "create") {
      const projLabel = project ? path.basename(project.replace(/\/+$/, "")) : "新项目";
      const created = await sim.createDevice({
        name: newDeviceName || `iPhone · ${projLabel}`,
        preSlim,
        boot: true,
        project,
      });
      if (project && bundleId) {
        sim.bindProject({ project, bundleId, udid: created.udid });
      }
      await sim.ensureStreaming(created.udid).catch(() => {});
      return {
        content: [
          {
            type: "text",
            text: `已新建并启动专属模拟器 "${created.device?.name || newDeviceName}"（UDID: ${created.udid}${preSlim ? "，已预开启极速瘦身" : ""}）${project ? `，并已绑定至项目 "${project}"` : ""}。后续操作请传 udid: "${created.udid}" 或 project: "${project}"。`,
          },
        ],
        structuredContent: created,
      };
    }

    // action === "bind"
    let targetUdid = sim._normUdid(udid);
    if (!targetUdid) {
      // 未指定 udid 时，自动挑选一台尚未绑定其他项目的空闲模拟器启动并绑定
      const dev = await sim.bootDevice("", { avoidBusy: true });
      targetUdid = sim._normUdid(dev.udid);
    } else {
      await sim.bootDevice(targetUdid);
    }
    const entry = sim.bindProject({ project, bundleId, udid: targetUdid });
    await sim.ensureStreaming(targetUdid).catch(() => {});
    return {
      content: [
        {
          type: "text",
          text: `已将项目 "${entry.project}" 绑定至专属模拟器 ${targetUdid}。后续工具调用可传 project: "${entry.project}" 或 udid: "${targetUdid}" 实现严格隔离。`,
        },
      ],
      structuredContent: { binding: entry },
    };
  }
);

server.registerTool(
  "sim_boot",
  {
    title: "启动 iOS 模拟器",
    description: "启动指定 UDID 的 iOS 模拟器；若传了 project 则自动将该模拟器与当前项目绑定，若未传 UDID 则优先启动未被其他项目占用的空闲 iPhone 模拟器。",
    inputSchema: {
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ udid, project }) => {
    const dev = await sim.bootDevice(udid || "", { avoidBusy: Boolean(project && !udid) });
    if (project && dev?.udid) {
      sim.bindProject({ project, udid: dev.udid });
    }
    await sim.ensureStreaming(dev.udid).catch(() => {});
    return {
      content: [{ type: "text", text: `已启动模拟器：${dev.name || dev.udid} (${dev.udid})${project ? `，并绑定至项目 "${project}"` : ""}` }],
      structuredContent: { device: dev },
    };
  }
);

server.registerTool(
  "sim_inspect_screen",
  {
    title: "极速识别屏幕元素与文字 (Vision OCR)",
    description:
      "使用 macOS 原生神经引擎 OCR 毫秒级识别当前屏幕所有可见文字与精确坐标，分配短引用 (@t1, @t2...)。支持传 udid 或 project 精准隔离多项目设备。",
    inputSchema: {
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    const res = await sim.inspectScreen(target, { som: false, grid: false });
    const lines = res.items.map((it) => `${it.ref} "${it.text}" (x:${it.x.toFixed(3)}, y:${it.y.toFixed(3)})`);
    const text = lines.length
      ? `设备 [${target}] 共识别到 ${res.items.length} 个文本元素（可直接传 ref 或 text 给 sim_tap）：\n${lines.join("\n")}`
      : `设备 [${target}] 当前画面未识别到可见文字（可能是纯图像界面，建议调用 sim_screenshot(grid: true) 定位图标）。`;
    return {
      content: [{ type: "text", text }],
      structuredContent: { udid: target, items: res.items, width: res.width, height: res.height },
    };
  }
);

server.registerTool(
  "sim_screenshot",
  {
    title: "截取 iOS 模拟器画面",
    description:
      "获取目标 iOS 模拟器的原生高清截图。可选开启 som (@t1/@t2 元素编号框) 或 grid (10×20 坐标标尺网格)。多项目并行时请传 udid 或 project。",
    inputSchema: {
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
      waitSettled: z.boolean().optional().describe("是否等待画面稳定后再截图，默认 true"),
      som: z.boolean().optional().describe("是否在截图上叠加 Set-of-Mark (@t1/@t2) 编号框，默认 false"),
      grid: z.boolean().optional().describe("是否在截图上叠加 10×20 归一化坐标参考网格，默认 false"),
    },
  },
  async ({ udid, project, waitSettled = true, som = false, grid = false }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    if (waitSettled) {
      await sim.waitSettled({ quietMs: 220, timeoutMs: 2500, udid: target });
    }
    const meta = sim.getSessionSnapshot(target).streamMeta;
    if (som || grid) {
      const vis = await sim.inspectScreen(target, { som, grid, useLiveFrame: false });
      const list = vis.items.length
        ? `\n\n识别到的元素引用：\n` +
          vis.items.map((it) => `${it.ref} "${it.text}" (${it.x.toFixed(2)}, ${it.y.toFixed(2)})`).join("\n")
        : "";
      return {
        content: [
          {
            type: "text",
            text: `已截取设备 [${target}] 带辅助标注的画面（${som ? "SoM 编号框" : ""}${som && grid ? " + " : ""}${grid ? "10×20 坐标网格" : ""}，逻辑尺寸 ${meta.pointWidth || "?"}×${meta.pointHeight || "?"} pt）。${list}`,
          },
          { type: "image", data: vis.overlayBase64, mimeType: vis.mimeType },
        ],
      };
    }
    const shot = await sim.takeScreenshot(target, { format: "jpeg" });
    return {
      content: [
        {
          type: "text",
          text: `已截取模拟器高清画面（${shot.deviceName} [${target}]，逻辑尺寸 ${meta.pointWidth || "?"}×${meta.pointHeight || "?"} pt @${meta.scale || 3}x，文件：${shot.path}）。`,
        },
        { type: "image", data: shot.base64, mimeType: shot.mimeType },
      ],
    };
  }
);

server.registerTool(
  "sim_tap",
  {
    title: "点击 iOS 模拟器屏幕",
    description:
      "在目标模拟器屏幕上执行点击或长按。优先推荐使用语义定位 text 或 ref (@t3)；多台模拟器并行时请传 udid 或 project 防止误点其他项目的设备。",
    inputSchema: {
      text: z.string().optional().describe("推荐：按屏幕上显示的文字自动定位并点击"),
      ref: z.string().optional().describe("推荐：按 sim_inspect_screen 或 SoM 截图中的短引用（如 '@t3'）点击"),
      index: z.number().int().min(0).optional(),
      x: z.number().min(0).max(1).optional(),
      y: z.number().min(0).max(1).optional(),
      pointX: z.number().min(0).optional(),
      pointY: z.number().min(0).optional(),
      offsetX: z.number().min(-0.5).max(0.5).optional(),
      offsetY: z.number().min(-0.5).max(0.5).optional(),
      holdMs: z.number().min(20).max(3000).optional(),
      label: z.string().optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ text, ref, index = 0, x, y, pointX, pointY, offsetX = 0, offsetY = 0, holdMs = 70, label, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    let pt;
    let desc = label || "";
    if (ref || text) {
      const matched = await sim.resolveTargetByTextOrRef({ ref, text, index, udid: target });
      pt = {
        x: Math.min(1, Math.max(0, matched.x + offsetX)),
        y: Math.min(1, Math.max(0, matched.y + offsetY)),
      };
      desc = desc || `${matched.ref} "${matched.matchedText}"`;
    } else {
      const base = sim.normalizeCoords({ x, y, pointX, pointY }, target);
      pt = {
        x: Math.min(1, Math.max(0, base.x + offsetX)),
        y: Math.min(1, Math.max(0, base.y + offsetY)),
      };
    }
    sim.broadcastAgentAction({ type: "tap", x: pt.x, y: pt.y, label: desc || "点击" }, target);
    await sim.sendInput({ type: "tap", x: pt.x, y: pt.y, hold: holdMs }, target);
    return {
      content: [
        { type: "text", text: `已在设备 [${target}] 点击 (${pt.x.toFixed(3)}, ${pt.y.toFixed(3)})${desc ? ` [${desc}]` : ""}，按住 ${holdMs}ms。` },
      ],
    };
  }
);

server.registerTool(
  "sim_swipe",
  {
    title: "滑动 iOS 模拟器屏幕",
    description:
      "在目标模拟器屏幕上执行平滑滑动手势。推荐优先使用语义预设 preset（back / scroll_down / scroll_up / scroll_left / scroll_right / pull_refresh / dismiss_modal）。",
    inputSchema: {
      preset: z
        .enum(["back", "scroll_down", "scroll_up", "scroll_left", "scroll_right", "pull_refresh", "dismiss_modal"])
        .optional(),
      x1: z.number().min(0).max(1).optional(),
      y1: z.number().min(0).max(1).optional(),
      x2: z.number().min(0).max(1).optional(),
      y2: z.number().min(0).max(1).optional(),
      pointX1: z.number().min(0).optional(),
      pointY1: z.number().min(0).optional(),
      pointX2: z.number().min(0).optional(),
      pointY2: z.number().min(0).optional(),
      durationMs: z.number().min(50).max(3000).optional(),
      label: z.string().optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ preset, x1, y1, x2, y2, pointX1, pointY1, pointX2, pointY2, durationMs, label, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    const pre = resolveSwipePreset(preset);
    const p1 = pre ? { x: pre.x1, y: pre.y1 } : sim.normalizeCoords({ x: x1, y: y1, pointX: pointX1, pointY: pointY1 }, target);
    const p2 = pre ? { x: pre.x2, y: pre.y2 } : sim.normalizeCoords({ x: x2, y: y2, pointX: pointX2, pointY: pointY2 }, target);
    const dur = durationMs ?? pre?.durationMs ?? 260;
    const desc = label || pre?.label || "滑动";
    sim.broadcastAgentAction({ type: "swipe", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, label: desc }, target);
    await sim.sendInput({ type: "swipe", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, duration: dur, steps: 18 }, target);
    return {
      content: [
        { type: "text", text: `已在设备 [${target}] 执行${desc} (${p1.x.toFixed(2)}, ${p1.y.toFixed(2)}) -> (${p2.x.toFixed(2)}, ${p2.y.toFixed(2)})。` },
      ],
    };
  }
);

server.registerTool(
  "sim_type",
  {
    title: "向 iOS 模拟器输入文本",
    description: "向目标模拟器当前聚焦的输入框键入文本（自动支持英文 ASCII 与中文剪贴板粘贴）。",
    inputSchema: {
      text: z.string().describe("要输入的文本内容"),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ text, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    sim.broadcastAgentAction({ type: "type", label: `输入 "${text.slice(0, 16)}${text.length > 16 ? "…" : ""}"` }, target);
    await sim.typeText(text, target);
    return { content: [{ type: "text", text: `已向设备 [${target}] 输入文本（长度 ${text.length} 字符）。` }] };
  }
);

server.registerTool(
  "sim_wait_settled",
  {
    title: "等待模拟器画面稳定",
    description: "等待目标模拟器界面转场动画或加载完成（连续指定毫秒无新帧变化）。",
    inputSchema: {
      quietMs: z.number().min(100).max(2000).optional(),
      timeoutMs: z.number().min(500).max(15000).optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ quietMs = 260, timeoutMs = 4000, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    const res = await sim.waitSettled({ quietMs, timeoutMs, udid: target });
    return {
      content: [
        {
          type: "text",
          text: res.settled
            ? `设备 [${target}] 画面已稳定（耗时 ${res.elapsedMs}ms）。`
            : `设备 [${target}] 等待超时（${res.elapsedMs}ms），画面可能仍有持续动画。`,
        },
      ],
    };
  }
);

server.registerTool(
  "sim_wait_text",
  {
    title: "等待屏幕上出现或消失指定文字",
    description: "持续检测目标模拟器屏幕 OCR，直到目标文字出现（或 disappear: true 等待其消失）。",
    inputSchema: {
      text: z.string().describe("要等待的目标文字（子串匹配）"),
      disappear: z.boolean().optional(),
      timeoutMs: z.number().min(500).max(30000).optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ text, disappear = false, timeoutMs = 8000, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    const res = await sim.waitForText({ text, disappear, timeoutMs, udid: target });
    if (res.matched) {
      return {
        content: [
          {
            type: "text",
            text: disappear
              ? `设备 [${target}] 文字 "${text}" 已消失（耗时 ${res.elapsedMs}ms）。`
              : `设备 [${target}] 已检测到文字 "${res.item.text}" (${res.item.ref}，位置 ${res.item.x.toFixed(2)}, ${res.item.y.toFixed(2)}，耗时 ${res.elapsedMs}ms)。`,
          },
        ],
      };
    }
    return {
      content: [{ type: "text", text: `设备 [${target}] 等待超时（${res.elapsedMs}ms）：文字 "${text}" 未${disappear ? "消失" : "出现"}。` }],
    };
  }
);

server.registerTool(
  "sim_batch",
  {
    title: "批量执行多步模拟器操作",
    description:
      "在目标模拟器上顺序执行多个动作（tap / swipe / type / button / sleep / wait_settled / wait_text），并在完成后可选返回高清截图。",
    inputSchema: {
      steps: z
        .array(
          z.object({
            action: z.enum(["tap", "swipe", "type", "button", "sleep", "wait_settled", "wait_text"]),
            text: z.string().optional(),
            ref: z.string().optional(),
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
      returnScreenshot: z.boolean().optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ steps, returnScreenshot = true, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    const log = [];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s.action === "tap") {
        let pt;
        let desc = s.label || "";
        if (s.ref || s.text) {
          const matched = await sim.resolveTargetByTextOrRef({ ref: s.ref, text: s.text, index: s.index || 0, udid: target });
          pt = {
            x: Math.min(1, Math.max(0, matched.x + (s.offsetX || 0))),
            y: Math.min(1, Math.max(0, matched.y + (s.offsetY || 0))),
          };
          desc = desc || `${matched.ref} "${matched.matchedText}"`;
        } else {
          const base = sim.normalizeCoords(s, target);
          pt = {
            x: Math.min(1, Math.max(0, base.x + (s.offsetX || 0))),
            y: Math.min(1, Math.max(0, base.y + (s.offsetY || 0))),
          };
        }
        sim.broadcastAgentAction({ type: "tap", x: pt.x, y: pt.y, label: desc || `步骤 ${i + 1}: 点击` }, target);
        await sim.sendInput({ type: "tap", x: pt.x, y: pt.y, hold: s.durationMs || 70 }, target);
        await new Promise((r) => setTimeout(r, 150));
        log.push(`${i + 1}. 点击 ${desc || `(${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`}`);
      } else if (s.action === "swipe") {
        const pre = resolveSwipePreset(s.preset);
        const p1 = pre ? { x: pre.x1, y: pre.y1 } : sim.normalizeCoords(s, target);
        const p2 = pre ? { x: pre.x2, y: pre.y2 } : sim.normalizeCoords({ x: s.x2, y: s.y2, pointX: s.pointX2, pointY: s.pointY2 }, target);
        const dur = s.durationMs || pre?.durationMs || 260;
        const desc = s.label || pre?.label || `步骤 ${i + 1}: 滑动`;
        sim.broadcastAgentAction({ type: "swipe", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, label: desc }, target);
        await sim.sendInput({ type: "swipe", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, duration: dur, steps: 16 }, target);
        await new Promise((r) => setTimeout(r, dur + 120));
        log.push(`${i + 1}. ${desc} (${p1.x.toFixed(2)},${p1.y.toFixed(2)})->(${p2.x.toFixed(2)},${p2.y.toFixed(2)})`);
      } else if (s.action === "type") {
        sim.broadcastAgentAction({ type: "type", label: `步骤 ${i + 1}: 输入文本` }, target);
        await sim.typeText(s.text || "", target);
        await new Promise((r) => setTimeout(r, 120));
        log.push(`${i + 1}. 输入 "${(s.text || "").slice(0, 20)}"`);
      } else if (s.action === "button") {
        const btn = s.button || "home";
        sim.broadcastAgentAction({ type: "button", label: `步骤 ${i + 1}: ${btn}` }, target);
        if (btn === "shake") await sim.shake(target);
        else if (btn === "keyboard") await sim.sendInput({ type: "key-tap", usage: 14, modifiers: [227] }, target);
        else await sim.sendInput({ type: "button-tap", name: btn }, target);
        await new Promise((r) => setTimeout(r, 180));
        log.push(`${i + 1}. 按键 ${btn}`);
      } else if (s.action === "sleep") {
        const ms = Math.min(5000, Math.max(50, s.durationMs || 300));
        await new Promise((r) => setTimeout(r, ms));
        log.push(`${i + 1}. 等待 ${ms}ms`);
      } else if (s.action === "wait_settled") {
        const res = await sim.waitSettled({ quietMs: 240, timeoutMs: s.durationMs || 3000, udid: target });
        log.push(`${i + 1}. 等待画面稳定 (${res.elapsedMs}ms)`);
      } else if (s.action === "wait_text") {
        const res = await sim.waitForText({
          text: s.text || "",
          disappear: Boolean(s.disappear),
          timeoutMs: s.durationMs || 8000,
          udid: target,
        });
        log.push(`${i + 1}. 等待文字 "${s.text}" ${s.disappear ? "消失" : "出现"}: ${res.matched ? `成功 (${res.elapsedMs}ms)` : "超时"}`);
      }
    }

    const content = [{ type: "text", text: `设备 [${target}] 批量执行完成：\n${log.join("\n")}` }];
    if (returnScreenshot) {
      await sim.waitSettled({ quietMs: 220, timeoutMs: 2500, udid: target });
      const shot = await sim.takeScreenshot(target, { format: "jpeg" });
      content.push({ type: "image", data: shot.base64, mimeType: shot.mimeType });
    }
    return { content };
  }
);

server.registerTool(
  "sim_diagnose",
  {
    title: "模拟器视觉与日志联合诊断",
    description: "一次调用同时获取目标模拟器的稳定高清截图、设备屏幕信息与最近 20 秒日志。",
    inputSchema: {
      processName: z.string().optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ processName = "", udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    await sim.waitSettled({ quietMs: 200, timeoutMs: 2000, udid: target });
    const [shot, logs] = await Promise.all([
      sim.takeScreenshot(target, { format: "jpeg" }),
      sim.getRecentLogs(target, { processName, lastSeconds: 20, limit: 60 }).catch((e) => `日志获取失败: ${e.message}`),
    ]);
    const meta = sim.getSessionSnapshot(target).streamMeta;
    return {
      content: [
        {
          type: "text",
          text: `### 模拟器诊断报告\n- 设备：${shot.deviceName} [${target}] (${meta.pointWidth || "?"}×${meta.pointHeight || "?"} pt @${meta.scale || 3}x)\n- 截图路径：${shot.path}\n\n#### 近期日志：\n\`\`\`\n${logs || "无匹配日志"}\n\`\`\``,
        },
        { type: "image", data: shot.base64, mimeType: shot.mimeType },
      ],
    };
  }
);

server.registerTool(
  "sim_button",
  {
    title: "按下模拟器硬件键或系统快捷键",
    description: "触发目标模拟器的硬件按键或快捷动作（home / lock / side / siri / shake / keyboard）。",
    inputSchema: {
      button: z.enum(["home", "lock", "side", "siri", "shake", "keyboard"]),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ button, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    if (button === "shake") {
      await sim.shake(target);
    } else if (button === "keyboard") {
      await sim.sendInput({ type: "key-tap", usage: 14, modifiers: [227] }, target);
    } else {
      await sim.sendInput({ type: "button-tap", name: button }, target);
    }
    return { content: [{ type: "text", text: `已在设备 [${target}] 触发按键：${button}` }] };
  }
);

server.registerTool(
  "sim_open_url",
  {
    title: "打开 Deep Link 或 URL",
    description: "在目标模拟器中打开指定 URL、Universal Link 或自定义 Scheme Deep Link。",
    inputSchema: {
      url: z.string().describe("目标 URL，如 myapp://detail/123 或 https://example.com"),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ url, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    await sim.openUrl(url, target);
    return { content: [{ type: "text", text: `已在设备 [${target}] 打开链接：${url}` }] };
  }
);

server.registerTool(
  "sim_appearance",
  {
    title: "切换模拟器深浅色模式",
    description: "一键切换目标 iOS 模拟器的系统外观（light / dark）。",
    inputSchema: {
      mode: z.enum(["light", "dark"]),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ mode, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    await sim.setAppearance(mode, target);
    return { content: [{ type: "text", text: `已将设备 [${target}] 外观切换为：${mode}` }] };
  }
);

server.registerTool(
  "sim_app_control",
  {
    title: "管理模拟器上的 App",
    description: "在目标模拟器上列出用户已安装 App，或安装/启动/终止指定 App。",
    inputSchema: {
      action: z.enum(["list", "launch", "terminate", "install"]),
      bundleId: z.string().optional(),
      appPath: z.string().optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ action, bundleId, appPath, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    if (action === "list") {
      const apps = await sim.listApps(target);
      const text = apps.length
        ? `设备 [${target}] 已安装应用：\n` + apps.map((a) => `- ${a.name} (${a.bundleId}) ${a.version}`).join("\n")
        : `设备 [${target}] 未安装第三方用户 App。`;
      return { content: [{ type: "text", text }], structuredContent: { udid: target, apps } };
    }
    if (action === "launch") {
      const res = await sim.launchApp(bundleId || "", target);
      return { content: [{ type: "text", text: `已在设备 [${target}] 启动 ${bundleId} (${res.output})` }] };
    }
    if (action === "terminate") {
      await sim.terminateApp(bundleId || "", target);
      return { content: [{ type: "text", text: `已在设备 [${target}] 终止 ${bundleId}` }] };
    }
    if (action === "install") {
      await sim.installApp(appPath || "", target);
      return { content: [{ type: "text", text: `已在设备 [${target}] 安装应用：${appPath}` }] };
    }
    return { content: [{ type: "text", text: "不支持的操作" }] };
  }
);

server.registerTool(
  "sim_slim",
  {
    title: "一键瘦身或恢复原厂 iOS 模拟器（最高降 78% 内存）",
    description:
      "为目标模拟器原子写入 launchd disabled.plist 禁用 ~170 个开发无关后台服务并重启生效，大幅降低多开并行时的内存占用。",
    inputSchema: {
      enable: z.boolean(),
      exceptCategories: z.array(z.string()).optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ enable, exceptCategories = [], udid = "", project = "" }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    const res = await sim.setSlimMode({ udid: target, enable, exceptCategories, reboot: true });
    const b = res.beforeStats;
    const a = res.afterStats;
    const diff =
      b.ok && a.ok
        ? `\n- 进程数：${b.processCount} → ${a.processCount}\n- 独占物理内存：${(b.memoryMB / 1024).toFixed(2)} GB → ${(a.memoryMB / 1024).toFixed(2)} GB`
        : "";
    return {
      content: [
        {
          type: "text",
          text: `设备 [${target}] ${enable ? "已开启极速瘦身模式" : "已恢复原厂后台服务"}（已禁用 ${res.status.disabledCount}/${res.status.managedTotal} 个后台服务）。${diff}`,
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
    description: "读取目标模拟器的近期系统或指定进程日志。",
    inputSchema: {
      processName: z.string().optional(),
      lastSeconds: z.number().min(5).max(300).optional(),
      limit: z.number().min(10).max(300).optional(),
      udid: z.string().optional().describe(UDID_PARAM_DESC),
      project: z.string().optional().describe(PROJECT_PARAM_DESC),
    },
  },
  async ({ processName = "", lastSeconds = 30, limit = 80, udid, project }) => {
    const target = await sim.resolveAgentTargetUDID({ udid, project, requireExplicitOnMultiBoot: true });
    const logs = await sim.getRecentLogs(target, { processName, lastSeconds, limit });
    return { content: [{ type: "text", text: logs || "近期无匹配日志。" }] };
  }
);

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
