// main.js
// Antigravity iOS Simulator MCP App 主入口（零闪烁持久舞台架构 · 交互与视觉精修版）
// 核心架构：
// 1. #sim-canvas 与舞台壳体只挂载一次，切工具/切色标/开抽屉绝不销毁重绘视频画布
// 2. ResizeObserver 自动响应舞台尺寸变化，实时向 GPU 上报最优物理渲染宽度
// 3. Latest-Frame-Only + rAF 渲染管线 + WS 断连自动恢复新端口
// 4. 微帧插值滚轮（同时兼容触控板与单格刻度鼠标）、Mac 剪贴板 Cmd+V 直通、智能避让标注浮窗

import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { SEMANTIC_COLORS, LOCATION_PRESETS, KEY_CODE_TO_HID, ICONS, escapeHtml } from "./icons.js";
import { createRecorderController, formatRecTime } from "./recording.js";
import { renderAnnotatedDataUrl, renderAnnotatedThumbnailDataUrl, renderInkSvgMarkup, buildPagesMarkdown } from "./annotate.js";

const app = new App({ name: "iOS Simulator", version: "2.0.0" }, {});

const state = {
  connected: false,
  canMessage: false,
  canUpdateContext: false,
  wsUrl: "",
  ws: null,
  wsConnected: false,
  pinnedUdid: "", // 当前窗口面板独立锁定的模拟器 UDID（与同机其他项目窗口完全隔离）
  viewerCounts: {},
  preflight: null,
  devices: [],
  newSimNameDraft: "",
  newSimPreSlim: true,
  createBusy: false,
  streamMeta: { status: "idle", deviceUDID: "", deviceName: "", pixelWidth: 0, pixelHeight: 0, pointWidth: 0, pointHeight: 0, scale: 3, fps: 0 },
  hasRenderedFrame: false,
  busyLabel: "",
  refreshing: false,
  streamPreset: "balanced", // smooth (30fps) | balanced (45fps) | hd (60fps)
  appearance: "light",
  slimInfo: null,
  slimKeepCats: [],
  slimBusy: false,
  statusBarDemo: false,
  paused: false,
  annotateMode: false,
  drawTool: "box", // interact (V) | box (R) | pen (D) | arrow (A)
  activeColorIdx: 0,
  strokes: [],
  annotations: [],
  archivedPages: [],
  pendingAnn: null, // { id, editingId?, index, x, y, w, h, color, tag, comment }
  inspectMode: false,
  inspectLoading: false,
  inspectShowAll: false,
  uiElements: [],
  hoveredElement: null,
  previewImageUrl: "",
  previewTitle: "",
  toolboxOpen: false,
  deeplinkDraft: "",
  textDraft: "",
  devicesPopoverOpen: false,
  reviewsPopoverOpen: false,
  reviews: [],
  apps: [],
  confirmDeleteUdid: "",
  rec: { mode: "idle", region: null, startTime: 0, elapsedSec: 0, frameCount: 0, note: "", saved: null },
};

// 持久化 DOM 引用（只挂载一次，永不销毁）
let canvasEl = null;
let canvasCtx = null;
let screenWrapEl = null;
let stageEl = null;
let loadingOverlayEl = null;
let pausedPillEl = null;
let frameDecoding = false;
let pendingFrameBlob = null;
let lastFrameBitmap = null;
let lastReportedWidth = 0;
let lastRpcFrameSeq = -1;
let fallbackRunning = false;
let wsRetryCount = 0;
let toastTimer = null;
let aiBannerTimer = null;

const callTool = (name, args = {}) => app.callServerTool({ name, arguments: args });

function showToast(text) {
  let el = document.getElementById("sim-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "sim-toast";
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = "none"; }, 2400);
}

const recorder = createRecorderController({
  state,
  getCanvas: () => canvasEl,
  callTool,
  showToast,
  updateUI: () => updateSlots(),
});

// ============================================================================
// MCP App 生命周期（connect 前注册）
// ============================================================================

app.ontoolinput = () => updateSlots();
app.ontoolresult = (res) => { if (res?.structuredContent) applySnapshot(res.structuredContent); };
app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  mountPersistentShell();
  updateSlots();
  await app.connect();
  state.connected = true;

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() || {};
  state.canMessage = Boolean(caps.message);
  state.canUpdateContext = Boolean(caps.updateModelContext);

  if (!state.wsUrl) await refreshState();
  else updateSlots();
}

function subscribeWsDevice(udid) {
  if (!udid) return;
  if (state.wsConnected && state.ws?.readyState === 1) {
    state.ws.send(JSON.stringify({ type: "subscribe", udid }));
    reportViewportWidth(true);
  }
}

function applySnapshot(snap) {
  if (!snap) return;
  const prevUDID = state.pinnedUdid || state.streamMeta.deviceUDID;
  const incomingUdid = snap.activeUDID || snap.streamMeta?.deviceUDID || "";
  if (incomingUdid && (!state.pinnedUdid || snap._forcePin)) {
    state.pinnedUdid = incomingUdid;
  }
  if (Array.isArray(snap.devices)) {
    state.devices = snap.devices;
    // 若当前锁定设备已关机或被删除，自动回退到快照建议的活跃设备
    const stillBooted = state.devices.some((d) => d.state === "Booted" && d.udid === state.pinnedUdid);
    if (!stillBooted) {
      state.pinnedUdid = incomingUdid && state.devices.some((d) => d.state === "Booted" && d.udid === incomingUdid)
        ? incomingUdid
        : (state.devices.find((d) => d.state === "Booted")?.udid || "");
    }
  }
  if (snap.wsUrl && snap.wsUrl !== state.wsUrl) {
    state.wsUrl = snap.wsUrl;
    wsRetryCount = 0;
    connectWebSocket();
  } else if (state.pinnedUdid && state.pinnedUdid !== prevUDID) {
    state.hasRenderedFrame = false;
    subscribeWsDevice(state.pinnedUdid);
  }
  if (snap.preflight) state.preflight = snap.preflight;
  if (snap.streamMeta && (!state.pinnedUdid || !snap.streamMeta.deviceUDID || snap.streamMeta.deviceUDID === state.pinnedUdid)) {
    state.streamMeta = { ...state.streamMeta, ...snap.streamMeta };
  }
  if (typeof snap.maxFps === "number") {
    state.streamPreset = snap.maxFps <= 32 ? "smooth" : snap.maxFps >= 55 ? "hd" : "balanced";
  }
  if (snap.appearance) state.appearance = snap.appearance;
  if (snap.slimInfo !== undefined) state.slimInfo = snap.slimInfo;
  if (Array.isArray(snap.annotations)) state.annotations = snap.annotations;
  if (Array.isArray(snap.reviews)) state.reviews = snap.reviews;
  updateSlots();
}

async function refreshState() {
  try {
    const res = await callTool("app_get_state", { udid: state.pinnedUdid || undefined });
    if (res?.structuredContent) applySnapshot(res.structuredContent);
  } catch (err) {
    showToast(`刷新状态失败: ${err?.message || err}`);
  }
}

// ============================================================================
// 高速 WebSocket 帧流 + 自动去重 RPC 降级 + Latest-Frame-Only 渲染
// ============================================================================

function connectWebSocket() {
  if (!state.wsUrl) return;
  if (state.ws) { try { state.ws.close(); } catch {} state.ws = null; }
  try {
    const targetUrl = state.pinnedUdid
      ? `${state.wsUrl}${state.wsUrl.includes("?") ? "&" : "?"}udid=${encodeURIComponent(state.pinnedUdid)}`
      : state.wsUrl;
    const ws = new WebSocket(targetUrl);
    ws.binaryType = "blob";
    state.ws = ws;

    ws.onopen = () => {
      state.wsConnected = true;
      wsRetryCount = 0;
      fallbackRunning = false;
      if (state.pinnedUdid) subscribeWsDevice(state.pinnedUdid);
      updateTopbarTelemetry();
      reportViewportWidth(true);
    };

    ws.onmessage = (event) => {
      if (typeof event.data === "string") {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "meta" && msg.data) {
            if (!state.pinnedUdid && msg.data.deviceUDID) {
              state.pinnedUdid = msg.data.deviceUDID;
            }
            const prevStatus = state.streamMeta.status;
            const prevUdid = state.streamMeta.deviceUDID;
            if (msg.data.deviceUDID && prevUdid && msg.data.deviceUDID !== prevUdid) {
              state.hasRenderedFrame = false;
            }
            state.streamMeta = { ...state.streamMeta, ...msg.data };
            if (prevStatus !== state.streamMeta.status) updateSlots();
            else updateTopbarTelemetry();
          } else if (msg.type === "viewers" && msg.counts) {
            state.viewerCounts = msg.counts;
            if (state.devicesPopoverOpen) updateSlots();
          } else if (msg.type === "stats") {
            state.streamMeta.fps = msg.fps || 0;
            updateTopbarTelemetry();
          } else if (msg.type === "agent-action" && msg.action) {
            renderAgentAction(msg.action);
          }
        } catch {}
        return;
      }
      if (!state.paused && event.data instanceof Blob) enqueueLatestFrame(event.data);
    };

    ws.onclose = () => {
      state.wsConnected = false;
      updateTopbarTelemetry();
      startFallbackLoop();
      if (wsRetryCount < 3 && state.wsUrl) {
        const delay = 3000 * Math.pow(2, wsRetryCount++);
        setTimeout(() => { if (!state.wsConnected && state.wsUrl) connectWebSocket(); }, delay);
      }
    };
    ws.onerror = () => { state.wsConnected = false; startFallbackLoop(); };
  } catch {
    startFallbackLoop();
  }
}

function startFallbackLoop() {
  if (fallbackRunning) return;
  fallbackRunning = true;
  (async () => {
    while (fallbackRunning && !state.wsConnected) {
      if (state.paused || !state.connected) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      let delay = 90;
      try {
        const rect = canvasEl?.getBoundingClientRect();
        const vw = rect?.width ? Math.ceil(rect.width * (window.devicePixelRatio || 2)) : 0;
        const res = await callTool("app_get_frame", {
          udid: state.pinnedUdid || undefined,
          sinceSeq: lastRpcFrameSeq,
          viewportWidth: vw || undefined,
        });
        const d = res?.structuredContent;
        if (d?.wsUrl && d.wsUrl !== state.wsUrl) {
          state.wsUrl = d.wsUrl;
          wsRetryCount = 0;
          connectWebSocket();
        }
        if (d?.meta) {
          const prev = state.streamMeta.status;
          state.streamMeta = { ...state.streamMeta, ...d.meta };
          if (prev !== state.streamMeta.status) updateSlots();
          else updateTopbarTelemetry();
        }
        if (typeof d?.seq === "number") lastRpcFrameSeq = d.seq;
        if (d?.frameBase64) {
          const bin = atob(d.frameBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          enqueueLatestFrame(new Blob([bytes], { type: "image/jpeg" }));
          delay = 28;
        }
      } catch {
        delay = 220;
      }
      await new Promise((r) => setTimeout(r, delay));
    }
    fallbackRunning = false;
  })();
}

function enqueueLatestFrame(blob) {
  pendingFrameBlob = blob;
  if (frameDecoding) return;
  frameDecoding = true;
  (async () => {
    while (pendingFrameBlob && !state.paused) {
      const next = pendingFrameBlob;
      pendingFrameBlob = null;
      await drawBlobFrame(next);
    }
    frameDecoding = false;
  })();
}

async function drawBlobFrame(blob) {
  if (!canvasEl || !canvasCtx) return;
  try {
    const bmp = await createImageBitmap(blob);
    await new Promise((resolve) => {
      requestAnimationFrame(() => {
        if (lastFrameBitmap) { try { lastFrameBitmap.close(); } catch {} }
        lastFrameBitmap = bmp;
        if (canvasEl.width !== bmp.width || canvasEl.height !== bmp.height) {
          canvasEl.width = bmp.width;
          canvasEl.height = bmp.height;
          fitCanvasToStage();
        }
        canvasCtx.drawImage(bmp, 0, 0);
        if (!state.hasRenderedFrame) {
          state.hasRenderedFrame = true;
          syncScreenOverlays();
        }
        resolve();
      });
    });
  } catch {}
}

function syncScreenOverlays() {
  if (loadingOverlayEl) {
    const showLoading = Boolean(state.busyLabel) || !state.hasRenderedFrame;
    if (showLoading) {
      const label = state.busyLabel || "正在连接高清画面流...";
      const sub = state.streamMeta.deviceName ? escapeHtml(state.streamMeta.deviceName) : "CoreSimulator IOSurface 直出";
      loadingOverlayEl.className = "screen-loading-overlay";
      loadingOverlayEl.innerHTML = `<div class="loading-spinner"></div><div class="loading-label">${escapeHtml(label)}</div><div class="loading-sub">${sub}</div>`;
    } else {
      loadingOverlayEl.className = "screen-loading-overlay hidden";
      loadingOverlayEl.innerHTML = "";
    }
  }
  if (pausedPillEl) {
    const isManualPause = state.paused && !state.annotateMode && !state.inspectMode;
    pausedPillEl.className = isManualPause ? "screen-paused-pill" : "screen-paused-pill hidden";
  }
}

function fitCanvasToStage() {
  if (!canvasEl || !stageEl || !canvasEl.width || !canvasEl.height) return;
  const maxW = Math.max(120, stageEl.clientWidth - 36);
  const maxH = Math.max(180, stageEl.clientHeight - 36);
  const aspect = canvasEl.width / canvasEl.height;
  let w = maxW;
  let h = w / aspect;
  if (h > maxH) { h = maxH; w = h * aspect; }
  canvasEl.style.width = `${Math.floor(w)}px`;
  canvasEl.style.height = `${Math.floor(h)}px`;
  reportViewportWidth(false);
}

function reportViewportWidth(force) {
  if (!canvasEl || !state.wsConnected || state.ws?.readyState !== 1) return;
  const rect = canvasEl.getBoundingClientRect();
  if (!rect.width) return;
  const pw = Math.ceil(rect.width * (window.devicePixelRatio || 2));
  if (!force && Math.abs(pw - lastReportedWidth) < 40) return;
  lastReportedWidth = pw;
  state.ws.send(JSON.stringify({ type: "viewport", width: pw, udid: state.pinnedUdid || undefined }));
}

function sendInput(event) {
  const udid = state.pinnedUdid || state.streamMeta.deviceUDID || undefined;
  if (state.wsConnected && state.ws?.readyState === 1) {
    state.ws.send(JSON.stringify({ type: "input", udid, event }));
  } else {
    callTool("app_send_input", { udid, event }).catch(() => {});
  }
}

async function runDeviceAction(action, payload = {}) {
  try {
    const udid = state.pinnedUdid || state.streamMeta.deviceUDID || undefined;
    const res = await callTool("app_device_action", { action, udid, payload });
    return res?.structuredContent;
  } catch (err) {
    showToast(`操作失败: ${err?.message || err}`);
    return null;
  }
}

// ============================================================================
// 跨页标注、智能锚定评论浮窗、AI 轨迹与持久化评审单逻辑
// ============================================================================

const getNextAnnIndex = () =>
  state.archivedPages.reduce((s, p) => s + (p.items?.length || 0), 0) + state.annotations.length + 1;

function openEditAnnotation(annId) {
  const found = state.annotations.find((a) => a.id === annId);
  if (!found) return;
  const colIdx = SEMANTIC_COLORS.findIndex((c) => c.color === found.color);
  if (colIdx >= 0) state.activeColorIdx = colIdx;
  state.pendingAnn = { ...found, editingId: found.id };
  updateSlots();
}

// 根据选框在舞台中的真实位置智能锚定评论浮窗，绝不遮挡所选 UI 元素
function computeAnnPopoverStyle(ann) {
  if (!stageEl || !canvasEl || !ann) {
    return "left:50%;top:50%;transform:translate(-50%,-50%);";
  }
  const sr = stageEl.getBoundingClientRect();
  const cr = canvasEl.getBoundingClientRect();
  if (!sr.width || !cr.width) {
    return "left:50%;top:50%;transform:translate(-50%,-50%);";
  }
  const popW = Math.min(264, Math.max(210, sr.width - 20));
  const popH = 172;
  const boxL = cr.left - sr.left + ann.x * cr.width;
  const boxT = cr.top - sr.top + ann.y * cr.height;
  const boxR = boxL + ann.w * cr.width;
  const boxB = boxT + ann.h * cr.height;
  const centerX = (boxL + boxR) / 2;

  const left = Math.round(Math.min(sr.width - popW - 10, Math.max(10, centerX - popW / 2)));
  let top;
  if (sr.height - boxB >= popH + 14) {
    top = Math.round(boxB + 10);
  } else if (boxT >= popH + 14) {
    top = Math.round(boxT - popH - 10);
  } else {
    top = Math.round(Math.max(10, sr.height - popH - 12));
  }
  return `left:${left}px;top:${top}px;width:${popW}px;`;
}

function archiveCurrentPageIfNeeded() {
  if (!state.annotations.length && !state.strokes.length) return false;
  state.archivedPages.push({
    pageIndex: state.archivedPages.length + 1,
    imageDataUrl: renderAnnotatedDataUrl(canvasEl, state.annotations, state.strokes),
    thumbDataUrl: renderAnnotatedThumbnailDataUrl(canvasEl, state.annotations, state.strokes),
    items: [...state.annotations],
    strokes: [...state.strokes],
    strokeCount: state.strokes.length,
    deviceName: state.streamMeta.deviceName || "iOS Simulator",
    deviceUDID: state.pinnedUdid || state.streamMeta.deviceUDID || "",
    appearance: state.appearance,
    pointWidth: state.streamMeta.pointWidth || 393,
    pointHeight: state.streamMeta.pointHeight || 852,
    scale: state.streamMeta.scale || 3,
  });
  state.annotations = [];
  state.strokes = [];
  return true;
}

function switchAnnotateTool(tool) {
  if (tool === "interact") {
    const archived = archiveCurrentPageIfNeeded();
    state.drawTool = "interact";
    state.paused = false;
    state.pendingAnn = null;
    showToast(
      archived
        ? `已保存第 ${state.archivedPages.length} 页标注，可自由切页，切好后按 R/D/A 继续标`
        : "操作模式：可直接点击/滚轮切换页面"
    );
  } else {
    state.drawTool = tool;
    state.paused = true;
  }
  updateSlots();
}

function buildAllPagesBundle() {
  const pages = [...state.archivedPages];
  if (state.annotations.length || state.strokes.length) {
    pages.push({
      pageIndex: pages.length + 1,
      imageDataUrl: renderAnnotatedDataUrl(canvasEl, state.annotations, state.strokes),
      items: [...state.annotations],
      strokeCount: state.strokes.length,
      deviceName: state.streamMeta.deviceName || "iOS Simulator",
      deviceUDID: state.pinnedUdid || state.streamMeta.deviceUDID || "",
      appearance: state.appearance,
      pointWidth: state.streamMeta.pointWidth || 393,
      pointHeight: state.streamMeta.pointHeight || 852,
      scale: state.streamMeta.scale || 3,
    });
  }
  return pages;
}

async function sendOrAttachAnnotations(asContext) {
  const pages = buildAllPagesBundle();
  if (!pages.length) return;
  try {
    const links = [];
    for (const p of pages) {
      const saved = (await callTool("app_save_annotation", { imageDataUrl: p.imageDataUrl, label: `iOS UI 标注 · 页面 ${p.pageIndex}` }))?.structuredContent;
      if (saved?.path) p.savedPath = saved.path;
      if (saved?.uri) links.push({ type: "resource_link", uri: saved.uri, name: `iOS 标注图 · 页面 ${p.pageIndex}`, mimeType: "image/png" });
    }
    const md = buildPagesMarkdown(pages);
    if (asContext) {
      const total = pages.reduce((s, p) => s + (p.items?.length || 0) + (p.strokeCount || 0), 0);
      await app.updateModelContext({
        content: [{ type: "text", text: md, _meta: { "com.google.antigravity/ui": { label: `iOS 标注 (${pages.length}页·${total}处)` } } }, ...links],
      });
      showToast(`已将 ${pages.length} 个页面的标注附着到输入框上下文`);
    } else {
      await app.sendMessage({ role: "user", content: [{ type: "text", text: md + "\n> 请结合以上各页的高清标注与涂鸦截图，定位并修复这些 UI 问题。" }] });
      state.archivedPages = [];
      state.annotations = [];
      state.strokes = [];
      state.annotateMode = false;
      state.paused = false;
      callTool("app_sync_annotations", { udid: state.pinnedUdid || undefined, annotations: [] }).catch(() => {});
      showToast(`已将 ${pages.length} 个页面的标注发送至对话`);
      updateSlots();
    }
  } catch (err) {
    showToast(`提交失败: ${err?.message || err}`);
  }
}

async function saveCurrentToReviewList() {
  if (!state.annotations.length && !state.strokes.length) return;
  try {
    const res = await callTool("app_review_manage", {
      action: "add",
      imageDataUrl: renderAnnotatedDataUrl(canvasEl, state.annotations, state.strokes),
      thumbDataUrl: renderAnnotatedThumbnailDataUrl(canvasEl, state.annotations, state.strokes),
      items: state.annotations,
      strokeCount: state.strokes.length,
      deviceName: state.streamMeta.deviceName || "iOS Simulator",
      deviceUDID: state.pinnedUdid || state.streamMeta.deviceUDID || "",
      appearance: state.appearance,
    });
    if (res?.structuredContent?.reviews) state.reviews = res.structuredContent.reviews;
    state.annotations = [];
    state.strokes = [];
    state.paused = false;
    state.annotateMode = false;
    callTool("app_sync_annotations", { udid: state.pinnedUdid || undefined, annotations: [] }).catch(() => {});
    showToast("已加入持久化评审清单");
    updateSlots();
  } catch (err) {
    showToast(`保存评审单失败: ${err?.message || err}`);
  }
}

async function sendOpenReviewsToAI(asContext) {
  const openList = state.reviews.filter((r) => r.status !== "resolved");
  if (!openList.length) return;
  const lines = [`### iOS Simulator 跨页面 UI 评审清单（共 ${openList.length} 页待修复）`, ""];
  const links = [];
  openList.forEach((rev, i) => {
    lines.push(`#### 页面 ${i + 1}：${rev.title}（${rev.deviceName} · ${rev.appearance}）`);
    if (rev.deviceUDID) lines.push(`- 目标模拟器 UDID：\`${rev.deviceUDID}\`（多开并行时请在工具中传此 \`udid\`）`);
    if (rev.imagePath) lines.push(`- 标注截图：\`${rev.imagePath}\``);
    if (rev.strokeCount) lines.push(`- 含 ${rev.strokeCount} 处手绘/箭头涂鸦指引`);
    for (const it of rev.items || []) lines.push(`  - **${it.tag ? `[${it.tag}] ` : ""}#${it.index}**：${it.comment}`);
    lines.push("");
    if (rev.imageUri && links.length < 6) links.push({ type: "resource_link", uri: rev.imageUri, name: `评审截图：${rev.title}`, mimeType: "image/png" });
  });
  const md = lines.join("\n");
  if (asContext) {
    await app.updateModelContext({ content: [{ type: "text", text: md, _meta: { "com.google.antigravity/ui": { label: `UI 评审清单 (${openList.length}页)` } } }, ...links] });
    showToast(`已将 ${openList.length} 页待修复项附着到上下文`);
  } else {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: md + "\n> 请结合以上各页标注截图，一次性定位并修复这些 UI 问题。" }] });
    state.reviewsPopoverOpen = false;
    showToast(`已将 ${openList.length} 页待修复项发给 AI`);
    updateSlots();
  }
}

function renderAgentAction(action) {
  if (!screenWrapEl) return;
  let banner = screenWrapEl.querySelector(".ai-action-banner");
  if (!banner) {
    banner = document.createElement("div");
    banner.className = "ai-action-banner";
    screenWrapEl.appendChild(banner);
  }
  banner.textContent = `AI · ${action.label || action.type}`;
  banner.style.display = "block";
  clearTimeout(aiBannerTimer);
  aiBannerTimer = setTimeout(() => { banner.style.display = "none"; }, 1400);

  if (action.type === "tap" && typeof action.x === "number") {
    const ring = document.createElement("div");
    ring.className = "ai-tap-ring";
    ring.style.left = `${(action.x * 100).toFixed(2)}%`;
    ring.style.top = `${(action.y * 100).toFixed(2)}%`;
    screenWrapEl.appendChild(ring);
    requestAnimationFrame(() => ring.classList.add("fade"));
    setTimeout(() => ring.remove(), 460);
  } else if (action.type === "swipe" && typeof action.x1 === "number") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "ai-swipe-svg");
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.setAttribute("preserveAspectRatio", "none");
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", String(action.x1 * 100));
    line.setAttribute("y1", String(action.y1 * 100));
    line.setAttribute("x2", String(action.x2 * 100));
    line.setAttribute("y2", String(action.y2 * 100));
    line.setAttribute("stroke", "#38bdf8");
    line.setAttribute("stroke-width", "1.4");
    line.setAttribute("stroke-linecap", "round");
    svg.appendChild(line);
    screenWrapEl.appendChild(svg);
    setTimeout(() => (svg.style.opacity = "0"), 220);
    setTimeout(() => svg.remove(), 680);
  }
}

// ============================================================================
// 零闪烁持久舞台挂载（只执行一次）+ 局部插槽增量更新
// ============================================================================

function mountPersistentShell() {
  const root = document.getElementById("root");
  root.innerHTML = `
    <div class="app-shell">
      <div id="slot-topbar"></div>
      <div id="slot-subbar"></div>
      <div id="slot-popovers"></div>
      <div id="sim-stage" class="stage">
        <div id="sim-empty-state" class="empty-state hidden"></div>
        <div id="sim-device-frame" class="device-frame hidden">
          <div id="sim-screen-wrap" class="screen-wrap" tabindex="0">
            <canvas id="sim-canvas" class="screen-canvas" width="390" height="844"></canvas>
            <svg id="sim-ink-svg" class="ink-svg" viewBox="0 0 100 100" preserveAspectRatio="none"></svg>
            <div id="sim-ann-layer" class="annotation-layer"></div>
            <div id="sim-hover-box" class="inspect-hover-box"><div id="sim-hover-tag" class="inspect-hover-tag"></div></div>
            <button id="sim-paused-pill" class="screen-paused-pill hidden" title="点击恢复实时画面流">⏸ 画面已冻结 · 点击恢复</button>
            <div id="sim-loading-overlay" class="screen-loading-overlay hidden"></div>
          </div>
        </div>
        <div id="slot-ann-popover"></div>
      </div>
      <div id="slot-trays"></div>
      <div id="slot-toolbox"></div>
      <div id="slot-bottombar"></div>
      <div id="slot-preview"></div>
    </div>
  `;

  stageEl = document.getElementById("sim-stage");
  canvasEl = document.getElementById("sim-canvas");
  canvasCtx = canvasEl.getContext("2d");
  screenWrapEl = document.getElementById("sim-screen-wrap");
  loadingOverlayEl = document.getElementById("sim-loading-overlay");
  pausedPillEl = document.getElementById("sim-paused-pill");

  pausedPillEl.onclick = (e) => {
    e.stopPropagation();
    state.paused = false;
    showToast("已恢复实时画面流");
    updateSlots();
  };

  // 用 ResizeObserver 自动跟随面板拉伸/抽屉开合调整画布尺寸
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => fitCanvasToStage()).observe(stageEl);
  }
  window.addEventListener("resize", () => fitCanvasToStage());

  bindPersistentCanvasEvents();
}

function updateTopbarTelemetry() {
  const dot = document.getElementById("sim-status-dot");
  const tel = document.getElementById("sim-telemetry");
  if (dot) {
    dot.className = "status-dot " + (state.streamMeta.status === "streaming" ? "live" : state.streamMeta.status === "error" ? "err" : "warn");
  }
  if (tel) {
    const m = state.streamMeta;
    const dim = m.pointWidth && m.pointHeight ? `${m.pointWidth}×${m.pointHeight}` : "--";
    tel.textContent = `${dim} · ${state.paused ? "暂停" : `${m.fps || 0} fps`} · ${state.wsConnected ? "WS" : "RPC"}`;
  }
}

function updateSlots() {
  const booted = state.devices.filter((d) => d.state === "Booted");
  const shutdown = state.devices.filter((d) => d.state !== "Booted");
  const activeUDID = state.pinnedUdid || state.streamMeta.deviceUDID || (booted[0]?.udid ?? "");
  const isStreaming = state.streamMeta.status === "streaming";
  const hasBooted = booted.length > 0 || isStreaming;
  const isSlimActive = Boolean(state.slimInfo?.isSlim);

  // 记录当前处于焦点的输入框（防止后台状态刷新冲掉用户正在输入的文本与光标）
  const activeEl = document.activeElement;
  const activeId = activeEl?.id || "";
  const selStart = typeof activeEl?.selectionStart === "number" ? activeEl.selectionStart : null;
  const selEnd = typeof activeEl?.selectionEnd === "number" ? activeEl.selectionEnd : null;

  // 1. 顶栏
  const totalAnn =
    state.annotations.length +
    state.strokes.length +
    state.archivedPages.reduce((s, p) => s + (p.items?.length || 0) + (p.strokeCount || 0), 0);
  const openReviews = state.reviews.filter((r) => r.status !== "resolved").length;
  const deviceOpts = [
    ...(booted.length
      ? [`<optgroup label="运行中 (${booted.length})">`, ...booted.map((d) => `<option value="${d.udid}" ${d.udid === activeUDID ? "selected" : ""}>● ${escapeHtml(d.name)} (${escapeHtml(d.osVersion)})</option>`), `</optgroup>`]
      : []),
    ...(shutdown.length
      ? [`<optgroup label="点击启动">`, ...shutdown.slice(0, 18).map((d) => `<option value="boot:${d.udid}">○ ${escapeHtml(d.name)} (${escapeHtml(d.osVersion)})</option>`), `</optgroup>`]
      : []),
  ].join("");

  document.getElementById("slot-topbar").innerHTML = `
    <div class="topbar">
      <div class="topbar-left">
        <span id="sim-status-dot" class="status-dot ${isStreaming ? "live" : "warn"}"></span>
        <select id="sim-device-select" class="device-select" title="切换或启动 iOS 模拟器">${deviceOpts || `<option value="">未检测到模拟器</option>`}</select>
        <button id="btn-booted-manager" class="booted-badge ${booted.length > 1 ? "multi" : ""}" title="${isSlimActive ? "当前设备已开启极速瘦身 · " : ""}查看/瘦身/管理运行中的模拟器">${isSlimActive ? "⚡ " : ""}运行中 ${booted.length}</button>
        <button id="btn-refresh-sim" class="icon-btn ${state.refreshing ? "spinning" : ""}" title="刷新画面连接（假死时自动重连恢复）">${ICONS.refresh}</button>
        <span id="sim-telemetry" class="telemetry-pill">${state.streamMeta.pointWidth ? `${state.streamMeta.pointWidth}×${state.streamMeta.pointHeight}` : "--"} · ${state.paused ? "暂停" : `${state.streamMeta.fps || 0} fps`} · ${state.wsConnected ? "WS" : "RPC"}</span>
      </div>
      <div class="topbar-right">
        <button id="btn-inspect" class="icon-btn ${state.inspectMode ? "active" : ""}" title="元素审查：悬停吸附高亮 UI 控件，单击直接标注 (Esc 退出)">${ICONS.inspect}<span class="btn-label">审查</span></button>
        <button id="btn-record" class="icon-btn ${state.rec.mode === "recording" ? "recording" : state.rec.mode !== "idle" ? "active" : ""}" title="框选录屏生成 AI 时序分镜">${ICONS.record(state.rec.mode === "recording")}<span id="btn-rec-label" class="${state.rec.mode === "recording" ? "" : "btn-label"}">${state.rec.mode === "recording" ? formatRecTime(state.rec.elapsedSec) : "录屏"}</span></button>
        <button id="btn-annotate" class="icon-btn ${state.annotateMode ? "active" : ""}" title="标注与涂鸦（操作切页 V / 框选 R / 画笔 D / 箭头 A）">${ICONS.annotate}<span class="btn-label">标注</span>${totalAnn ? `<span class="badge-count">${totalAnn}</span>` : ""}</button>
        <button id="btn-reviews" class="icon-btn ${state.reviewsPopoverOpen ? "active" : ""}" title="跨页面持久化 UI 评审清单">${ICONS.list}<span class="btn-label">清单</span>${openReviews ? `<span class="badge-count">${openReviews}</span>` : ""}</button>
        <span class="topbar-divider"></span>
        <button id="btn-appearance" class="icon-btn" title="切换 iOS 系统深浅色外观">${state.appearance === "dark" ? ICONS.sun : ICONS.moon}</button>
        <button id="btn-screenshot" class="icon-btn" title="截取高清原图并附着到输入框">${ICONS.camera}</button>
        <button id="btn-toolbox" class="icon-btn ${state.toolboxOpen ? "active" : ""}" title="开发者工具箱（Deep Link / 文本输入 / 定位 / 画质）">${ICONS.sliders}</button>
      </div>
    </div>
  `;

  // 2. 绘图副工具条
  const activeCol = SEMANTIC_COLORS[state.activeColorIdx] || SEMANTIC_COLORS[0];
  document.getElementById("slot-subbar").innerHTML = state.annotateMode
    ? `<div class="draw-toolbar">
        <div style="display:flex;align-items:center;gap:4px;">
          <button class="pill-btn ${state.drawTool === "interact" ? "active" : ""}" data-draw-tool="interact" title="快捷键 V：归档当页标注并自由点击/滚轮切页">操作页面 (V)</button>
          <button class="pill-btn ${state.drawTool === "box" ? "active" : ""}" data-draw-tool="box" title="快捷键 R：拖拽或单击框选问题区域">框选 (R)</button>
          <button class="pill-btn ${state.drawTool === "pen" ? "active" : ""}" data-draw-tool="pen" title="快捷键 D：自由手绘圈出细节">画笔 (D)</button>
          <button class="pill-btn ${state.drawTool === "arrow" ? "active" : ""}" data-draw-tool="arrow" title="快捷键 A：拖拽绘制指向箭头">箭头 (A)</button>
        </div>
        <div class="color-swatches">
          ${SEMANTIC_COLORS.map((c, idx) => `<button class="color-dot ${idx === state.activeColorIdx ? "active" : ""}" data-color-idx="${idx}" style="background:${c.color}" title="数字键 ${c.key}：${c.tag}">${c.key}</button>`).join("")}
          <span style="font-size:10.5px;color:${activeCol.color};font-weight:600;margin-left:2px;">${activeCol.tag}</span>
        </div>
        <button id="btn-ink-undo" class="icon-btn" style="height:24px;font-size:11px;" title="快捷键 Cmd+Z" ${state.strokes.length ? "" : "disabled"}>撤销</button>
      </div>`
    : "";

  // 3. 舞台显隐与叠加层更新（绝不销毁 #sim-canvas！）
  const emptyEl = document.getElementById("sim-empty-state");
  const frameEl = document.getElementById("sim-device-frame");
  const pre = state.preflight;
  if (pre?.hints?.length && state.devices.length === 0) {
    emptyEl.className = "empty-state";
    frameEl.className = "device-frame hidden";
    emptyEl.innerHTML = `<div class="empty-title">需要完成本机 Xcode 环境配置</div><div class="hint-list">${pre.hints.map((h) => `<div>• ${escapeHtml(h)}</div>`).join("")}</div><button id="btn-retry-preflight" class="icon-btn primary">重新检测</button>`;
  } else if (!hasBooted && !state.busyLabel) {
    emptyEl.className = "empty-state";
    frameEl.className = "device-frame hidden";
    emptyEl.innerHTML = `${ICONS.phoneEmpty}<div class="empty-title">当前没有运行中的 iOS 模拟器</div><div class="empty-desc">无需打开原生 Simulator.app，点击下方按钮即可无头极速启动并在此面板镜像操控（支持鼠标滚轮与 Cmd+V 直接粘贴）。</div><button id="btn-quick-boot" class="icon-btn primary" style="height:31px;padding:0 14px;">一键启动首选 iPhone</button>`;
  } else {
    emptyEl.className = "empty-state hidden";
    frameEl.className = "device-frame";
    const isDrawing = (state.annotateMode && state.drawTool !== "interact") || state.inspectMode || state.rec.mode === "selecting";
    canvasEl.className = `screen-canvas ${isDrawing ? "annotating" : ""}`;
    document.getElementById("sim-ink-svg").innerHTML = renderInkSvgMarkup(state.strokes);
    const boxEditable = state.annotateMode && state.drawTool !== "interact";
    const annHtml = state.annotations
      .map((a) => {
        const isEditing = state.pendingAnn?.editingId === a.id;
        return `<div class="ann-box ${boxEditable ? "editable" : ""} ${isEditing ? "active-edit" : ""}" data-edit-ann="${a.id}" style="left:${(a.x * 100).toFixed(2)}%;top:${(a.y * 100).toFixed(2)}%;width:${Math.max(2, a.w * 100).toFixed(2)}%;height:${Math.max(2, a.h * 100).toFixed(2)}%;border-color:${a.color};background:${a.color}22;" title="点击修改标注 #${a.index}：${escapeHtml(a.comment)}"><div class="ann-pin" data-edit-ann="${a.id}" style="background:${a.color}">${a.index}</div></div>`;
      })
      .join("");
    const recHtml = state.rec.region && state.rec.mode !== "idle"
      ? `<div class="rec-region-box ${state.rec.mode === "recording" ? "recording" : ""}" style="left:${(state.rec.region.x * 100).toFixed(2)}%;top:${(state.rec.region.y * 100).toFixed(2)}%;width:${(state.rec.region.w * 100).toFixed(2)}%;height:${(state.rec.region.h * 100).toFixed(2)}%;"><div id="rec-timer-label" class="rec-badge"><span class="rec-dot"></span><span>${state.rec.mode === "recording" ? `REC ${formatRecTime(state.rec.elapsedSec)}` : state.rec.mode === "done" ? "录屏完成" : "已选录屏区域"}</span></div></div>`
      : "";
    const inspectAllHtml = state.inspectMode && state.inspectShowAll
      ? state.uiElements
          .map((el) => `<div class="inspect-all-box" style="left:${(el.boxX * 100).toFixed(2)}%;top:${(el.boxY * 100).toFixed(2)}%;width:${(el.boxW * 100).toFixed(2)}%;height:${(el.boxH * 100).toFixed(2)}%;"></div>`)
          .join("")
      : "";
    document.getElementById("sim-ann-layer").innerHTML = inspectAllHtml + annHtml + recHtml;
    if (!state.inspectMode) document.getElementById("sim-hover-box").style.display = "none";
    syncScreenOverlays();
  }

  // 4. 智能避让锚定的标注评论输入浮窗（支持新建与二次编辑）
  if (state.pendingAnn) {
    const p = state.pendingAnn;
    const popStyle = computeAnnPopoverStyle(p);
    const colorDots = SEMANTIC_COLORS.map(
      (c) => `<button class="color-dot ${c.color === p.color ? "active" : ""}" data-pending-color="${c.color}" data-pending-tag="${c.tag}" style="background:${c.color};width:15px;height:15px;font-size:8.5px;" title="${c.tag}">${c.key}</button>`
    ).join("");
    document.getElementById("slot-ann-popover").innerHTML = `<div class="ann-popover" style="${popStyle}">
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--text-secondary);">
        <strong style="color:${p.color}">${p.editingId ? "编辑" : "标注"} #${p.index}${p.tag ? ` · ${p.tag}` : ""}</strong>
        <div style="display:inline-flex;gap:3px;align-items:center;">${colorDots}</div>
      </div>
      <textarea id="ann-comment-input" class="ann-textarea" placeholder="描述这里的 UI 问题或修改建议（回车确认，Esc 取消）...">${escapeHtml(p.comment || "")}</textarea>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
        <div>${p.editingId ? `<button id="ann-delete-current" class="danger-btn">删除</button>` : `<span style="font-size:10px;color:var(--text-tertiary);">Enter 确认</span>`}</div>
        <div style="display:flex;gap:6px;"><button id="ann-cancel" class="icon-btn">取消</button><button id="ann-confirm" class="icon-btn primary">${p.editingId ? "保存修改" : "添加标注"}</button></div>
      </div>
    </div>`;
  } else {
    document.getElementById("slot-ann-popover").innerHTML = "";
  }

  // 5. 顶栏浮层（设备管理 / 评审清单）
  let popHtml = "";
  if (state.devicesPopoverOpen) {
    const slim = state.slimInfo;
    const isSlim = Boolean(slim?.isSlim);
    const procText = slim?.stats?.ok ? `${slim.stats.processCount} 进程 · ${(slim.stats.memoryMB / 1024).toFixed(1)} GB` : "";
    const keepOptions = [
      { id: "store", label: "推送/内购" },
      { id: "photos", label: "相册" },
      { id: "web", label: "通用链接" },
      { id: "icloud", label: "iCloud" },
      { id: "health", label: "健康" },
    ];
    popHtml += `<div class="popover-card left">
      <div class="popover-head"><strong>已开启 ${booted.length} 台模拟器（多窗口独立隔离）</strong><div style="display:flex;gap:5px;">${booted.length > 1 ? `<button id="btn-shutdown-others" class="danger-btn" title="自动保护其他项目窗口正在投屏的设备">关闭闲置</button>` : ""}<button id="btn-close-devices-pop" class="icon-btn" style="height:22px;min-width:22px;">×</button></div></div>
      ${booted.length ? booted.map((d) => {
        const isCur = d.udid === activeUDID;
        const totalViews = state.viewerCounts[d.udid] ?? d.viewerCount ?? 0;
        const otherViews = Math.max(0, totalViews - (isCur && state.wsConnected ? 1 : 0));
        const projs = d.boundProjects?.length ? ` · 绑定: ${escapeHtml(d.boundProjects.join(","))}` : "";
        return `<div class="item-row"><div style="min-width:0;flex:1;"><div style="font-weight:500;display:flex;align-items:center;gap:5px;overflow:hidden;"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">● ${escapeHtml(d.name)}</span>${isCur ? '<span style="color:var(--success-text);font-size:10px;flex-shrink:0;">(当前窗口)</span>' : ""}${otherViews > 0 ? `<span class="review-tag in-use" title="另一项目窗口正在实时投屏此模拟器">另一窗口使用中</span>` : ""}</div><div style="font-size:10.5px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(d.osVersion)}${isCur && procText ? ` · ${procText}` : ""}${projs}</div></div><div style="display:flex;gap:4px;">${!isCur ? `<button class="pill-btn" data-dev-switch="${d.udid}">在此窗口打开</button>` : ""}<button class="pill-btn" data-dev-shutdown="${d.udid}">关闭</button><button class="danger-btn" data-dev-delete="${d.udid}">${state.confirmDeleteUdid === d.udid ? "确认?" : "删除"}</button></div></div>`;
      }).join("") : `<div style="color:var(--text-tertiary);font-size:11px;">当前无运行中的模拟器</div>`}
      <div class="review-card" style="gap:6px;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:11.5px;">➕ 新建项目专属模拟器</strong>
          <button id="btn-toggle-preslim" class="pill-btn ${state.newSimPreSlim ? "active" : ""}" style="height:20px;padding:0 6px;font-size:10px;" title="首次开机前预写入瘦身规则，开机即享 ~0.9GB 超低内存">⚡ 开机即瘦身</button>
        </div>
        <div style="display:flex;gap:5px;">
          <input id="input-new-sim-name" class="text-input" style="height:25px;font-size:11px;" value="${escapeHtml(state.newSimNameDraft)}" placeholder="如：iPhone · 第二个项目" />
          <button id="btn-create-sim" class="icon-btn primary" style="height:25px;padding:0 10px;" ${state.createBusy ? "disabled" : ""}>${state.createBusy ? "创建中..." : "新建并切换"}</button>
        </div>
      </div>
      <div class="review-card" style="gap:6px;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:11.5px;">⚡ 模拟器极速瘦身</strong>
          <span class="review-tag ${isSlim ? "resolved" : "open"}">${isSlim ? `已瘦身 (禁 ${slim.disabledCount} 项)` : "原厂模式"}</span>
        </div>
        <div style="font-size:10.5px;color:var(--text-secondary);">禁用 Siri/小组件/Spotlight/遥测等无关后台服务，内存直降约 78%（可随时一键还原）。</div>
        <div style="display:flex;gap:4px;flex-wrap:wrap;align-items:center;">
          <span style="font-size:10px;color:var(--text-tertiary);">保留：</span>
          ${keepOptions.map((o) => `<button class="pill-btn ${state.slimKeepCats.includes(o.id) ? "active" : ""}" style="height:21px;padding:0 6px;font-size:10px;" data-slim-keep="${o.id}">${o.label}</button>`).join("")}
        </div>
        <div style="display:flex;gap:6px;">
          <button id="btn-slim-on" class="icon-btn primary" style="flex:1;height:25px;" ${state.slimBusy || !booted.length ? "disabled" : ""}>${state.slimBusy ? "处理中..." : isSlim ? "重新应用瘦身" : "一键极速瘦身"}</button>
          ${isSlim ? `<button id="btn-slim-off" class="pill-btn" style="height:25px;" ${state.slimBusy ? "disabled" : ""}>恢复原厂</button>` : ""}
        </div>
      </div>
      <div style="display:flex;gap:6px;padding-top:4px;border-top:1px solid var(--border-secondary);"><button id="btn-soft-refresh" class="pill-btn" style="flex:1;">刷新画面流</button><button id="btn-hard-reboot" class="danger-btn" style="flex:1;">强制重启假死设备</button></div>
      ${shutdown.slice(0, 10).map((d) => `<div class="item-row" style="opacity:0.85;"><div style="min-width:0;flex:1;"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">○ ${escapeHtml(d.name)}</div><div style="font-size:10px;color:var(--text-tertiary);">${escapeHtml(d.osVersion)} · 已关机</div></div><div style="display:flex;gap:4px;"><button class="pill-btn" data-dev-boot="${d.udid}">启动</button><button class="danger-btn" data-dev-delete="${d.udid}">${state.confirmDeleteUdid === d.udid ? "确认?" : "删除"}</button></div></div>`).join("")}
    </div>`;
  }
  if (state.reviewsPopoverOpen) {
    popHtml += `<div class="popover-card right">
      <div class="popover-head"><strong>跨页面 UI 评审清单 (${openReviews} 待修)</strong><button id="btn-close-reviews-pop" class="icon-btn" style="height:22px;min-width:22px;">×</button></div>
      ${openReviews > 0 ? `<div style="display:flex;gap:6px;">${state.canUpdateContext ? `<button id="btn-rev-attach-open" class="pill-btn" style="flex:1;">附着待修复项</button>` : ""}${state.canMessage ? `<button id="btn-rev-send-open" class="icon-btn primary" style="flex:1;height:25px;">打包发给 AI (${openReviews})</button>` : ""}</div>` : ""}
      ${state.reviews.length ? state.reviews.map((r, idx) => {
        const res = r.status === "resolved";
        const sum = (r.items || []).map((it) => `#${it.index} ${it.comment}`).join("；") || `${r.strokeCount || 0} 处手绘指引`;
        const thumbHtml = r.thumbDataUrl
          ? `<img class="review-thumb" src="${r.thumbDataUrl}" data-rev-preview="${idx}" title="点击放大查看标注缩略图" alt="预览" />`
          : "";
        return `<div class="review-card ${res ? "resolved" : ""}"><div class="review-card-body">${thumbHtml}<div style="min-width:0;flex:1;display:flex;flex-direction:column;gap:4px;"><div style="display:flex;justify-content:space-between;gap:6px;"><strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.title)}</strong><span class="review-tag ${res ? "resolved" : "open"}">${res ? "已修复" : "待修复"}</span></div><div style="font-size:11px;color:var(--text-secondary);">${escapeHtml(sum)}</div><div style="display:flex;justify-content:space-between;align-items:center;"><span style="font-size:10px;color:var(--text-tertiary);">${escapeHtml(r.deviceName || "")}</span><div style="display:flex;gap:4px;"><button class="pill-btn" style="height:21px;font-size:10px;" data-rev-toggle="${r.id}">${res ? "重开" : "标为已修"}</button><button class="danger-btn" style="height:21px;font-size:10px;" data-rev-del="${r.id}">删除</button></div></div></div></div></div>`;
      }).join("") : `<div style="color:var(--text-tertiary);font-size:11px;padding:12px 0;text-align:center;">暂无评审记录</div>`}
      ${state.reviews.some((r) => r.status === "resolved") ? `<button id="btn-rev-clear-resolved" class="icon-btn" style="font-size:11px;align-self:flex-end;">清理已修复项</button>` : ""}
    </div>`;
  }
  document.getElementById("slot-popovers").innerHTML = popHtml;

  // 6. 托盘（审查条 / 录屏条 / 跨页标注汇总条）
  let trays = "";
  if (state.inspectMode) {
    trays += `<div class="tray-bar inspect"><span id="inspect-status-text" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${state.inspectLoading ? "正在扫描当前界面 UI 元素..." : `元素审查已开启（识别 ${state.uiElements.length} 个控件）· 悬停高亮，单击标注`}</span><div style="display:flex;gap:6px;"><button id="btn-inspect-all" class="pill-btn ${state.inspectShowAll ? "active" : ""}" ${state.inspectLoading ? "disabled" : ""}>全部轮廓</button><button id="btn-inspect-rescan" class="pill-btn" ${state.inspectLoading ? "disabled" : ""}>重新扫描</button><button id="btn-inspect-exit" class="icon-btn">退出</button></div></div>`;
  }
  if (state.rec.mode !== "idle") {
    const m = state.rec.mode;
    if (m === "selecting") trays += `<div class="tray-bar"><span style="color:var(--text-secondary);">拖拽框选要录制的区域</span><div style="display:flex;gap:6px;"><button id="btn-rec-full" class="pill-btn">全屏录制</button><button id="btn-rec-cancel" class="icon-btn">取消</button></div></div>`;
    else if (m === "ready") trays += `<div class="tray-bar"><span style="color:var(--text-secondary);">已框选区域，录制中可正常操作 App</span><div style="display:flex;gap:6px;"><button id="btn-rec-start" class="icon-btn primary">开始录制</button><button id="btn-rec-reselect" class="pill-btn">重选</button><button id="btn-rec-cancel" class="icon-btn">取消</button></div></div>`;
    else if (m === "recording") trays += `<div class="tray-bar"><span style="color:var(--danger-text);font-weight:600;">● 录制中（请直接操作模拟器复现问题）</span><div style="display:flex;gap:6px;"><button id="btn-rec-stop" class="danger-btn" style="height:26px;padding:0 12px;">停止录制</button><button id="btn-rec-cancel" class="icon-btn">放弃</button></div></div>`;
    else trays += `<div class="tray-bar"><input id="input-rec-note" class="text-input" value="${escapeHtml(state.rec.note)}" placeholder="补充说明想让 AI 分析的问题（可选）..." /><div style="display:flex;gap:6px;">${state.canUpdateContext ? `<button id="btn-rec-attach" class="icon-btn">附着给 AI</button>` : ""}${state.canMessage ? `<button id="btn-rec-send" class="icon-btn primary">发给 AI 分析</button>` : ""}<button id="btn-rec-reselect" class="pill-btn">重录</button><button id="btn-rec-cancel" class="icon-btn">关闭</button></div></div>`;
  }
  if (state.annotations.length || state.strokes.length || state.archivedPages.length) {
    const chips = [
      ...state.archivedPages.map((p) => `<div class="ann-chip clickable" data-preview-page="${p.pageIndex}" style="border-color:rgba(56,189,248,0.45)" title="点击预览第 ${p.pageIndex} 页标注截图"><span style="color:#0ea5e9;font-weight:700">第${p.pageIndex}页</span><span class="ann-chip-text">${(p.items || []).length}标${p.strokeCount ? `/${p.strokeCount}笔` : ""}</span><button class="ann-chip-del" data-del-page="${p.pageIndex}">×</button></div>`),
      ...(state.strokes.length ? [`<div class="ann-chip" style="border-color:var(--danger-border)"><span style="color:var(--danger-text);font-weight:700">涂鸦</span><span class="ann-chip-text">${state.strokes.length}笔</span></div>`] : []),
      ...state.annotations.map((a) => `<div class="ann-chip clickable" data-edit-ann="${a.id}" style="border-color:${a.color}66" title="点击编辑：${escapeHtml(a.comment)}"><span style="color:${a.color};font-weight:700">#${a.index}</span><span class="ann-chip-text">${escapeHtml(a.comment)}</span><button class="ann-chip-del" data-del-ann="${a.id}">×</button></div>`),
    ].join("");
    const canNext = state.annotateMode && state.drawTool !== "interact";
    trays += `<div class="tray-bar"><div class="ann-chips">${chips}</div><div style="display:flex;gap:5px;flex-shrink:0;">${canNext ? `<button id="btn-ann-next-page" class="pill-btn">切页继续标</button>` : ""}<button id="btn-ann-save-review" class="pill-btn">加入评审单</button>${state.canUpdateContext ? `<button id="btn-ann-attach" class="icon-btn">附着上下文</button>` : ""}${state.canMessage ? `<button id="btn-ann-send" class="icon-btn primary">发给 AI 修复</button>` : `<button id="btn-ann-copy" class="icon-btn primary">复制标注</button>`}<button id="btn-ann-clear" class="icon-btn">清空</button></div></div>`;
  }
  document.getElementById("slot-trays").innerHTML = trays;

  // 7. 开发者工具箱（悬浮卡片，不挤压舞台画面，记忆输入草稿并高亮当前激活的画质预设）
  document.getElementById("slot-toolbox").innerHTML = state.toolboxOpen
    ? `<div class="toolbox-drawer">
        <div class="popover-head"><strong>开发者工具箱</strong><button id="btn-close-toolbox" class="icon-btn" style="height:22px;min-width:22px;">×</button></div>
        <div class="toolbox-title">Deep Link / URL 跳转</div>
        <div class="toolbox-row"><input id="input-deeplink" class="text-input" value="${escapeHtml(state.deeplinkDraft)}" placeholder="输入 myapp://... 或 https://..." /><button id="btn-open-url" class="pill-btn">打开</button></div>
        <div class="toolbox-title"><span>文本输入 / 双向剪贴板</span><span style="font-size:10px;font-weight:400;color:var(--text-tertiary);">画面支持 Cmd+C / Cmd+V</span></div>
        <div class="toolbox-row"><input id="input-text" class="text-input" value="${escapeHtml(state.textDraft)}" placeholder="输入中英文文本并键入到模拟器..." /><button id="btn-type-text" class="pill-btn">键入</button><button id="btn-pbcopy" class="pill-btn" title="写入模拟器剪贴板">写入</button><button id="btn-pbpaste" class="pill-btn" title="读取模拟器剪贴板到 Mac">读出</button></div>
        <div class="toolbox-title">快捷设置与流画质</div>
        <div class="toolbox-row"><button id="btn-statusbar" class="pill-btn ${state.statusBarDemo ? "active" : ""}">9:41 完美状态栏</button><button class="pill-btn ${state.streamPreset === "smooth" ? "active" : ""}" data-stream-preset="smooth">流畅 30fps</button><button class="pill-btn ${state.streamPreset === "balanced" ? "active" : ""}" data-stream-preset="balanced">均衡 45fps</button><button class="pill-btn ${state.streamPreset === "hd" ? "active" : ""}" data-stream-preset="hd">超清 60fps</button></div>
        <div class="toolbox-title"><span>模拟 GPS 定位</span><button id="btn-clear-loc" class="icon-btn" style="height:20px;font-size:11px;">重置</button></div>
        <div class="toolbox-row">${LOCATION_PRESETS.map((p) => `<button class="pill-btn" data-loc="${p.lat},${p.lon}">${p.name}</button>`).join("")}</div>
        <div class="toolbox-title"><span>已安装第三方 App</span><button id="btn-refresh-apps" class="icon-btn" style="height:20px;font-size:11px;">刷新</button></div>
        <div>${state.apps.length ? state.apps.map((a) => `<div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0;gap:6px;"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(a.name)}</span><div style="display:flex;gap:4px;"><button class="pill-btn" data-app-launch="${escapeHtml(a.bundleId)}">启动</button><button class="pill-btn" data-app-kill="${escapeHtml(a.bundleId)}">终止</button></div></div>`).join("") : `<span style="color:var(--text-tertiary);font-size:11px;">点击刷新查看已安装第三方 App</span>`}</div>
      </div>`
    : "";

  // 8. 底部控制 Dock（含高频边缘返回与软键盘切换）
  document.getElementById("slot-bottombar").innerHTML = `
    <div class="bottombar">
      <button id="btn-nav-back" class="icon-btn" title="iOS 左边缘侧滑返回上一页">← 返回</button>
      <button class="icon-btn" data-hw="home" title="返回主屏幕 (Home)">${ICONS.home}<span>主屏</span></button>
      <button id="btn-toggle-kb" class="icon-btn" title="弹出或收起 iOS 虚拟软键盘 (Cmd+K)">键盘</button>
      <button class="icon-btn" data-hw="lock" title="锁定/唤醒屏幕">锁屏</button>
      <button class="icon-btn" data-hw="shake" title="触发设备摇一摇手势 (RN / Expo 调试菜单)">摇一摇</button>
      <button id="btn-pause" class="icon-btn ${state.paused ? "active" : ""}" title="暂停或恢复实时视频流">${state.paused ? "继续画面" : "冻结帧"}</button>
    </div>
  `;

  // 9. 标注图 / 评审图放大预览遮罩
  document.getElementById("slot-preview").innerHTML = state.previewImageUrl
    ? `<div id="sim-preview-backdrop" class="preview-backdrop">
        <div style="font-size:11.5px;color:#e2e8f0;font-weight:600;">${escapeHtml(state.previewTitle || "标注截图预览")} · 点击任意处或按 Esc 关闭</div>
        <img src="${state.previewImageUrl}" alt="预览大图" />
      </div>`
    : "";

  bindSlotEvents();

  // 无缝恢复原本聚焦输入框的焦点与选区，或自动聚焦新建/编辑的标注文本框
  if (state.pendingAnn && activeId !== "ann-comment-input") {
    setTimeout(() => {
      const inp = document.getElementById("ann-comment-input");
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    }, 15);
  } else if (activeId === "input-deeplink" || activeId === "input-text" || activeId === "input-rec-note" || activeId === "ann-comment-input" || activeId === "input-new-sim-name") {
    const restored = document.getElementById(activeId);
    if (restored) {
      restored.focus();
      if (selStart !== null && selEnd !== null) {
        try { restored.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
}

// ============================================================================
// 持久化画布交互绑定（只绑一次，绝不重复绑定）
// ============================================================================

function bindPersistentCanvasEvents() {
  let pointerDown = false;
  let lastPointerMoveTs = 0;
  let dragStart = null;
  let draftEl = null;
  let liveStrokeEl = null;
  let liveArrowHeadEl = null;

  // 微帧插值滚轮状态（兼顾触控板 120Hz 微步与物理鼠标单格刻度，带自然帧间隔与惯性）
  let wheelActive = false;
  let wheelCurX = 0.5;
  let wheelCurY = 0.5;
  let wheelTargetX = 0.5;
  let wheelTargetY = 0.5;
  let wheelSafeX = 0.5;
  let wheelSafeY = 0.5;
  let wheelRafId = 0;
  let wheelEndTimer = null;

  const getNormPt = (cx, cy) => {
    const r = canvasEl.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (cx - r.left) / r.width)), y: Math.min(1, Math.max(0, (cy - r.top) / r.height)) };
  };

  const hitTest = (pt) => {
    let best = null;
    let bestArea = Infinity;
    for (const el of state.uiElements) {
      if (pt.x >= el.boxX && pt.x <= el.boxX + el.boxW && pt.y >= el.boxY && pt.y <= el.boxY + el.boxH) {
        const area = el.boxW * el.boxH;
        if (area < bestArea) { bestArea = area; best = el; }
      }
    }
    return best;
  };

  const showHover = (el) => {
    state.hoveredElement = el;
    const box = document.getElementById("sim-hover-box");
    const tag = document.getElementById("sim-hover-tag");
    const st = document.getElementById("inspect-status-text");
    if (!box || !tag) return;
    if (!el) { box.style.display = "none"; return; }
    const wPt = Math.round(el.boxW * (state.streamMeta.pointWidth || 393));
    const hPt = Math.round(el.boxH * (state.streamMeta.pointHeight || 852));
    box.style.display = "block";
    box.style.left = `${(el.boxX * 100).toFixed(2)}%`;
    box.style.top = `${(el.boxY * 100).toFixed(2)}%`;
    box.style.width = `${(el.boxW * 100).toFixed(2)}%`;
    box.style.height = `${(el.boxH * 100).toFixed(2)}%`;
    // 边缘防裁切：顶部元素标签自动收入框内，靠右元素标签自动右对齐
    tag.className = `inspect-hover-tag${el.boxY < 0.055 ? " inside-top" : ""}${el.boxX > 0.52 ? " align-right" : ""}`;
    const lbl = `${el.role || "Element"} ${el.ref} · ${wPt}×${hPt}pt`;
    tag.textContent = lbl;
    if (st) st.textContent = `当前悬停：${lbl}`;
  };

  canvasEl.onpointerleave = () => { if (state.inspectMode) showHover(null); };

  canvasEl.onpointerdown = (e) => {
    if (e.button !== 0) return;
    screenWrapEl.focus();
    const pt = getNormPt(e.clientX, e.clientY);

    if (state.inspectMode) {
      const hit = hitTest(pt);
      if (hit) {
        const col = SEMANTIC_COLORS[state.activeColorIdx] || SEMANTIC_COLORS[0];
        state.pendingAnn = { id: `ann-${Date.now()}`, index: getNextAnnIndex(), x: hit.boxX, y: hit.boxY, w: hit.boxW, h: hit.boxH, color: col.color, tag: col.tag, comment: "" };
        updateSlots();
        return;
      }
    }

    const isDraw = state.annotateMode && state.drawTool !== "interact";
    if (isDraw && (state.drawTool === "pen" || state.drawTool === "arrow")) {
      const col = SEMANTIC_COLORS[state.activeColorIdx] || SEMANTIC_COLORS[0];
      const stroke = { id: `st-${Date.now()}`, type: state.drawTool, color: col.color, tag: col.tag, points: [pt] };
      state.strokes.push(stroke);
      dragStart = stroke;
      // 增量创建 SVG 节点，箭头工具同步实时渲染箭头头部
      const svg = document.getElementById("sim-ink-svg");
      if (stroke.type === "pen") {
        liveStrokeEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
        liveStrokeEl.setAttribute("fill", "none");
        liveStrokeEl.setAttribute("stroke", stroke.color);
        liveStrokeEl.setAttribute("stroke-width", "0.9");
        liveStrokeEl.setAttribute("stroke-linecap", "round");
        liveStrokeEl.setAttribute("stroke-linejoin", "round");
        liveArrowHeadEl = null;
        svg.appendChild(liveStrokeEl);
      } else {
        const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("stroke", stroke.color);
        line.setAttribute("stroke-width", "0.9");
        line.setAttribute("stroke-linecap", "round");
        const head = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
        head.setAttribute("fill", stroke.color);
        g.appendChild(line);
        g.appendChild(head);
        svg.appendChild(g);
        liveStrokeEl = line;
        liveArrowHeadEl = head;
      }
      canvasEl.setPointerCapture(e.pointerId);
      return;
    }

    if (isDraw || state.inspectMode || state.rec.mode === "selecting") {
      dragStart = pt;
      canvasEl.setPointerCapture(e.pointerId);
      draftEl = document.createElement("div");
      draftEl.className = state.rec.mode === "selecting" ? "rec-region-box" : "ann-draft-box";
      draftEl.style.left = `${pt.x * 100}%`;
      draftEl.style.top = `${pt.y * 100}%`;
      document.getElementById("sim-ann-layer").appendChild(draftEl);
      return;
    }

    pointerDown = true;
    canvasEl.setPointerCapture(e.pointerId);
    const r = screenWrapEl.getBoundingClientRect();
    const rip = document.createElement("div");
    rip.className = "touch-ripple";
    rip.style.left = `${e.clientX - r.left}px`;
    rip.style.top = `${e.clientY - r.top}px`;
    screenWrapEl.appendChild(rip);
    requestAnimationFrame(() => rip.classList.add("fade"));
    setTimeout(() => rip.remove(), 250);
    sendInput({ type: "touch", phase: "down", x: pt.x, y: pt.y });
  };

  canvasEl.onpointermove = (e) => {
    const pt = getNormPt(e.clientX, e.clientY);
    if (state.inspectMode && !dragStart) { showHover(hitTest(pt)); return; }
    if (dragStart?.points) {
      if (dragStart.type === "pen") {
        dragStart.points.push(pt);
        if (liveStrokeEl) {
          const d = dragStart.points.map((p, i) => `${i === 0 ? "M" : "L"}${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(" ");
          liveStrokeEl.setAttribute("d", d);
        }
      } else {
        const p1 = dragStart.points[0];
        dragStart.points = [p1, pt];
        if (liveStrokeEl) {
          const [x1, y1, x2, y2] = [p1.x * 100, p1.y * 100, pt.x * 100, pt.y * 100];
          liveStrokeEl.setAttribute("x1", x1.toFixed(2));
          liveStrokeEl.setAttribute("y1", y1.toFixed(2));
          liveStrokeEl.setAttribute("x2", x2.toFixed(2));
          liveStrokeEl.setAttribute("y2", y2.toFixed(2));
          if (liveArrowHeadEl) {
            const angle = Math.atan2(y2 - y1, x2 - x1);
            const hl = 3.2;
            const ax1 = x2 - hl * Math.cos(angle - Math.PI / 6);
            const ay1 = y2 - hl * Math.sin(angle - Math.PI / 6);
            const ax2 = x2 - hl * Math.cos(angle + Math.PI / 6);
            const ay2 = y2 - hl * Math.sin(angle + Math.PI / 6);
            liveArrowHeadEl.setAttribute("points", `${x2.toFixed(2)},${y2.toFixed(2)} ${ax1.toFixed(2)},${ay1.toFixed(2)} ${ax2.toFixed(2)},${ay2.toFixed(2)}`);
          }
        }
      }
      return;
    }
    if (dragStart && draftEl) {
      draftEl.style.left = `${Math.min(dragStart.x, pt.x) * 100}%`;
      draftEl.style.top = `${Math.min(dragStart.y, pt.y) * 100}%`;
      draftEl.style.width = `${Math.abs(pt.x - dragStart.x) * 100}%`;
      draftEl.style.height = `${Math.abs(pt.y - dragStart.y) * 100}%`;
      return;
    }
    if (pointerDown) {
      const now = performance.now();
      if (now - lastPointerMoveTs >= 10) {
        lastPointerMoveTs = now;
        sendInput({ type: "touch", phase: "move", x: pt.x, y: pt.y });
      }
    }
  };

  const finishPointer = (e) => {
    const pt = getNormPt(e.clientX, e.clientY);
    if (dragStart?.points) {
      if (dragStart.points.length < 2) state.strokes.pop();
      dragStart = null;
      liveStrokeEl = null;
      liveArrowHeadEl = null;
      updateSlots();
      return;
    }
    if (dragStart) {
      if (draftEl) draftEl.remove();
      draftEl = null;
      const x = Math.min(dragStart.x, pt.x);
      const y = Math.min(dragStart.y, pt.y);
      const w = Math.abs(pt.x - dragStart.x);
      const h = Math.abs(pt.y - dragStart.y);
      dragStart = null;
      if (state.rec.mode === "selecting") {
        if (w < 0.04 || h < 0.04) { showToast("选区太小，请拉大或点全屏录制"); return; }
        state.rec.region = { x, y, w, h };
        state.rec.mode = "ready";
      } else {
        const col = SEMANTIC_COLORS[state.activeColorIdx] || SEMANTIC_COLORS[0];
        state.pendingAnn = {
          id: `ann-${Date.now()}`,
          index: getNextAnnIndex(),
          x: w < 0.015 ? Math.max(0, pt.x - 0.03) : x,
          y: h < 0.015 ? Math.max(0, pt.y - 0.02) : y,
          w: w < 0.015 ? 0.06 : w,
          h: h < 0.015 ? 0.04 : h,
          color: col.color,
          tag: col.tag,
          comment: "",
        };
      }
      updateSlots();
      return;
    }
    if (!pointerDown) return;
    pointerDown = false;
    sendInput({ type: "touch", phase: "up", x: pt.x, y: pt.y });
  };

  canvasEl.onpointerup = finishPointer;
  canvasEl.onpointercancel = finishPointer;

  // 微帧插值推进器：保证 touch down 与 touch move 之间拥有真实的 16ms 物理帧间隔和速度向量
  const tickWheelMove = () => {
    wheelRafId = 0;
    if (!wheelActive) return;
    const remX = wheelTargetX - wheelCurX;
    const remY = wheelTargetY - wheelCurY;
    if (Math.hypot(remX, remY) < 0.0018) return;

    const alpha = 0.48;
    let nextX = wheelCurX + remX * alpha;
    let nextY = wheelCurY + remY * alpha;

    // 滑到屏幕边界时：仅当剩余待滑位移充足 (>=4%) 才重新落指续滑；否则直接优雅抬手交由 iOS 原生惯性滑行，杜绝在停手前原地落指误触点击
    if (nextY < 0.08 || nextY > 0.92 || nextX < 0.06 || nextX > 0.94) {
      const carryX = wheelTargetX - wheelCurX;
      const carryY = wheelTargetY - wheelCurY;
      sendInput({ type: "touch", phase: "up", x: wheelCurX, y: wheelCurY });
      if (Math.hypot(carryX, carryY) >= 0.04) {
        wheelCurX = wheelSafeX;
        wheelCurY = wheelSafeY;
        wheelTargetX = wheelCurX + carryX;
        wheelTargetY = wheelCurY + carryY;
        sendInput({ type: "touch", phase: "down", x: wheelCurX, y: wheelCurY });
        wheelRafId = requestAnimationFrame(tickWheelMove);
      } else {
        wheelActive = false;
        clearTimeout(wheelEndTimer);
      }
      return;
    }

    wheelCurX = nextX;
    wheelCurY = nextY;
    sendInput({ type: "touch", phase: "move", x: wheelCurX, y: wheelCurY });

    if (Math.hypot(wheelTargetX - wheelCurX, wheelTargetY - wheelCurY) >= 0.0018) {
      wheelRafId = requestAnimationFrame(tickWheelMove);
    }
  };

  canvasEl.addEventListener(
    "wheel",
    (e) => {
      if (state.annotateMode && state.drawTool !== "interact") return;
      e.preventDefault();

      // 统一标准化像素增量（过滤触控板手指轻搭 <1.2px 的微弱抖动，避免无意触发轻点）
      const unitScale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 260 : 1;
      const rawDx = (e.deltaX || 0) * unitScale;
      const rawDy = (e.deltaY || 0) * unitScale;
      if (Math.abs(rawDx) < 1.2 && Math.abs(rawDy) < 1.2) return;

      const rect = canvasEl.getBoundingClientRect();
      const dispW = Math.max(200, rect.width || 360);
      const dispH = Math.max(360, rect.height || 780);

      // 方向与 iOS 触摸一致：滚轮向下 (deltaY > 0) = 手指向上推内容 (y 减小)
      let stepX = -(rawDx / dispW) * 1.18;
      let stepY = -(rawDy / dispH) * 1.18;

      const pt = getNormPt(e.clientX, e.clientY);
      wheelSafeX = Math.min(0.84, Math.max(0.16, pt.x));
      wheelSafeY = Math.min(0.80, Math.max(0.20, pt.y));

      if (!wheelActive) {
        wheelActive = true;
        wheelCurX = wheelSafeX;
        wheelCurY = wheelSafeY;
        wheelTargetX = wheelCurX;
        wheelTargetY = wheelCurY;
        sendInput({ type: "touch", phase: "down", x: wheelCurX, y: wheelCurY });

        // 首次触发若位移较小（如外接物理鼠标单格刻度），补足最小启动位移跨越 iOS ScrollView 阈值
        if (Math.abs(stepY) >= Math.abs(stepX) && Math.abs(stepY) > 0 && Math.abs(stepY) < 0.058) {
          stepY = Math.sign(stepY) * 0.058;
        }
        if (Math.abs(stepX) > Math.abs(stepY) && Math.abs(stepX) > 0 && Math.abs(stepX) < 0.06) {
          stepX = Math.sign(stepX) * 0.06;
        }
      }

      wheelTargetX += stepX;
      wheelTargetY += stepY;

      if (!wheelRafId) {
        wheelRafId = requestAnimationFrame(tickWheelMove);
      }

      clearTimeout(wheelEndTimer);
      wheelEndTimer = setTimeout(() => {
        if (!wheelActive) return;
        if (wheelRafId) { cancelAnimationFrame(wheelRafId); wheelRafId = 0; }
        if (Math.hypot(wheelTargetX - wheelCurX, wheelTargetY - wheelCurY) >= 0.002) {
          wheelCurX = Math.min(0.94, Math.max(0.06, wheelTargetX));
          wheelCurY = Math.min(0.92, Math.max(0.08, wheelTargetY));
          sendInput({ type: "touch", phase: "move", x: wheelCurX, y: wheelCurY });
        }
        sendInput({ type: "touch", phase: "up", x: wheelCurX, y: wheelCurY });
        wheelActive = false;
      }, 115);
    },
    { passive: false }
  );

  screenWrapEl.onkeydown = (e) => {
    if (state.annotateMode && state.drawTool !== "interact") return;
    // Cmd+V / Ctrl+V 放行给原生 paste 事件统一先同步 Mac 剪贴板再触发粘贴
    if ((e.metaKey || e.ctrlKey) && e.code === "KeyV") return;
    const usage = KEY_CODE_TO_HID.get(e.code);
    if (!usage) return;
    e.preventDefault();
    const mods = [];
    if (e.shiftKey) mods.push(225);
    if (e.ctrlKey) mods.push(224);
    if (e.altKey) mods.push(226);
    if (e.metaKey) mods.push(227);
    sendInput({ type: "key-tap", usage, modifiers: mods });

    // Cmd+C / Ctrl+C：向模拟器发出复制指令后自动回读到 Mac 剪贴板，形成双向同步闭环
    if ((e.metaKey || e.ctrlKey) && e.code === "KeyC") {
      setTimeout(async () => {
        const res = await runDeviceAction("pbpaste");
        if (res?.ok && res.text) {
          state.textDraft = res.text;
          await navigator.clipboard?.writeText(res.text).catch(() => {});
          showToast("已将模拟器复制内容同步到 Mac 剪贴板");
        }
      }, 150);
    }
  };
}

// ============================================================================
// 局部插槽按钮事件绑定
// ============================================================================

function bindSlotEvents() {
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };

  const switchOrBootDevice = async (udid, boot) => {
    state.busyLabel = boot ? "正在启动 iOS 模拟器..." : "正在切换此窗口画面...";
    state.hasRenderedFrame = false;
    if (udid) {
      state.pinnedUdid = udid;
      subscribeWsDevice(udid);
    }
    updateSlots();
    try {
      const res = await callTool("app_select_device", { udid, boot });
      if (res?.structuredContent) {
        applySnapshot({ ...res.structuredContent, _forcePin: true });
      }
    } catch (e) {
      showToast(`切换设备失败: ${e?.message || e}`);
    } finally {
      state.busyLabel = "";
      updateSlots();
    }
  };

  const devSel = document.getElementById("sim-device-select");
  if (devSel) {
    devSel.onchange = () => {
      const v = devSel.value;
      if (!v) return;
      const boot = v.startsWith("boot:");
      switchOrBootDevice(boot ? v.slice(5) : v, boot);
    };
  }

  on("btn-quick-boot", () => switchOrBootDevice("", true));
  on("btn-retry-preflight", () => refreshState());

  const doRefresh = async (hardReboot) => {
    state.refreshing = true;
    if (hardReboot) {
      state.busyLabel = "正在强制重启假死模拟器...";
      state.hasRenderedFrame = false;
    }
    updateSlots();
    showToast(hardReboot ? "正在强制重启假死模拟器..." : "正在刷新画面连接...");
    wsRetryCount = 0;
    try {
      const res = await callTool("app_refresh", { hardReboot, udid: state.pinnedUdid || undefined });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
      connectWebSocket();
    } catch (e) {
      showToast(`刷新失败: ${e?.message || e}`);
    } finally {
      state.refreshing = false;
      state.busyLabel = "";
      updateSlots();
    }
  };
  on("btn-refresh-sim", () => doRefresh(false));
  on("btn-soft-refresh", () => { state.devicesPopoverOpen = false; doRefresh(false); });
  on("btn-hard-reboot", () => { state.devicesPopoverOpen = false; doRefresh(true); });

  on("btn-booted-manager", async () => {
    state.devicesPopoverOpen = !state.devicesPopoverOpen;
    state.reviewsPopoverOpen = false;
    state.toolboxOpen = false;
    state.confirmDeleteUdid = "";
    updateSlots();
    if (state.devicesPopoverOpen) await refreshState();
  });
  on("btn-close-devices-pop", () => { state.devicesPopoverOpen = false; updateSlots(); });
  on("btn-shutdown-others", async () => {
    const res = await callTool("app_shutdown_others", { keepUdid: state.pinnedUdid || undefined });
    if (res?.structuredContent) {
      applySnapshot(res.structuredContent);
      const closed = res.structuredContent.closedCount || 0;
      const prot = res.structuredContent.protectedCount || 0;
      showToast(prot > 0 ? `已关闭 ${closed} 台闲置设备（已保护 ${prot} 台其他窗口使用中的设备）` : `已关闭 ${closed} 台其他闲置模拟器`);
    }
  });

  // 一键新建开机即瘦身的项目专属模拟器
  const newSimInput = document.getElementById("input-new-sim-name");
  if (newSimInput) newSimInput.oninput = () => { state.newSimNameDraft = newSimInput.value; };
  on("btn-toggle-preslim", () => { state.newSimPreSlim = !state.newSimPreSlim; updateSlots(); });
  const doCreateSim = async () => {
    if (state.createBusy) return;
    const name = (newSimInput?.value || state.newSimNameDraft).trim();
    state.createBusy = true;
    state.busyLabel = "正在新建并启动项目专属模拟器...";
    state.hasRenderedFrame = false;
    updateSlots();
    showToast(state.newSimPreSlim ? "正在新建极速瘦身模拟器并启动..." : "正在新建模拟器并启动...");
    try {
      const res = await callTool("app_create_device", { name, preSlim: state.newSimPreSlim, boot: true });
      if (res?.structuredContent) {
        state.newSimNameDraft = "";
        state.devicesPopoverOpen = false;
        applySnapshot({ ...res.structuredContent, _forcePin: true });
        if (state.pinnedUdid) subscribeWsDevice(state.pinnedUdid);
        showToast(`已切换到新建模拟器：${res.structuredContent.createdDevice?.device?.name || "新设备"}`);
      }
    } catch (e) {
      showToast(`新建模拟器失败: ${e?.message || e}`);
    } finally {
      state.createBusy = false;
      state.busyLabel = "";
      updateSlots();
    }
  };
  on("btn-create-sim", doCreateSim);
  if (newSimInput) newSimInput.onkeydown = (e) => e.key === "Enter" && doCreateSim();

  // 一键极速瘦身 / 恢复原厂
  const runSlim = async (enable) => {
    state.slimBusy = true;
    state.busyLabel = enable ? "正在极速瘦身并重启模拟器..." : "正在恢复原厂服务并重启...";
    state.hasRenderedFrame = false;
    updateSlots();
    showToast(enable ? "正在瘦身并重启模拟器，请稍候..." : "正在恢复原厂后台服务并重启...");
    try {
      const res = await callTool("app_slim_device", {
        enable,
        exceptCategories: state.slimKeepCats,
        udid: state.pinnedUdid || undefined,
      });
      if (res?.structuredContent) {
        applySnapshot(res.structuredContent);
        const sr = res.structuredContent.slimResult;
        const b = sr?.beforeStats;
        const a = sr?.afterStats;
        if (b?.ok && a?.ok) {
          showToast(`${enable ? "瘦身完成" : "已恢复原厂"}：${b.processCount} → ${a.processCount} 进程`);
        } else {
          showToast(enable ? "极速瘦身已生效" : "已恢复原厂模式");
        }
      }
    } catch (e) {
      showToast(`操作失败: ${e?.message || e}`);
    } finally {
      state.slimBusy = false;
      state.busyLabel = "";
      updateSlots();
    }
  };
  on("btn-slim-on", () => runSlim(true));
  on("btn-slim-off", () => runSlim(false));
  document.querySelectorAll("[data-slim-keep]").forEach((b) => (b.onclick = () => {
    const id = b.dataset.slimKeep;
    state.slimKeepCats = state.slimKeepCats.includes(id)
      ? state.slimKeepCats.filter((x) => x !== id)
      : [...state.slimKeepCats, id];
    updateSlots();
  }));

  on("btn-reviews", async () => {
    state.reviewsPopoverOpen = !state.reviewsPopoverOpen;
    state.devicesPopoverOpen = false;
    state.toolboxOpen = false;
    updateSlots();
    if (state.reviewsPopoverOpen) {
      const res = await callTool("app_review_manage", { action: "list" }).catch(() => null);
      if (res?.structuredContent?.reviews) { state.reviews = res.structuredContent.reviews; updateSlots(); }
    }
  });
  on("btn-close-reviews-pop", () => { state.reviewsPopoverOpen = false; updateSlots(); });
  on("btn-rev-attach-open", () => sendOpenReviewsToAI(true));
  on("btn-rev-send-open", () => sendOpenReviewsToAI(false));
  on("btn-rev-clear-resolved", async () => {
    const res = await callTool("app_review_manage", { action: "clear_resolved" });
    if (res?.structuredContent?.reviews) state.reviews = res.structuredContent.reviews;
    updateSlots();
  });

  // 审查模式
  const scanElements = async () => {
    state.inspectLoading = true;
    updateSlots();
    try {
      const res = await callTool("app_inspect_elements", { udid: state.pinnedUdid || undefined });
      state.uiElements = res?.structuredContent?.elements || [];
      showToast(`已识别 ${state.uiElements.length} 个 UI 元素`);
    } catch (e) { showToast(`扫描失败: ${e.message}`); }
    state.inspectLoading = false;
    updateSlots();
  };
  on("btn-inspect", async () => {
    if (state.inspectMode) { state.inspectMode = false; state.paused = false; updateSlots(); return; }
    state.annotateMode = false;
    if (state.rec.mode !== "idle") recorder.cancel();
    state.inspectMode = true;
    state.paused = true;
    await scanElements();
  });
  on("btn-inspect-all", () => { state.inspectShowAll = !state.inspectShowAll; updateSlots(); });
  on("btn-inspect-rescan", async () => { state.paused = false; await new Promise((r) => setTimeout(r, 120)); state.paused = true; await scanElements(); });
  on("btn-inspect-exit", () => { state.inspectMode = false; state.paused = false; updateSlots(); });

  // 录屏模式
  on("btn-record", () => {
    if (state.rec.mode === "recording") { recorder.stop(); return; }
    if (state.rec.mode !== "idle") { recorder.cancel(); return; }
    state.annotateMode = false;
    state.inspectMode = false;
    state.paused = false;
    state.rec = { mode: "selecting", region: null, startTime: 0, elapsedSec: 0, frameCount: 0, note: "", saved: null };
    showToast("拖拽框选录制区域，或点全屏录制");
    updateSlots();
  });
  on("btn-rec-full", () => { state.rec.region = { x: 0, y: 0, w: 1, h: 1 }; recorder.start(); });
  on("btn-rec-start", () => recorder.start());
  on("btn-rec-stop", () => recorder.stop());
  on("btn-rec-reselect", () => { state.rec = { mode: "selecting", region: null, startTime: 0, elapsedSec: 0, frameCount: 0, note: "", saved: null }; updateSlots(); });
  on("btn-rec-cancel", () => recorder.cancel());
  const recNote = document.getElementById("input-rec-note");
  if (recNote) recNote.oninput = () => { state.rec.note = recNote.value; };
  on("btn-rec-attach", async () => {
    const s = state.rec.saved;
    if (!s) return;
    const content = [{ type: "text", text: recorder.buildMarkdown(), _meta: { "com.google.antigravity/ui": { label: `iOS 录屏 (${state.rec.elapsedSec.toFixed(1)}s)` } } }];
    if (s.storyboard?.uri) content.push({ type: "resource_link", uri: s.storyboard.uri, name: "iOS 录屏时序分镜", mimeType: "image/png" });
    await app.updateModelContext({ content });
    showToast("录屏分镜已附着到上下文");
  });
  on("btn-rec-send", async () => {
    if (!state.rec.saved) return;
    await app.sendMessage({ role: "user", content: [{ type: "text", text: recorder.buildMarkdown() + "\n\n> 请阅读时序分镜大图分析动效或渲染问题并给出修复方案。" }] });
    showToast("已发送给 AI 分析");
    recorder.cancel();
  });

  // 标注模式
  on("btn-annotate", () => {
    state.annotateMode = !state.annotateMode;
    state.inspectMode = false;
    state.paused = state.annotateMode && state.drawTool !== "interact";
    state.pendingAnn = null;
    updateSlots();
  });
  on("btn-ink-undo", () => { if (state.strokes.length) { state.strokes.pop(); updateSlots(); } });
  on("btn-ann-next-page", () => switchAnnotateTool("interact"));
  on("btn-ann-save-review", () => saveCurrentToReviewList());
  on("btn-ann-attach", () => sendOrAttachAnnotations(true));
  on("btn-ann-send", () => sendOrAttachAnnotations(false));
  on("btn-ann-copy", async () => {
    const md = buildPagesMarkdown(buildAllPagesBundle());
    await navigator.clipboard?.writeText(md).catch(() => {});
    showToast("标注 Markdown 已复制到剪贴板");
  });
  on("btn-ann-clear", () => { state.archivedPages = []; state.annotations = []; state.strokes = []; state.pendingAnn = null; callTool("app_sync_annotations", { udid: state.pinnedUdid || undefined, annotations: [] }).catch(() => {}); updateSlots(); });

  // 评论确认/二次编辑浮窗
  const annInput = document.getElementById("ann-comment-input");
  if (annInput) {
    annInput.oninput = () => { if (state.pendingAnn) state.pendingAnn.comment = annInput.value; };
  }
  document.querySelectorAll("[data-pending-color]").forEach((b) => (b.onclick = () => {
    if (!state.pendingAnn) return;
    if (annInput) state.pendingAnn.comment = annInput.value;
    state.pendingAnn.color = b.dataset.pendingColor;
    state.pendingAnn.tag = b.dataset.pendingTag;
    const idx = SEMANTIC_COLORS.findIndex((c) => c.color === b.dataset.pendingColor);
    if (idx >= 0) state.activeColorIdx = idx;
    updateSlots();
  }));
  const deleteAnnById = (targetId) => {
    const baseIdx = state.archivedPages.reduce((s, p) => s + (p.items?.length || 0), 0);
    state.annotations = state.annotations.filter((a) => a.id !== targetId).map((a, i) => ({ ...a, index: baseIdx + i + 1 }));
    if (state.pendingAnn?.editingId === targetId) state.pendingAnn = null;
    callTool("app_sync_annotations", { udid: state.pinnedUdid || undefined, annotations: state.annotations }).catch(() => {});
    updateSlots();
  };
  const commitAnn = () => {
    if (!state.pendingAnn) return;
    const finalComment = (annInput?.value || state.pendingAnn.comment || "").trim() || "请检查此处的 UI 布局或样式";
    if (state.pendingAnn.editingId) {
      state.annotations = state.annotations.map((a) =>
        a.id === state.pendingAnn.editingId
          ? { ...a, comment: finalComment, color: state.pendingAnn.color, tag: state.pendingAnn.tag }
          : a
      );
    } else {
      const { editingId: _unused, ...clean } = state.pendingAnn;
      state.annotations.push({ ...clean, comment: finalComment });
    }
    state.pendingAnn = null;
    callTool("app_sync_annotations", { udid: state.pinnedUdid || undefined, annotations: state.annotations }).catch(() => {});
    updateSlots();
  };
  on("ann-confirm", commitAnn);
  on("ann-cancel", () => { state.pendingAnn = null; updateSlots(); });
  on("ann-delete-current", () => { if (state.pendingAnn?.editingId) deleteAnnById(state.pendingAnn.editingId); });
  if (annInput) {
    annInput.onkeydown = (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commitAnn(); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); state.pendingAnn = null; updateSlots(); }
    };
  }

  // 点击已有标注框 / 编号气泡 / 底部标注胶囊进行二次编辑
  document.querySelectorAll("[data-edit-ann]").forEach((el) => (el.onclick = (e) => {
    if (e.target?.closest?.("[data-del-ann]")) return;
    e.stopPropagation();
    openEditAnnotation(el.dataset.editAnn);
  }));

  // 外观 / 截图 / 工具箱 / 暂停
  on("btn-appearance", async () => {
    const next = state.appearance === "dark" ? "light" : "dark";
    if ((await runDeviceAction("appearance", { mode: next }))?.ok) { state.appearance = next; showToast(`已切换为${next === "dark" ? "深色" : "浅色"}外观`); updateSlots(); }
  });
  on("btn-screenshot", async () => {
    const res = await runDeviceAction("screenshot");
    if (res?.ok && state.canUpdateContext && res.uri) {
      const shotText = `iOS 模拟器高清截图（设备: ${res.deviceName} · UDID: \`${res.udid || state.pinnedUdid}\`）`;
      await app.updateModelContext({
        content: [
          { type: "text", text: shotText, _meta: { "com.google.antigravity/ui": { label: `iOS 截图 (${res.deviceName})` } } },
          { type: "resource_link", uri: res.uri, name: `iOS 截图 (${res.deviceName})`, mimeType: "image/png" },
        ],
      }).catch(() => {});
      showToast("高清截图与设备 UDID 已附着到输入框上下文");
    } else if (res?.ok) showToast(`截图已保存: ${res.path}`);
  });
  on("btn-toolbox", async () => {
    state.toolboxOpen = !state.toolboxOpen;
    state.devicesPopoverOpen = false;
    state.reviewsPopoverOpen = false;
    updateSlots();
    if (state.toolboxOpen && !state.apps.length) {
      const res = await runDeviceAction("list_apps");
      if (res?.apps) { state.apps = res.apps; updateSlots(); }
    }
  });
  on("btn-close-toolbox", () => { state.toolboxOpen = false; updateSlots(); });
  on("btn-pause", () => { state.paused = !state.paused; updateSlots(); });

  // 工具箱内部按钮（实时记忆输入草稿）
  const dlInput = document.getElementById("input-deeplink");
  if (dlInput) dlInput.oninput = () => { state.deeplinkDraft = dlInput.value; };
  const goUrl = async () => {
    const url = (dlInput?.value || state.deeplinkDraft).trim();
    if (url && (await runDeviceAction("open_url", { url }))?.ok) showToast(`已打开: ${url}`);
  };
  on("btn-open-url", goUrl);
  if (dlInput) dlInput.onkeydown = (e) => e.key === "Enter" && goUrl();

  const txtInput = document.getElementById("input-text");
  if (txtInput) txtInput.oninput = () => { state.textDraft = txtInput.value; };
  on("btn-type-text", async () => {
    const val = txtInput?.value || state.textDraft;
    if (val) {
      await runDeviceAction("type_text", { text: val });
      state.textDraft = "";
      if (txtInput) txtInput.value = "";
      showToast("已键入到模拟器");
    }
  });
  on("btn-pbcopy", async () => {
    const val = txtInput?.value || state.textDraft;
    if (val) { await runDeviceAction("pbcopy", { text: val }); showToast("已写入设备剪贴板"); }
  });
  on("btn-pbpaste", async () => {
    const res = await runDeviceAction("pbpaste");
    if (res?.ok && res.text) {
      state.textDraft = res.text;
      if (txtInput) txtInput.value = res.text;
      await navigator.clipboard?.writeText(res.text).catch(() => {});
      showToast("已读出设备剪贴板并复制到 Mac");
    } else {
      showToast("模拟器剪贴板当前为空");
    }
  });
  on("btn-nav-back", () => {
    sendInput({ type: "swipe", x1: 0.025, y1: 0.52, x2: 0.82, y2: 0.52, duration: 230, steps: 16 });
  });
  on("btn-toggle-kb", () => {
    // HID KeyK = 14, Left GUI (Command) = 227 -> 切换模拟器虚拟软键盘显隐
    sendInput({ type: "key-tap", usage: 14, modifiers: [227] });
    showToast("已切换 iOS 虚拟软键盘显隐 (Cmd+K)");
  });
  on("sim-preview-backdrop", () => { state.previewImageUrl = ""; state.previewTitle = ""; updateSlots(); });
  on("btn-statusbar", async () => {
    const next = !state.statusBarDemo;
    if ((await runDeviceAction("status_bar", { enabled: next }))?.ok) { state.statusBarDemo = next; showToast(next ? "已开启 9:41 状态栏" : "已恢复默认状态栏"); updateSlots(); }
  });
  on("btn-clear-loc", async () => { await runDeviceAction("clear_location"); showToast("已重置定位"); });
  on("btn-refresh-apps", async () => { const res = await runDeviceAction("list_apps"); if (res?.apps) { state.apps = res.apps; updateSlots(); } });

  // 批量 data-* 委托绑定
  document.querySelectorAll("[data-draw-tool]").forEach((b) => (b.onclick = () => switchAnnotateTool(b.dataset.drawTool)));
  document.querySelectorAll("[data-color-idx]").forEach((b) => (b.onclick = () => { state.activeColorIdx = Number(b.dataset.colorIdx); updateSlots(); }));
  document.querySelectorAll("[data-hw]").forEach((b) => (b.onclick = () => b.dataset.hw === "shake" ? runDeviceAction("shake").then(() => showToast("已触发摇一摇")) : sendInput({ type: "button-tap", name: b.dataset.hw })));
  document.querySelectorAll("[data-del-ann]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); deleteAnnById(b.dataset.delAnn); }));
  document.querySelectorAll("[data-del-page]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); state.archivedPages = state.archivedPages.filter((p) => p.pageIndex !== Number(b.dataset.delPage)).map((p, i) => ({ ...p, pageIndex: i + 1 })); updateSlots(); }));
  document.querySelectorAll("[data-preview-page]").forEach((el) => (el.onclick = (e) => {
    if (e.target?.closest?.("[data-del-page]")) return;
    const p = state.archivedPages.find((x) => x.pageIndex === Number(el.dataset.previewPage));
    if (p?.imageDataUrl) {
      state.previewImageUrl = p.imageDataUrl;
      state.previewTitle = `已归档 · 第 ${p.pageIndex} 页 (${(p.items || []).length} 处标注)`;
      updateSlots();
    }
  }));
  document.querySelectorAll("[data-rev-preview]").forEach((el) => (el.onclick = async (e) => {
    e.stopPropagation();
    const rev = state.reviews[Number(el.dataset.revPreview)];
    if (!rev) return;
    state.previewImageUrl = rev.thumbDataUrl || "";
    state.previewTitle = rev.title || "评审截图预览";
    updateSlots();
    if (rev.imageUri) {
      const full = await app.readServerResource({ uri: rev.imageUri }).catch(() => null);
      const blobB64 = full?.contents?.[0]?.blob;
      const mime = full?.contents?.[0]?.mimeType || "image/png";
      if (blobB64 && state.previewTitle === (rev.title || "评审截图预览")) {
        state.previewImageUrl = `data:${mime};base64,${blobB64}`;
        updateSlots();
      }
    }
  }));
  document.querySelectorAll("[data-dev-switch]").forEach((b) => (b.onclick = () => { state.devicesPopoverOpen = false; switchOrBootDevice(b.dataset.devSwitch, false); }));
  document.querySelectorAll("[data-dev-boot]").forEach((b) => (b.onclick = () => { state.devicesPopoverOpen = false; switchOrBootDevice(b.dataset.devBoot, true); }));
  document.querySelectorAll("[data-dev-shutdown]").forEach((b) => (b.onclick = async () => { const r = await callTool("app_shutdown_device", { udid: b.dataset.devShutdown, activeUdid: state.pinnedUdid || undefined }); if (r?.structuredContent) applySnapshot(r.structuredContent); }));
  document.querySelectorAll("[data-dev-delete]").forEach((b) => (b.onclick = async () => {
    const u = b.dataset.devDelete;
    if (state.confirmDeleteUdid !== u) { state.confirmDeleteUdid = u; updateSlots(); return; }
    state.confirmDeleteUdid = "";
    const r = await callTool("app_delete_device", { udid: u, activeUdid: state.pinnedUdid || undefined });
    if (r?.structuredContent) { applySnapshot(r.structuredContent); showToast("已删除该模拟器"); }
  }));
  document.querySelectorAll("[data-rev-toggle]").forEach((b) => (b.onclick = async () => { const r = await callTool("app_review_manage", { action: "toggle", id: b.dataset.revToggle }); if (r?.structuredContent?.reviews) { state.reviews = r.structuredContent.reviews; updateSlots(); } }));
  document.querySelectorAll("[data-rev-del]").forEach((b) => (b.onclick = async () => { const r = await callTool("app_review_manage", { action: "delete", id: b.dataset.revDel }); if (r?.structuredContent?.reviews) { state.reviews = r.structuredContent.reviews; updateSlots(); } }));
  document.querySelectorAll("[data-stream-preset]").forEach((b) => (b.onclick = async () => {
    const p = b.dataset.streamPreset;
    state.streamPreset = p;
    updateSlots();
    await runDeviceAction("stream_config", p === "smooth" ? { quality: 0.55, maxFps: 30 } : p === "hd" ? { quality: 0.85, maxFps: 60 } : { quality: 0.72, maxFps: 45 });
    showToast(`流画质已切换: ${b.textContent}`);
  }));
  document.querySelectorAll("[data-loc]").forEach((b) => (b.onclick = async () => {
    const [lat, lon] = b.dataset.loc.split(",").map(Number);
    if ((await runDeviceAction("set_location", { lat, lon }))?.ok) showToast(`模拟定位已设为: ${b.textContent}`);
  }));
  document.querySelectorAll("[data-app-launch]").forEach((b) => (b.onclick = () => runDeviceAction("launch_app", { bundleId: b.dataset.appLaunch }).then(() => showToast("已启动应用"))));
  document.querySelectorAll("[data-app-kill]").forEach((b) => (b.onclick = () => runDeviceAction("terminate_app", { bundleId: b.dataset.appKill }).then(() => showToast("已终止应用"))));
}

// ============================================================================
// 全局空白点击收起浮层、Mac 剪贴板 Cmd+V 直通与全局快捷键栈
// ============================================================================

document.addEventListener("pointerdown", (e) => {
  if (!state.devicesPopoverOpen && !state.reviewsPopoverOpen && !state.toolboxOpen) return;
  const t = e.target;
  if (
    t?.closest?.(".popover-card") ||
    t?.closest?.(".toolbox-drawer") ||
    t?.closest?.("#btn-booted-manager") ||
    t?.closest?.("#btn-reviews") ||
    t?.closest?.("#btn-toolbox")
  ) {
    return;
  }
  state.devicesPopoverOpen = false;
  state.reviewsPopoverOpen = false;
  state.toolboxOpen = false;
  state.confirmDeleteUdid = "";
  updateSlots();
});

// Mac 剪贴板无缝粘贴：当未聚焦在网页输入框时，Cmd+V 自动同步文本进模拟器剪贴板并触发原生粘贴
window.addEventListener("paste", async (e) => {
  const tag = (e.target?.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || e.target?.isContentEditable) return;
  if (state.pendingAnn || (state.annotateMode && state.drawTool !== "interact")) return;
  const text = e.clipboardData?.getData("text");
  if (!text) return;
  e.preventDefault();
  const res = await runDeviceAction("pbcopy", { text });
  if (res?.ok) {
    // 25 = HID KeyV, 227 = Left GUI (Command)
    sendInput({ type: "key-tap", usage: 25, modifiers: [227] });
    showToast("已同步 Mac 剪贴板并粘贴到模拟器");
  }
});

// 全局快捷键（Escape 分层退出 + 标注模式 1-6 色标 / V 切页 / R 框选 / D 画笔 / A 箭头 / Cmd+Z 撤销）
window.addEventListener("keydown", (e) => {
  const tag = (e.target?.tagName || "").toLowerCase();
  const inInput = tag === "input" || tag === "textarea" || tag === "select";

  if (e.key === "Escape") {
    if (state.previewImageUrl) { e.preventDefault(); state.previewImageUrl = ""; state.previewTitle = ""; updateSlots(); return; }
    if (state.pendingAnn) { e.preventDefault(); state.pendingAnn = null; updateSlots(); return; }
    if (state.devicesPopoverOpen || state.reviewsPopoverOpen) {
      e.preventDefault();
      state.devicesPopoverOpen = false;
      state.reviewsPopoverOpen = false;
      updateSlots();
      return;
    }
    if (inInput) { e.target.blur(); return; }
    if (state.inspectMode) { e.preventDefault(); state.inspectMode = false; state.paused = false; updateSlots(); return; }
    if (state.rec.mode !== "idle" && state.rec.mode !== "recording") { e.preventDefault(); recorder.cancel(); return; }
    if (state.toolboxOpen) { e.preventDefault(); state.toolboxOpen = false; updateSlots(); return; }
    if (state.annotateMode) { e.preventDefault(); state.annotateMode = false; state.paused = false; updateSlots(); return; }
    return;
  }

  if (!state.annotateMode || state.pendingAnn || inInput) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
    if (state.strokes.length) { e.preventDefault(); state.strokes.pop(); updateSlots(); }
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k >= "1" && k <= "6") { e.preventDefault(); state.activeColorIdx = Number(k) - 1; updateSlots(); }
  else if (k === "v") { e.preventDefault(); switchAnnotateTool("interact"); }
  else if (k === "r") { e.preventDefault(); switchAnnotateTool("box"); }
  else if (k === "d") { e.preventDefault(); switchAnnotateTool("pen"); }
  else if (k === "a") { e.preventDefault(); switchAnnotateTool("arrow"); }
});

init().catch((err) => console.error("iOS Simulator 初始化失败:", err));
