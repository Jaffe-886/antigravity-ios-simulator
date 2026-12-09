// main.js
// Antigravity iOS Simulator MCP App 前端主逻辑
// 基于官方 @modelcontextprotocol/ext-apps SDK，支持：
// - 本地 WebSocket 二进制 JPEG 极速帧流 + callServerTool 自动降级
// - 精准鼠标触控、拖拽、滚轮滑动、全键盘 USB HID 映射与粘贴
// - 自由点击/框选多编号 UI 标注，合成带编号标注截图，一键 updateModelContext / sendMessage 直通 Antigravity 对话
// - 开发者工具箱（深浅色切换、Deep Link、GPS 模拟定位、状态栏美化、剪贴板同步、App 管理、画质/FPS 控制）

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

// Leaf 风格 1-6 语义色标（按数字键 1~6 秒切）
const SEMANTIC_COLORS = [
  { key: "1", color: "#ef4444", tag: "Bug" },
  { key: "2", color: "#fb923c", tag: "布局" },
  { key: "3", color: "#facc15", tag: "样式" },
  { key: "4", color: "#38bdf8", tag: "交互" },
  { key: "5", color: "#a78bfa", tag: "动效" },
  { key: "6", color: "#22c55e", tag: "确认" },
];
const ANN_COLORS = SEMANTIC_COLORS.map((c) => c.color);

// 常用模拟定位预设
const LOCATION_PRESETS = [
  { name: "北京", lat: 39.9042, lon: 116.4074 },
  { name: "上海", lat: 31.2304, lon: 121.4737 },
  { name: "旧金山", lat: 37.7749, lon: -122.4194 },
  { name: "东京", lat: 35.6762, lon: 139.6503 },
  { name: "伦敦", lat: 51.5074, lon: -0.1278 },
];

// 浏览器 KeyboardEvent.code 到 USB HID Usage Code 映射
const KEY_CODE_TO_HID = (() => {
  const m = new Map();
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (let i = 0; i < 26; i++) m.set(`Key${letters[i]}`, 4 + i);
  for (let i = 1; i <= 9; i++) m.set(`Digit${i}`, 29 + i);
  m.set("Digit0", 39);
  m.set("Enter", 40);
  m.set("NumpadEnter", 40);
  m.set("Escape", 41);
  m.set("Backspace", 42);
  m.set("Tab", 43);
  m.set("Space", 44);
  m.set("Minus", 45);
  m.set("Equal", 46);
  m.set("BracketLeft", 47);
  m.set("BracketRight", 48);
  m.set("Backslash", 49);
  m.set("Semicolon", 51);
  m.set("Quote", 52);
  m.set("Backquote", 53);
  m.set("Comma", 54);
  m.set("Period", 55);
  m.set("Slash", 56);
  m.set("ArrowRight", 79);
  m.set("ArrowLeft", 80);
  m.set("ArrowDown", 81);
  m.set("ArrowUp", 82);
  m.set("Delete", 76);
  return m;
})();

const app = new App({ name: "iOS Simulator", version: "1.0.0" }, {});

// 全局应用状态
const state = {
  connected: false,
  canMessage: false,
  canUpdateContext: false,
  wsUrl: "",
  ws: null,
  wsConnected: false,
  fallbackTimer: null,
  preflight: null,
  devices: [],
  streamMeta: {
    status: "idle",
    deviceUDID: "",
    deviceName: "",
    pixelWidth: 0,
    pixelHeight: 0,
    pointWidth: 0,
    pointHeight: 0,
    scale: 3,
    fps: 0,
  },
  appearance: "light",
  statusBarDemo: false,
  quality: 0.68,
  maxFps: 45,
  paused: false,
  annotateMode: false,
  drawTool: "box", // interact (V) | box (R) | pen (D) | arrow (A)
  activeColorIdx: 0, // 0..5 对应按键 1..6
  strokes: [], // 当前页涂鸦 [{ id, type: "pen"|"arrow", color, tag, points: [{x,y}] }]
  archivedPages: [], // 跨页连续标注暂存 [{ pageIndex, imageDataUrl, items, strokeCount, deviceName, appearance }]
  inspectMode: false,
  inspectLoading: false,
  uiElements: [],
  hoveredElement: null,
  toolboxOpen: false,
  devicesPopoverOpen: false,
  reviewsPopoverOpen: false,
  reviews: [],
  confirmDeleteUdid: "",
  rec: {
    mode: "idle", // idle | selecting | ready | recording | done
    region: null, // { x, y, w, h } 归一化坐标
    startTime: 0,
    elapsedSec: 0,
    frameCount: 0,
    note: "",
    saved: null,
  },
  apps: [],
  annotations: [], // [{ id, index, x, y, w, h, comment, color }]
  draftBox: null, // { x1, y1, x2, y2 }
  pendingAnn: null, // 等待输入评论的标注
  toastText: "",
  toastTimer: null,
  lastFrameBitmap: null,
  loadingAction: false,
};

let canvasEl = null;
let canvasCtx = null;
let screenWrapEl = null;
let pointerDown = false;
let wheelLock = false;
// Latest-Frame-Only 防堆积渲染状态
let frameDecoding = false;
let pendingFrameBlob = null;
let lastReportedWidth = 0;
let aiBannerTimer = null;
let lastRpcFrameSeq = -1;
let fallbackRunning = false;
let wsRetryCount = 0;
// 框选录屏运行时句柄
let recCropCanvas = null;
let recCropCtx = null;
let recMediaRecorder = null;
let recChunks = [];
let recSampleFrames = []; // [{ tSec, canvas }]
let recDrawTimer = null;
let recSampleTimer = null;
let recTickTimer = null;

// ============================================================================
// MCP App 生命周期注册（必须在 app.connect() 之前注册）
// ============================================================================

app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  render();
  await app.connect();
  state.connected = true;

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() || {};
  state.canMessage = Boolean(caps.message);
  state.canUpdateContext = Boolean(caps.updateModelContext);

  // 主动拉取一次最新状态（兼容直接打开 entrypoint 的情况）
  if (!state.wsUrl) {
    await refreshState();
  } else {
    render();
  }
}

function applySnapshot(snap) {
  if (!snap) return;
  if (snap.wsUrl && snap.wsUrl !== state.wsUrl) {
    state.wsUrl = snap.wsUrl;
    connectWebSocket();
  }
  if (snap.preflight) state.preflight = snap.preflight;
  if (Array.isArray(snap.devices)) state.devices = snap.devices;
  if (snap.streamMeta) state.streamMeta = { ...state.streamMeta, ...snap.streamMeta };
  if (snap.appearance) state.appearance = snap.appearance;
  if (typeof snap.quality === "number") state.quality = snap.quality;
  if (typeof snap.maxFps === "number") state.maxFps = snap.maxFps;
  if (Array.isArray(snap.annotations)) state.annotations = snap.annotations;
  if (Array.isArray(snap.reviews)) state.reviews = snap.reviews;
  render();
}

async function refreshState() {
  try {
    const res = await app.callServerTool({ name: "app_get_state", arguments: {} });
    if (res?.structuredContent) applySnapshot(res.structuredContent);
  } catch (err) {
    showToast(`刷新状态失败: ${err?.message || err}`);
  }
}

// ============================================================================
// 高速 WebSocket 视频流 + 降级轮询
// ============================================================================

function connectWebSocket() {
  if (!state.wsUrl) return;
  if (state.ws) {
    try { state.ws.close(); } catch {}
    state.ws = null;
  }

  try {
    const ws = new WebSocket(state.wsUrl);
    ws.binaryType = "blob";
    state.ws = ws;

    ws.onopen = () => {
      state.wsConnected = true;
      wsRetryCount = 0;
      stopFallbackPolling();
      renderTopbarStatus();
      reportViewportWidth(true);
    };

    ws.onmessage = async (event) => {
      if (typeof event.data === "string") {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "meta" && msg.data) {
            const prevStatus = state.streamMeta.status;
            state.streamMeta = { ...state.streamMeta, ...msg.data };
            if (prevStatus !== state.streamMeta.status) {
              render();
            } else {
              renderTopbarStatus();
            }
          } else if (msg.type === "stats") {
            state.streamMeta.fps = msg.fps || 0;
            renderTopbarStatus();
          } else if (msg.type === "agent-action" && msg.action) {
            renderAgentAction(msg.action);
          }
        } catch {}
        return;
      }

      if (state.paused) return;
      if (event.data instanceof Blob) {
        enqueueLatestFrame(event.data);
      }
    };

    ws.onclose = () => {
      state.wsConnected = false;
      renderTopbarStatus();
      startFallbackPolling();
      if (wsRetryCount < 3 && state.wsUrl) {
        const delay = 3000 * Math.pow(2, wsRetryCount);
        wsRetryCount += 1;
        setTimeout(() => {
          if (!state.wsConnected && state.wsUrl) connectWebSocket();
        }, delay);
      }
    };

    ws.onerror = () => {
      state.wsConnected = false;
      startFallbackPolling();
    };
  } catch {
    startFallbackPolling();
  }
}

// 串行背压 + 帧序号去重的降级拉流：有画面变化时 ~30fps，静止时 0 字节传输
function startFallbackPolling() {
  if (fallbackRunning) return;
  fallbackRunning = true;
  const loop = async () => {
    while (fallbackRunning && !state.wsConnected) {
      if (state.paused || !state.connected) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      let nextDelay = 90;
      try {
        const rect = canvasEl?.getBoundingClientRect();
        const vw = rect?.width ? Math.ceil(rect.width * (window.devicePixelRatio || 2)) : 0;
        const res = await app.callServerTool({
          name: "app_get_frame",
          arguments: { sinceSeq: lastRpcFrameSeq, viewportWidth: vw || undefined },
        });
        const data = res?.structuredContent;
        // 服务端重启换了新 WS 端口时自动无感切回 60fps WS
        if (data?.wsUrl && data.wsUrl !== state.wsUrl) {
          state.wsUrl = data.wsUrl;
          wsRetryCount = 0;
          connectWebSocket();
        }
        if (data?.meta) {
          const prevStatus = state.streamMeta.status;
          state.streamMeta = { ...state.streamMeta, ...data.meta };
          if (prevStatus !== state.streamMeta.status) render();
          else renderTopbarStatus();
        }
        if (typeof data?.seq === "number") lastRpcFrameSeq = data.seq;
        if (data?.frameBase64) {
          const bin = atob(data.frameBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          enqueueLatestFrame(new Blob([bytes], { type: "image/jpeg" }));
          // 画面活跃变化时迅速拉取下一帧（约 30fps）
          nextDelay = 28;
        }
      } catch {
        nextDelay = 220;
      }
      await new Promise((r) => setTimeout(r, nextDelay));
    }
    fallbackRunning = false;
  };
  loop();
}

function stopFallbackPolling() {
  fallbackRunning = false;
}

// Latest-Frame-Only 解码管线：解码期间只保留最新一帧，彻底消除帧堆积与延迟累积
function enqueueLatestFrame(blob) {
  pendingFrameBlob = blob;
  if (frameDecoding) return;
  drainLatestFrame();
}

async function drainLatestFrame() {
  if (frameDecoding || !pendingFrameBlob) return;
  frameDecoding = true;
  while (pendingFrameBlob && !state.paused) {
    const nextBlob = pendingFrameBlob;
    pendingFrameBlob = null;
    await drawBlobFrame(nextBlob);
  }
  frameDecoding = false;
}

async function drawBlobFrame(blob) {
  if (!canvasEl || !canvasCtx) return;
  try {
    const bitmap = await createImageBitmap(blob);
    await new Promise((resolve) => {
      requestAnimationFrame(() => {
        if (!canvasEl || !canvasCtx) {
          try { bitmap.close(); } catch {}
          resolve();
          return;
        }
        if (state.lastFrameBitmap) {
          try { state.lastFrameBitmap.close(); } catch {}
        }
        state.lastFrameBitmap = bitmap;
        if (canvasEl.width !== bitmap.width || canvasEl.height !== bitmap.height) {
          canvasEl.width = bitmap.width;
          canvasEl.height = bitmap.height;
          fitCanvasToStage();
        }
        canvasCtx.drawImage(bitmap, 0, 0);
        resolve();
      });
    });
  } catch {
    // 跳过损坏帧
  }
}

function reportViewportWidth(force = false) {
  if (!canvasEl || !state.wsConnected || !state.ws || state.ws.readyState !== 1) return;
  const rect = canvasEl.getBoundingClientRect();
  if (!rect.width) return;
  const physicalW = Math.ceil(rect.width * (window.devicePixelRatio || 2));
  if (!force && Math.abs(physicalW - lastReportedWidth) < 40) return;
  lastReportedWidth = physicalW;
  state.ws.send(JSON.stringify({ type: "viewport", width: physicalW }));
}

function renderAgentAction(action) {
  if (!screenWrapEl) return;
  // 顶部提示胶囊
  let banner = screenWrapEl.querySelector(".ai-action-banner");
  if (!banner) {
    banner = document.createElement("div");
    banner.className = "ai-action-banner";
    screenWrapEl.appendChild(banner);
  }
  banner.textContent = `AI · ${action.label || action.type}`;
  banner.style.display = "block";
  if (aiBannerTimer) clearTimeout(aiBannerTimer);
  aiBannerTimer = setTimeout(() => {
    if (banner) banner.style.display = "none";
  }, 1400);

  // 点击脉冲圈
  if (action.type === "tap" && typeof action.x === "number" && typeof action.y === "number") {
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

function fitCanvasToStage() {
  if (!canvasEl || !screenWrapEl) return;
  const stage = document.querySelector(".stage");
  if (!stage || !canvasEl.width || !canvasEl.height) return;
  const maxW = Math.max(120, stage.clientWidth - 40);
  const maxH = Math.max(180, stage.clientHeight - 40);
  const aspect = canvasEl.width / canvasEl.height;
  let dispW = maxW;
  let dispH = dispW / aspect;
  if (dispH > maxH) {
    dispH = maxH;
    dispW = dispH * aspect;
  }
  canvasEl.style.width = `${Math.floor(dispW)}px`;
  canvasEl.style.height = `${Math.floor(dispH)}px`;
  reportViewportWidth(false);
}

window.addEventListener("resize", () => fitCanvasToStage());

// ============================================================================
// 输入转发（优先走 WS 零延迟通道，断连时降级走 callServerTool）
// ============================================================================

function sendInputEvent(event) {
  if (state.wsConnected && state.ws && state.ws.readyState === 1) {
    state.ws.send(JSON.stringify({ type: "input", event }));
    return;
  }
  app.callServerTool({ name: "app_send_input", arguments: { event } }).catch(() => {});
}

function getNormalizedPoint(clientX, clientY) {
  if (!canvasEl) return { x: 0, y: 0 };
  const rect = canvasEl.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const y = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  return { x, y };
}

function spawnRipple(clientX, clientY) {
  if (!screenWrapEl) return;
  const rect = screenWrapEl.getBoundingClientRect();
  const el = document.createElement("div");
  el.className = "touch-ripple";
  el.style.left = `${clientX - rect.left}px`;
  el.style.top = `${clientY - rect.top}px`;
  screenWrapEl.appendChild(el);
  requestAnimationFrame(() => el.classList.add("fade"));
  setTimeout(() => el.remove(), 260);
}

// ============================================================================
// 标注模式与带编号合成截图
// ============================================================================

function renderAnnotatedDataUrl() {
  if (!canvasEl || !canvasEl.width || !canvasEl.height) return "";
  const out = document.createElement("canvas");
  out.width = canvasEl.width;
  out.height = canvasEl.height;
  const ctx = out.getContext("2d");
  ctx.drawImage(canvasEl, 0, 0);

  const scaleFactor = Math.max(1, out.width / 390);

  // 1. 合成自由画笔与指向箭头涂鸦
  for (const st of state.strokes) {
    if (!st.points || st.points.length < 2) continue;
    ctx.save();
    ctx.strokeStyle = st.color;
    ctx.fillStyle = st.color;
    ctx.lineWidth = 3.2 * scaleFactor;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (st.type === "pen") {
      ctx.beginPath();
      ctx.moveTo(st.points[0].x * out.width, st.points[0].y * out.height);
      for (let i = 1; i < st.points.length; i++) {
        ctx.lineTo(st.points[i].x * out.width, st.points[i].y * out.height);
      }
      ctx.stroke();
    } else if (st.type === "arrow") {
      const p1 = st.points[0];
      const p2 = st.points[st.points.length - 1];
      const x1 = p1.x * out.width;
      const y1 = p1.y * out.height;
      const x2 = p2.x * out.width;
      const y2 = p2.y * out.height;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      // 绘制箭头头部三角形
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = 14 * scaleFactor;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // 2. 合成彩色编号框标注
  for (const ann of state.annotations) {
    const x = ann.x * out.width;
    const y = ann.y * out.height;
    const w = Math.max(24 * scaleFactor, ann.w * out.width);
    const h = Math.max(24 * scaleFactor, ann.h * out.height);

    ctx.save();
    ctx.strokeStyle = ann.color;
    ctx.lineWidth = 3 * scaleFactor;
    ctx.fillStyle = ann.color + "26";
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 8 * scaleFactor);
    ctx.fill();
    ctx.stroke();

    // 绘制编号徽章
    const r = 13 * scaleFactor;
    ctx.fillStyle = ann.color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 ${Math.round(13 * scaleFactor)}px -apple-system, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(ann.index), x, y + 1);
    ctx.restore();
  }

  return out.toDataURL("image/png");
}

// 计算跨页面全局下一个标注编号（确保切页后编号连续：#1 #2 -> #3 #4）
function getNextAnnotationIndex() {
  const archivedCount = state.archivedPages.reduce((sum, p) => sum + (p.items?.length || 0), 0);
  return archivedCount + state.annotations.length + 1;
}

// 切到「操作页面 (V)」时，把当前页已有标注/涂鸦自动快照归档，解除冻结让用户自由切页
function archiveCurrentPageIfNeeded() {
  if (!state.annotations.length && !state.strokes.length) return false;
  const dataUrl = renderAnnotatedDataUrl();
  const pageIndex = state.archivedPages.length + 1;
  state.archivedPages.push({
    pageIndex,
    imageDataUrl: dataUrl,
    items: [...state.annotations],
    strokeCount: state.strokes.length,
    deviceName: state.streamMeta.deviceName || "iOS Simulator",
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
    state.paused = false; // 恢复实时画面，允许自由点击滑动切换页面
    state.pendingAnn = null;
    showToast(
      archived
        ? `已保存第 ${state.archivedPages.length} 页标注，现在可自由操作切页，切好后点「框选/画笔」继续标`
        : "操作模式：现在可直接点击/滑动切换页面，切好后按 R/D/A 继续标注"
    );
  } else {
    state.drawTool = tool;
    state.paused = true; // 冻结当前新页面画面，精准标注
  }
  render();
}

function buildAllPagesBundle() {
  const pages = [...state.archivedPages];
  if (state.annotations.length || state.strokes.length) {
    pages.push({
      pageIndex: pages.length + 1,
      imageDataUrl: renderAnnotatedDataUrl(),
      items: [...state.annotations],
      strokeCount: state.strokes.length,
      deviceName: state.streamMeta.deviceName || "iOS Simulator",
      appearance: state.appearance,
      pointWidth: state.streamMeta.pointWidth || 393,
      pointHeight: state.streamMeta.pointHeight || 852,
      scale: state.streamMeta.scale || 3,
    });
  }
  return pages;
}

function buildAnnotationMarkdown(pagesOverride = null) {
  const pages = pagesOverride || buildAllPagesBundle();
  const lines = [`### iOS Simulator UI 标注反馈（共 ${pages.length} 个页面）`, ""];

  for (const p of pages) {
    const pw = p.pointWidth || 393;
    const ph = p.pointHeight || 852;
    lines.push(`#### 页面 ${p.pageIndex}（${p.deviceName || "iOS Simulator"} · ${pw}×${ph} pt @${p.scale || 3}x · ${p.appearance || "light"}）`);
    if (p.savedPath) {
      lines.push(`- 标注截图：\`${p.savedPath}\``);
    }
    for (const ann of p.items || []) {
      const ptX = Math.round(ann.x * pw);
      const ptY = Math.round(ann.y * ph);
      const ptW = Math.round(ann.w * pw);
      const ptH = Math.round(ann.h * ph);
      const regionDesc =
        ptW > 8 || ptH > 8
          ? `区域 (${ptX}, ${ptY}, ${ptW}×${ptH} pt)`
          : `坐标 (${ptX}, ${ptY} pt)`;
      const tagPrefix = ann.tag ? `[${ann.tag}] ` : "";
      lines.push(`${ann.index}. **${tagPrefix}[#${ann.index}] ${regionDesc}**：${ann.comment}`);
    }
    if (p.strokeCount) {
      lines.push(`- 含 ${p.strokeCount} 处手绘/箭头视觉指引`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function attachAnnotationsToContext() {
  const pages = buildAllPagesBundle();
  if (!pages.length) return;
  try {
    const resourceLinks = [];
    for (const p of pages) {
      const savedRes = await app.callServerTool({
        name: "app_save_annotation",
        arguments: { imageDataUrl: p.imageDataUrl, label: `iOS UI 标注 · 页面 ${p.pageIndex}` },
      });
      const saved = savedRes?.structuredContent;
      if (saved?.path) p.savedPath = saved.path;
      if (saved?.uri) {
        resourceLinks.push({
          type: "resource_link",
          uri: saved.uri,
          name: `iOS 标注图 · 页面 ${p.pageIndex}`,
          mimeType: saved.mimeType || "image/png",
        });
      }
    }

    const markdown = buildAnnotationMarkdown(pages);
    const totalCount = pages.reduce((s, p) => s + (p.items?.length || 0) + (p.strokeCount || 0), 0);
    const content = [
      {
        type: "text",
        text: markdown,
        _meta: {
          "com.google.antigravity/ui": {
            label: `iOS 标注 (${pages.length} 页 · ${totalCount} 处)`,
          },
        },
      },
      ...resourceLinks,
    ];

    await app.updateModelContext({ content });
    showToast(`已将 ${pages.length} 个页面的全部标注附着到输入框上下文`);
  } catch (err) {
    showToast(`附着上下文失败: ${err?.message || err}`);
  }
}

async function sendAnnotationsToChat() {
  const pages = buildAllPagesBundle();
  if (!pages.length) return;
  try {
    for (const p of pages) {
      const savedRes = await app.callServerTool({
        name: "app_save_annotation",
        arguments: { imageDataUrl: p.imageDataUrl, label: `iOS UI 标注 · 页面 ${p.pageIndex}` },
      });
      const saved = savedRes?.structuredContent;
      if (saved?.path) p.savedPath = saved.path;
    }

    const markdown =
      buildAnnotationMarkdown(pages) +
      `\n> 请结合以上各页的高清标注与涂鸦截图，帮我定位并修复这些 UI 问题。`;

    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: markdown }],
    });
    showToast(`已将 ${pages.length} 个页面的标注反馈发送至对话`);
    state.archivedPages = [];
    state.annotations = [];
    state.strokes = [];
    state.annotateMode = false;
    state.paused = false;
    await syncAnnotationsToServer();
    render();
  } catch (err) {
    showToast(`发送消息失败: ${err?.message || err}`);
  }
}

async function syncAnnotationsToServer() {
  await app.callServerTool({
    name: "app_sync_annotations",
    arguments: { annotations: state.annotations },
  }).catch(() => {});
}

// 将当前页面的标注+涂鸦归档到持久化跨页面评审清单，便于继续走查下一页
async function saveCurrentToReviewList() {
  if (!state.annotations.length && !state.strokes.length) return;
  try {
    const dataUrl = renderAnnotatedDataUrl();
    const res = await app.callServerTool({
      name: "app_review_manage",
      arguments: {
        action: "add",
        imageDataUrl: dataUrl,
        items: state.annotations,
        strokeCount: state.strokes.length,
        deviceName: state.streamMeta.deviceName || "iOS Simulator",
        appearance: state.appearance,
      },
    });
    if (res?.structuredContent?.reviews) {
      state.reviews = res.structuredContent.reviews;
    }
    state.annotations = [];
    state.strokes = [];
    state.paused = false;
    state.annotateMode = false;
    await syncAnnotationsToServer();
    showToast("已加入跨页面评审清单，可继续切换到下一页走查");
    render();
  } catch (err) {
    showToast(`保存评审单失败: ${err?.message || err}`);
  }
}

function buildOpenReviewsMarkdown() {
  const openList = state.reviews.filter((r) => r.status !== "resolved");
  const lines = [`### iOS Simulator 跨页面 UI 评审清单（共 ${openList.length} 页待修复）`, ""];
  openList.forEach((rev, idx) => {
    lines.push(`#### 页面 ${idx + 1}：${rev.title}（${rev.deviceName} · ${rev.appearance}）`);
    if (rev.imagePath) lines.push(`- 标注截图：\`${rev.imagePath}\``);
    if (rev.strokeCount) lines.push(`- 含 ${rev.strokeCount} 处手绘/箭头涂鸦指引`);
    for (const it of rev.items || []) {
      const tag = it.tag ? `[${it.tag}] ` : "";
      lines.push(`  - **${tag}#${it.index}**：${it.comment}`);
    }
    lines.push("");
  });
  return lines.join("\n");
}

async function sendOpenReviewsToAI(asContext = false) {
  const openList = state.reviews.filter((r) => r.status !== "resolved");
  if (!openList.length) return;
  const md = buildOpenReviewsMarkdown();
  if (asContext) {
    const content = [
      {
        type: "text",
        text: md,
        _meta: { "com.google.antigravity/ui": { label: `UI 评审清单 (${openList.length} 页)` } },
      },
    ];
    for (const rev of openList.slice(0, 6)) {
      if (rev.imageUri) {
        content.push({
          type: "resource_link",
          uri: rev.imageUri,
          name: `评审截图：${rev.title}`,
          mimeType: "image/png",
        });
      }
    }
    await app.updateModelContext({ content });
    showToast(`已将 ${openList.length} 页未修复评审项附着到输入框上下文`);
  } else {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: md + "\n> 请结合以上各页标注截图，一次性帮我定位并修复这些 UI 问题。" }],
    });
    state.reviewsPopoverOpen = false;
    showToast(`已将 ${openList.length} 页未修复评审项发给 AI`);
    render();
  }
}

// ============================================================================
// 随意框选录屏 + AI 时序分镜大图生成
// ============================================================================

function formatRecTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function getRegionPixelRect(region) {
  const cw = canvasEl?.width || 390;
  const ch = canvasEl?.height || 844;
  const r = region || { x: 0, y: 0, w: 1, h: 1 };
  const sx = Math.max(0, Math.floor(r.x * cw));
  const sy = Math.max(0, Math.floor(r.y * ch));
  const sw = Math.max(32, Math.min(cw - sx, Math.floor(r.w * cw)));
  const sh = Math.max(32, Math.min(ch - sy, Math.floor(r.h * ch)));
  return { sx, sy, sw, sh };
}

function captureSampleFrame(tSec) {
  if (!canvasEl || !state.rec.region) return;
  const { sx, sy, sw, sh } = getRegionPixelRect(state.rec.region);
  const maxDim = 420;
  const ratio = Math.min(1, maxDim / Math.max(sw, sh));
  const fw = Math.max(24, Math.round(sw * ratio));
  const fh = Math.max(24, Math.round(sh * ratio));
  const snap = document.createElement("canvas");
  snap.width = fw;
  snap.height = fh;
  snap.getContext("2d").drawImage(canvasEl, sx, sy, sw, sh, 0, 0, fw, fh);
  recSampleFrames.push({ tSec, canvas: snap });
  // 最多保留 36 帧（超出时做偶数抽帧，保持全时段覆盖）
  if (recSampleFrames.length > 36) {
    recSampleFrames = recSampleFrames.filter((_, i) => i % 2 === 0 || i === recSampleFrames.length - 1);
  }
  state.rec.frameCount = recSampleFrames.length;
}

function buildStoryboardDataUrl() {
  if (!recSampleFrames.length) return "";
  // 均匀选取最多 9 帧拼成高清晰度 3x3 时序分镜大图，方便 AI 逐帧分析动效与卡顿
  const maxTiles = 9;
  let picked = recSampleFrames;
  if (recSampleFrames.length > maxTiles) {
    picked = [];
    for (let i = 0; i < maxTiles; i++) {
      const idx = Math.round((i * (recSampleFrames.length - 1)) / (maxTiles - 1));
      picked.push(recSampleFrames[idx]);
    }
  }

  const tileW = picked[0].canvas.width;
  const tileH = picked[0].canvas.height;
  const cols = picked.length <= 2 ? picked.length : picked.length <= 4 ? 2 : 3;
  const rows = Math.ceil(picked.length / cols);
  const pad = 10;
  const headerH = 34;

  const board = document.createElement("canvas");
  board.width = cols * tileW + (cols + 1) * pad;
  board.height = headerH + rows * tileH + (rows + 1) * pad;
  const ctx = board.getContext("2d");

  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, board.width, board.height);

  // 顶部信息条
  ctx.fillStyle = "#e2e8f0";
  ctx.font = "600 13px -apple-system, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillText(
    `iOS Simulator 录屏时序分镜 (${state.rec.elapsedSec.toFixed(1)}s · ${picked.length} 关键帧)`,
    pad,
    headerH / 2 + 1
  );

  picked.forEach((item, idx) => {
    const c = idx % cols;
    const r = Math.floor(idx / cols);
    const x = pad + c * (tileW + pad);
    const y = headerH + pad + r * (tileH + pad);
    ctx.drawImage(item.canvas, x, y, tileW, tileH);
    ctx.strokeStyle = "rgba(148,163,184,0.45)";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, y, tileW, tileH);

    // 左上角时间戳标签
    const tag = `#${idx + 1}  ${item.tSec.toFixed(1)}s`;
    ctx.fillStyle = "rgba(239,68,68,0.9)";
    ctx.beginPath();
    ctx.roundRect(x + 6, y + 6, 78, 20, 4);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 11px -apple-system, monospace";
    ctx.fillText(tag, x + 12, y + 16);
  });

  return board.toDataURL("image/png");
}

function startRegionRecording() {
  if (!canvasEl || !state.rec.region) return;
  const { sx, sy, sw, sh } = getRegionPixelRect(state.rec.region);

  recCropCanvas = document.createElement("canvas");
  recCropCanvas.width = sw;
  recCropCanvas.height = sh;
  recCropCtx = recCropCanvas.getContext("2d");
  recCropCtx.drawImage(canvasEl, sx, sy, sw, sh, 0, 0, sw, sh);

  recChunks = [];
  recSampleFrames = [];
  state.rec.mode = "recording";
  state.rec.startTime = Date.now();
  state.rec.elapsedSec = 0;
  state.rec.saved = null;
  state.paused = false;

  // 立即采集第 0.0s 首帧
  captureSampleFrame(0);

  // 启动裁剪视频录制（如支持 MediaRecorder）
  try {
    if (typeof MediaRecorder !== "undefined" && recCropCanvas.captureStream) {
      const stream = recCropCanvas.captureStream(20);
      const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
        ? "video/webm;codecs=vp9"
        : "video/webm";
      recMediaRecorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_800_000 });
      recMediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recChunks.push(e.data);
      };
      recMediaRecorder.start(250);
    }
  } catch {
    recMediaRecorder = null;
  }

  // 20fps 同步裁剪画布给 MediaRecorder
  recDrawTimer = setInterval(() => {
    if (!canvasEl || !recCropCtx || !state.rec.region) return;
    const rect = getRegionPixelRect(state.rec.region);
    recCropCtx.drawImage(canvasEl, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, recCropCanvas.width, recCropCanvas.height);
  }, 50);

  // 每 350ms 采集一帧关键帧供 AI 时序分镜合成
  recSampleTimer = setInterval(() => {
    const tSec = (Date.now() - state.rec.startTime) / 1000;
    captureSampleFrame(tSec);
  }, 350);

  // 更新计时显示（局部更新 DOM 避免整页重绘打断手势）
  recTickTimer = setInterval(() => {
    state.rec.elapsedSec = (Date.now() - state.rec.startTime) / 1000;
    const el = document.getElementById("rec-timer-label");
    if (el) el.textContent = `REC ${formatRecTime(state.rec.elapsedSec)}`;
    const btnTimer = document.getElementById("btn-rec-label");
    if (btnTimer) btnTimer.textContent = formatRecTime(state.rec.elapsedSec);
  }, 250);

  showToast("开始框选录屏：现在可直接操作模拟器复现问题");
  render();
}

async function stopRegionRecording() {
  if (state.rec.mode !== "recording") return;
  clearInterval(recDrawTimer);
  clearInterval(recSampleTimer);
  clearInterval(recTickTimer);
  recDrawTimer = recSampleTimer = recTickTimer = null;

  state.rec.elapsedSec = Math.max(0.2, (Date.now() - state.rec.startTime) / 1000);
  // 补采结束帧
  captureSampleFrame(state.rec.elapsedSec);

  let videoBase64 = "";
  let videoMimeType = "video/webm";
  if (recMediaRecorder && recMediaRecorder.state !== "inactive") {
    await new Promise((resolve) => {
      recMediaRecorder.onstop = resolve;
      try { recMediaRecorder.stop(); } catch { resolve(); }
    });
    if (recChunks.length) {
      const blob = new Blob(recChunks, { type: recMediaRecorder.mimeType || "video/webm" });
      videoMimeType = blob.type || "video/webm";
      // 超过 4MB 时仅保存分镜图避免 RPC 体积过大
      if (blob.size < 4 * 1024 * 1024) {
        const ab = await blob.arrayBuffer();
        const bytes = new Uint8Array(ab);
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        videoBase64 = btoa(bin);
      }
    }
  }
  recMediaRecorder = null;

  const storyboardDataUrl = buildStoryboardDataUrl();
  const m = state.streamMeta;
  const pw = m.pointWidth || 393;
  const ph = m.pointHeight || 852;
  const r = state.rec.region || { x: 0, y: 0, w: 1, h: 1 };
  const regionPt = {
    x: Math.round(r.x * pw),
    y: Math.round(r.y * ph),
    w: Math.round(r.w * pw),
    h: Math.round(r.h * ph),
  };

  showToast("正在生成 AI 时序分镜大图...");
  try {
    const res = await app.callServerTool({
      name: "app_save_recording",
      arguments: {
        storyboardDataUrl,
        videoBase64: videoBase64 || undefined,
        videoMimeType,
        meta: {
          deviceName: m.deviceName || "iOS Simulator",
          durationSec: Number(state.rec.elapsedSec.toFixed(1)),
          frameCount: recSampleFrames.length,
          regionPt,
        },
      },
    });
    state.rec.saved = res?.structuredContent || null;
    state.rec.mode = "done";
    showToast("录屏完成，已生成 AI 时序分镜图");
  } catch (err) {
    state.rec.mode = "idle";
    showToast(`保存录屏失败: ${err?.message || err}`);
  }
  render();
}

function cancelRegionRecording() {
  clearInterval(recDrawTimer);
  clearInterval(recSampleTimer);
  clearInterval(recTickTimer);
  recDrawTimer = recSampleTimer = recTickTimer = null;
  if (recMediaRecorder && recMediaRecorder.state !== "inactive") {
    try { recMediaRecorder.stop(); } catch {}
  }
  recMediaRecorder = null;
  recSampleFrames = [];
  state.rec = { mode: "idle", region: null, startTime: 0, elapsedSec: 0, frameCount: 0, note: "", saved: null };
  render();
}

function buildRecordingMarkdown() {
  const m = state.streamMeta;
  const saved = state.rec.saved;
  const r = saved?.meta?.regionPt;
  const lines = [
    `### iOS Simulator 框选录屏分析`,
    `- **设备**: ${m.deviceName || "iOS Simulator"} (${m.pointWidth || "?"}×${m.pointHeight || "?"} pt @${m.scale || 3}x)`,
    `- **录制时长**: ${state.rec.elapsedSec.toFixed(1)} 秒`,
    r ? `- **框选区域**: (${r.x}, ${r.y}, ${r.w}×${r.h} pt)` : "",
    state.rec.note ? `- **问题描述**: ${state.rec.note}` : "",
    saved?.storyboard?.path ? `- **时序分镜大图**: \`${saved.storyboard.path}\`` : "",
    saved?.videoPath ? `- **原始录屏视频**: \`${saved.videoPath}\`` : "",
  ].filter(Boolean);
  return lines.join("\n");
}

async function attachRecordingToContext() {
  const saved = state.rec.saved;
  if (!saved) return;
  const content = [
    {
      type: "text",
      text: buildRecordingMarkdown(),
      _meta: {
        "com.google.antigravity/ui": {
          label: `iOS 框选录屏 (${state.rec.elapsedSec.toFixed(1)}s)`,
        },
      },
    },
  ];
  if (saved.storyboard?.uri) {
    content.push({
      type: "resource_link",
      uri: saved.storyboard.uri,
      name: `iOS 录屏时序分镜 (${state.rec.elapsedSec.toFixed(1)}s)`,
      mimeType: saved.storyboard.mimeType || "image/png",
    });
  }
  await app.updateModelContext({ content });
  showToast("录屏分镜已附着到输入框上下文");
}

async function sendRecordingToChat() {
  const saved = state.rec.saved;
  if (!saved) return;
  const text =
    buildRecordingMarkdown() +
    `\n\n> 请阅读上面的时序分镜大图（已标注每帧时间戳），帮我分析这段交互中的动效/渲染/卡顿问题并给出修复方案。`;
  await app.sendMessage({
    role: "user",
    content: [{ type: "text", text }],
  });
  showToast("已将录屏分镜发给 AI 分析");
  cancelRegionRecording();
}

// ============================================================================
// 通用动作调用
// ============================================================================

async function runDeviceAction(action, payload = {}) {
  try {
    const res = await app.callServerTool({
      name: "app_device_action",
      arguments: { action, payload },
    });
    return res?.structuredContent;
  } catch (err) {
    showToast(`操作失败: ${err?.message || err}`);
    return null;
  }
}

function showToast(text) {
  state.toastText = text;
  let el = document.getElementById("sim-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "sim-toast";
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.style.display = "block";
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    if (el) el.style.display = "none";
  }, 2400);
}

// ============================================================================
// DOM 渲染
// ============================================================================

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderTopbarStatus() {
  const dot = document.getElementById("sim-status-dot");
  const tel = document.getElementById("sim-telemetry");
  if (dot) {
    dot.className =
      "status-dot " +
      (state.streamMeta.status === "streaming"
        ? "live"
        : state.streamMeta.status === "error"
          ? "err"
          : "warn");
  }
  if (tel) {
    const m = state.streamMeta;
    const dim = m.pointWidth && m.pointHeight ? `${m.pointWidth}×${m.pointHeight}` : "--";
    const mode = state.wsConnected ? "WS" : "RPC";
    const fps = state.paused ? "暂停" : `${m.fps || 0} fps`;
    tel.textContent = `${dim} · ${fps} · ${mode}`;
  }
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;

  const isStreaming = state.streamMeta.status === "streaming";
  const bootedDevices = state.devices.filter((d) => d.state === "Booted");
  const shutdownDevices = state.devices.filter((d) => d.state !== "Booted");
  const activeUDID = state.streamMeta.deviceUDID || (bootedDevices[0]?.udid ?? "");

  const deviceOptions = [
    ...(bootedDevices.length
      ? [
          `<optgroup label="运行中 (${bootedDevices.length})">`,
          ...bootedDevices.map(
            (d) =>
              `<option value="${d.udid}" ${d.udid === activeUDID ? "selected" : ""}>● ${escapeHtml(d.name)} (${escapeHtml(d.osVersion)})</option>`
          ),
          `</optgroup>`,
        ]
      : []),
    ...(shutdownDevices.length
      ? [
          `<optgroup label="点击启动">`,
          ...shutdownDevices.slice(0, 20).map(
            (d) =>
              `<option value="boot:${d.udid}">○ ${escapeHtml(d.name)} (${escapeHtml(d.osVersion)})</option>`
          ),
          `</optgroup>`,
        ]
      : []),
  ].join("");

  root.innerHTML = `
    <div class="app-shell">
      <!-- 顶部控制栏 -->
      <div class="topbar">
        <div class="topbar-left">
          <span id="sim-status-dot" class="status-dot ${isStreaming ? "live" : "warn"}"></span>
          <select id="sim-device-select" class="device-select" title="切换或启动 iOS 模拟器">
            ${deviceOptions || `<option value="">未检测到模拟器</option>`}
          </select>
          <button id="btn-booted-manager" class="booted-badge ${bootedDevices.length > 1 ? "multi" : ""}" title="查看当前已开启的模拟器，支持一键关闭或删除其他设备">
            <span>运行中 ${bootedDevices.length}</span>
          </button>
          <button id="btn-refresh-sim" class="icon-btn" title="刷新连接（画面卡死或断连时点击快速恢复）">
            <svg width="13" height="13" viewBox="0 0 20 20" fill="none"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2M16.2 3.8v2.8h-2.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <span id="sim-telemetry" class="telemetry-pill">
            ${state.streamMeta.pointWidth ? `${state.streamMeta.pointWidth}×${state.streamMeta.pointHeight}` : "--"} · ${state.paused ? "暂停" : `${state.streamMeta.fps || 0} fps`} · ${state.wsConnected ? "WS" : "RPC"}
          </span>
        </div>

        <div class="topbar-right">
          <button id="btn-inspect" class="icon-btn ${state.inspectMode ? "active" : ""}" title="元素审查（主动开启）：悬停自动吸附高亮 UI 控件">
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><rect x="3" y="3" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.5 2"/><path d="M10.5 10.5l6.2 2.4-2.6 1-1 2.6-2.6-6Z" fill="currentColor"/></svg>
            <span class="btn-label">审查</span>
          </button>

          <button id="btn-record" class="icon-btn ${state.rec.mode === "recording" ? "recording" : state.rec.mode !== "idle" ? "active" : ""}" title="随意框选区域录屏，生成时序分镜供 AI 分析">
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="6.5" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="10" r="3" fill="${state.rec.mode === "recording" ? "#ef4444" : "currentColor"}"/></svg>
            <span id="btn-rec-label" class="${state.rec.mode === "recording" ? "" : "btn-label"}">${state.rec.mode === "recording" ? formatRecTime(state.rec.elapsedSec) : "录屏"}</span>
          </button>

          <button id="btn-annotate" class="icon-btn ${state.annotateMode ? "active" : ""}" title="标注与涂鸦（操作切页 V / 框选 R / 画笔 D / 箭头 A / 1-6 色标）">
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M10 3.5a6.5 6.5 0 0 0-5.4 10.1L3.6 16.5l3-.8A6.5 6.5 0 1 0 10 3.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10 7.2v5.6M7.2 10h5.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            <span class="btn-label">标注</span>
            ${
              state.annotations.length +
              state.strokes.length +
              state.archivedPages.reduce((s, p) => s + (p.items?.length || 0) + (p.strokeCount || 0), 0)
                ? `<span class="badge-count">${
                    state.annotations.length +
                    state.strokes.length +
                    state.archivedPages.reduce((s, p) => s + (p.items?.length || 0) + (p.strokeCount || 0), 0)
                  }</span>`
                : ""
            }
          </button>

          <button id="btn-reviews" class="icon-btn ${state.reviewsPopoverOpen ? "active" : ""}" title="跨页面持久化 UI 评审清单">
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M4 5.5h2M9 5.5h7M4 10h2M9 10h7M4 14.5h2M9 14.5h7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
            <span class="btn-label">清单</span>
            ${state.reviews.filter((r) => r.status !== "resolved").length ? `<span class="badge-count">${state.reviews.filter((r) => r.status !== "resolved").length}</span>` : ""}
          </button>

          <span class="topbar-divider"></span>

          <button id="btn-appearance" class="icon-btn" title="切换深色 / 浅色外观">
            ${
              state.appearance === "dark"
                ? `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="3.5" stroke="currentColor" stroke-width="1.6"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`
                : `<svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M15.5 12.2A6 6 0 0 1 7.8 4.5a6.2 6.2 0 1 0 7.7 7.7Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`
            }
          </button>

          <button id="btn-screenshot" class="icon-btn" title="高清截图并可附着到对话">
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M7 5.5h6l1 1.5h2a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 4 7h2l1-1.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="10" cy="11.2" r="2.4" stroke="currentColor" stroke-width="1.5"/></svg>
          </button>

          <button id="btn-toolbox" class="icon-btn ${state.toolboxOpen ? "active" : ""}" title="开发者工具箱（Deep Link、定位、App、状态栏、画质）">
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M4 6h12M4 10h12M4 14h12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="7" cy="6" r="1.5" fill="currentColor"/><circle cx="13" cy="10" r="1.5" fill="currentColor"/><circle cx="9" cy="14" r="1.5" fill="currentColor"/></svg>
          </button>
        </div>
      </div>

      <!-- 标注模式下的 Leaf 风格绘图工具条（框选 R / 画笔 D / 箭头 A / 1-6 语义色标） -->
      ${state.annotateMode ? renderDrawToolbar() : ""}

      <!-- 运行中模拟器管理浮层 -->
      ${state.devicesPopoverOpen ? renderDevicesPopover(bootedDevices, shutdownDevices, activeUDID) : ""}

      <!-- 跨页面持久化 UI 评审清单浮层 -->
      ${state.reviewsPopoverOpen ? renderReviewsPopover() : ""}

      <!-- 中央模拟器舞台 -->
      <div class="stage">
        ${renderStageBody()}
      </div>

      <!-- 主动元素审查状态条 -->
      ${state.inspectMode ? renderInspectTray() : ""}

      <!-- 框选录屏控制条 -->
      ${state.rec.mode !== "idle" ? renderRecordingTray() : ""}

      <!-- 标注与涂鸦汇总栏（含已归档的多页标注） -->
      ${state.annotations.length || state.strokes.length || state.archivedPages.length ? renderAnnotationTray() : ""}

      <!-- 开发者工具箱抽屉 -->
      ${state.toolboxOpen ? renderToolboxDrawer() : ""}

      <!-- 底部硬件按键控制栏 -->
      <div class="bottombar">
        <button class="icon-btn" data-hw="home" title="回到主屏幕 (Home)">
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><rect x="5.5" y="2.8" width="9" height="14.4" rx="2.2" stroke="currentColor" stroke-width="1.4"/><path d="M8.3 14.4h3.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
          <span>主屏</span>
        </button>
        <button class="icon-btn" data-hw="lock" title="锁屏 / 唤醒">锁屏</button>
        <button class="icon-btn" data-hw="side" title="侧边按钮">侧边键</button>
        <button class="icon-btn" data-hw="siri" title="唤起 Siri">Siri</button>
        <button class="icon-btn" data-hw="shake" title="摇一摇（触发 RN/Expo/开发调试菜单）">摇一摇</button>
        <button id="btn-pause" class="icon-btn ${state.paused ? "active" : ""}" title="冻结/恢复当前画面">
          ${state.paused ? "继续画面" : "冻结帧"}
        </button>
      </div>
    </div>
  `;

  bindEvents();
  // 如果已有缓存帧，重绘到新挂载的 canvas 上
  if (canvasEl && canvasCtx && state.lastFrameBitmap) {
    canvasEl.width = state.lastFrameBitmap.width;
    canvasEl.height = state.lastFrameBitmap.height;
    fitCanvasToStage();
    canvasCtx.drawImage(state.lastFrameBitmap, 0, 0);
  }
}

function renderStageBody() {
  const pre = state.preflight;
  if (pre && pre.hints && pre.hints.length > 0 && state.devices.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-title">需要完成本机 Xcode 环境配置</div>
        <div class="hint-list">
          ${pre.hints.map((h) => `<div>• ${escapeHtml(h)}</div>`).join("")}
        </div>
        <button id="btn-retry-preflight" class="icon-btn primary">重新检测</button>
      </div>
    `;
  }

  const hasBooted = state.devices.some((d) => d.state === "Booted") || state.streamMeta.status === "streaming";
  if (!hasBooted) {
    return `
      <div class="empty-state">
        <svg width="56" height="56" viewBox="0 0 20 20" fill="none" style="color:var(--text-tertiary)">
          <rect x="5.25" y="1.75" width="9.5" height="16.5" rx="2.25" stroke="currentColor" stroke-width="1.2"/>
          <path d="M8.5 3.6h3" stroke="currentColor" stroke-width="1" stroke-linecap="round"/>
          <rect x="8.25" y="15.6" width="3.5" height="0.7" rx="0.35" fill="currentColor"/>
        </svg>
        <div class="empty-title">当前没有运行中的 iOS 模拟器</div>
        <div class="empty-desc">无需打开原生 Simulator.app，点击下方按钮即可无头启动并直接在此面板镜像操控。</div>
        <button id="btn-quick-boot" class="icon-btn primary" style="height:32px;padding:0 14px;">
          一键启动首选 iPhone
        </button>
      </div>
    `;
  }

  // 渲染已保存的标注覆盖框
  const annBoxes = state.annotations
    .map((a) => {
      const left = (a.x * 100).toFixed(2);
      const top = (a.y * 100).toFixed(2);
      const width = Math.max(2, a.w * 100).toFixed(2);
      const height = Math.max(2, a.h * 100).toFixed(2);
      return `
        <div class="ann-box" data-ann-id="${a.id}" style="left:${left}%;top:${top}%;width:${width}%;height:${height}%;border-color:${a.color};background:${a.color}22;" title="${escapeHtml(a.comment)}">
          <div class="ann-pin" style="background:${a.color}">${a.index}</div>
        </div>
      `;
    })
    .join("");

  // 渲染正在输入的标注浮窗
  const popover = state.pendingAnn
    ? `
      <div class="ann-popover" style="left:50%;top:50%;transform:translate(-50%,-50%);">
        <div class="ann-popover-header">
          <strong style="color:${state.pendingAnn.color}">标注 #${state.pendingAnn.index}</strong>
          <span>回车确认 · Esc 取消</span>
        </div>
        <textarea id="ann-comment-input" class="ann-textarea" placeholder="描述这里的 UI 问题或修改建议，例如：按钮文字换行了，间距太挤..."></textarea>
        <div class="ann-popover-actions">
          <button id="ann-cancel" class="icon-btn">取消</button>
          <button id="ann-confirm" class="icon-btn primary">添加标注</button>
        </div>
      </div>
    `
    : "";

  // 框选录屏选区框
  const recBox =
    state.rec.region && state.rec.mode !== "idle"
      ? `
      <div class="rec-region-box ${state.rec.mode === "recording" ? "recording" : ""}" style="left:${(state.rec.region.x * 100).toFixed(2)}%;top:${(state.rec.region.y * 100).toFixed(2)}%;width:${(state.rec.region.w * 100).toFixed(2)}%;height:${(state.rec.region.h * 100).toFixed(2)}%;">
        <div id="rec-timer-label" class="rec-badge">
          <span class="rec-dot"></span>
          <span>${state.rec.mode === "recording" ? `REC ${formatRecTime(state.rec.elapsedSec)}` : state.rec.mode === "done" ? "录屏完成" : "已选录屏区域"}</span>
        </div>
      </div>
    `
      : "";

  // 渲染已绘制的自由画笔与指向箭头 SVG 矢量层
  const inkPaths = state.strokes
    .map((st) => {
      if (!st.points || st.points.length < 2) return "";
      if (st.type === "pen") {
        const d = st.points
          .map((p, idx) => `${idx === 0 ? "M" : "L"}${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
          .join(" ");
        return `<path d="${d}" fill="none" stroke="${st.color}" stroke-width="0.9" stroke-linecap="round" stroke-linejoin="round"/>`;
      }
      const p1 = st.points[0];
      const p2 = st.points[st.points.length - 1];
      const x1 = p1.x * 100;
      const y1 = p1.y * 100;
      const x2 = p2.x * 100;
      const y2 = p2.y * 100;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const hl = 3.2;
      const ax1 = x2 - hl * Math.cos(angle - Math.PI / 6);
      const ay1 = y2 - hl * Math.sin(angle - Math.PI / 6);
      const ax2 = x2 - hl * Math.cos(angle + Math.PI / 6);
      const ay2 = y2 - hl * Math.sin(angle + Math.PI / 6);
      return `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${st.color}" stroke-width="0.9" stroke-linecap="round"/><polygon points="${x2.toFixed(2)},${y2.toFixed(2)} ${ax1.toFixed(2)},${ay1.toFixed(2)} ${ax2.toFixed(2)},${ay2.toFixed(2)}" fill="${st.color}"/>`;
    })
    .join("");

  const isDrawingCanvas =
    (state.annotateMode && state.drawTool !== "interact") ||
    state.inspectMode ||
    state.rec.mode === "selecting";

  return `
    <div class="device-frame">
      <div id="sim-screen-wrap" class="screen-wrap" tabindex="0">
        <canvas id="sim-canvas" class="screen-canvas ${isDrawingCanvas ? "annotating" : ""}" width="390" height="844"></canvas>
        <svg id="sim-ink-svg" class="ink-svg" viewBox="0 0 100 100" preserveAspectRatio="none">${inkPaths}</svg>
        <div id="sim-ann-layer" class="annotation-layer">
          ${annBoxes}${recBox}
          <div id="sim-hover-box" class="inspect-hover-box"><div id="sim-hover-tag" class="inspect-hover-tag"></div></div>
        </div>
      </div>
    </div>
    ${popover}
  `;
}

function renderDrawToolbar() {
  const activeCol = SEMANTIC_COLORS[state.activeColorIdx] || SEMANTIC_COLORS[0];
  const dots = SEMANTIC_COLORS.map(
    (c, idx) =>
      `<button class="color-dot ${idx === state.activeColorIdx ? "active" : ""}" data-color-idx="${idx}" style="background:${c.color}" title="按键 ${c.key}：${c.tag}">${c.key}</button>`
  ).join("");
  return `
    <div class="draw-toolbar">
      <div style="display:flex;align-items:center;gap:4px;">
        <button class="pill-btn ${state.drawTool === "interact" ? "active" : ""}" data-draw-tool="interact" title="快捷键 V：保存当前页标记并恢复操作页面，切去下一页继续标">操作页面 (V)</button>
        <button class="pill-btn ${state.drawTool === "box" ? "active" : ""}" data-draw-tool="box" title="快捷键 R">框选 (R)</button>
        <button class="pill-btn ${state.drawTool === "pen" ? "active" : ""}" data-draw-tool="pen" title="快捷键 D">画笔 (D)</button>
        <button class="pill-btn ${state.drawTool === "arrow" ? "active" : ""}" data-draw-tool="arrow" title="快捷键 A">箭头 (A)</button>
      </div>
      <div class="color-swatches">
        ${dots}
        <span style="font-size:10.5px;color:${activeCol.color};font-weight:600;margin-left:3px;">${activeCol.tag}</span>
      </div>
      <div style="display:flex;align-items:center;gap:4px;">
        <button id="btn-ink-undo" class="icon-btn" style="height:24px;font-size:11px;" ${state.strokes.length ? "" : "disabled"} title="撤销上一笔 (⌘Z)">撤销</button>
      </div>
    </div>
  `;
}

function renderReviewsPopover() {
  const openCount = state.reviews.filter((r) => r.status !== "resolved").length;
  const cards = state.reviews.length
    ? state.reviews
        .map((r) => {
          const isResolved = r.status === "resolved";
          const summary = (r.items || []).map((it) => `#${it.index} ${it.comment}`).join("；") || (r.strokeCount ? `${r.strokeCount} 处手绘指引` : "UI 标注");
          return `
            <div class="review-card ${isResolved ? "resolved" : ""}">
              <div class="review-card-head">
                <span style="font-weight:600;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.title)}</span>
                <span class="review-tag ${isResolved ? "resolved" : "open"}">${isResolved ? "已修复" : "待修复"}</span>
              </div>
              <div style="font-size:11px;color:var(--text-secondary);line-height:1.4;">${escapeHtml(summary)}</div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <span style="font-size:10px;color:var(--text-tertiary);">${escapeHtml(r.deviceName || "")} · ${(r.items || []).length} 标注 / ${r.strokeCount || 0} 涂鸦</span>
                <div style="display:flex;gap:4px;">
                  <button class="pill-btn" style="height:22px;font-size:10.5px;" data-rev-toggle="${r.id}">${isResolved ? "重新打开" : "标为已修"}</button>
                  <button class="danger-btn" style="height:22px;font-size:10.5px;" data-rev-del="${r.id}">删除</button>
                </div>
              </div>
            </div>
          `;
        })
        .join("")
    : `<div style="color:var(--text-tertiary);font-size:11.5px;padding:12px 4px;text-align:center;">暂无评审记录。在标注模式下点击「加入评审单」，即可跨多个页面收集 UI 问题后一键发给 AI。</div>`;

  return `
    <div class="reviews-popover">
      <div class="devices-popover-head">
        <strong>跨页面 UI 评审清单（${openCount} 待修复）</strong>
        <button id="btn-close-reviews-pop" class="icon-btn" style="height:22px;min-width:22px;">×</button>
      </div>
      ${
        openCount > 0
          ? `<div style="display:flex;gap:6px;">
               ${state.canUpdateContext ? `<button id="btn-rev-attach-open" class="pill-btn" style="flex:1;">附着待修复项</button>` : ""}
               ${state.canMessage ? `<button id="btn-rev-send-open" class="icon-btn primary" style="flex:1;height:26px;">打包发给 AI (${openCount})</button>` : ""}
             </div>`
          : ""
      }
      <div style="display:flex;flex-direction:column;gap:6px;">${cards}</div>
      ${
        state.reviews.some((r) => r.status === "resolved")
          ? `<button id="btn-rev-clear-resolved" class="icon-btn" style="font-size:11px;align-self:flex-end;">清理已修复项</button>`
          : ""
      }
    </div>
  `;
}

function renderInspectTray() {
  const count = state.uiElements.length;
  const info = state.inspectLoading
    ? "正在扫描当前界面 UI 元素..."
    : `元素审查已开启（识别到 ${count} 个控件）· 移动鼠标悬停高亮，单击选中标注`;
  return `
    <div class="inspect-tray">
      <span id="inspect-status-text" style="color:var(--text-primary);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${info}</span>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        <button id="btn-inspect-rescan" class="pill-btn" ${state.inspectLoading ? "disabled" : ""}>重新扫描</button>
        <button id="btn-inspect-exit" class="icon-btn">退出审查</button>
      </div>
    </div>
  `;
}

function renderDevicesPopover(bootedDevices, shutdownDevices, activeUDID) {
  const bootedRows = bootedDevices.length
    ? bootedDevices
        .map((d) => {
          const isCurrent = d.udid === activeUDID;
          const isConfirm = state.confirmDeleteUdid === d.udid;
          return `
            <div class="device-row">
              <div class="device-row-info">
                <span class="device-row-name">● ${escapeHtml(d.name)} ${isCurrent ? '<span style="color:#4ade80;font-size:10px;">(当前)</span>' : ""}</span>
                <span class="device-row-sub">${escapeHtml(d.osVersion)} · ${d.udid.slice(0, 8)}</span>
              </div>
              <div style="display:flex;gap:4px;flex-shrink:0;">
                ${!isCurrent ? `<button class="pill-btn" data-dev-switch="${d.udid}">切换</button>` : ""}
                <button class="pill-btn" data-dev-shutdown="${d.udid}">关闭</button>
                <button class="danger-btn" data-dev-delete="${d.udid}">${isConfirm ? "确认删除?" : "删除"}</button>
              </div>
            </div>
          `;
        })
        .join("")
    : `<div style="color:var(--text-tertiary);font-size:11px;padding:4px 0;">当前没有正在运行的模拟器</div>`;

  const otherRows = shutdownDevices
    .slice(0, 12)
    .map((d) => {
      const isConfirm = state.confirmDeleteUdid === d.udid;
      return `
        <div class="device-row" style="opacity:0.85;">
          <div class="device-row-info">
            <span class="device-row-name">○ ${escapeHtml(d.name)}</span>
            <span class="device-row-sub">${escapeHtml(d.osVersion)} · 已关机</span>
          </div>
          <div style="display:flex;gap:4px;flex-shrink:0;">
            <button class="pill-btn" data-dev-boot="${d.udid}">启动</button>
            <button class="danger-btn" data-dev-delete="${d.udid}">${isConfirm ? "确认删除?" : "删除"}</button>
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="devices-popover">
      <div class="devices-popover-head">
        <strong>已开启 ${bootedDevices.length} 台模拟器</strong>
        <div style="display:flex;gap:5px;">
          ${bootedDevices.length > 1 ? `<button id="btn-shutdown-others" class="danger-btn">关闭其他 (${bootedDevices.length - 1})</button>` : ""}
          <button id="btn-close-devices-pop" class="icon-btn" style="height:22px;min-width:22px;">×</button>
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:5px;">${bootedRows}</div>

      <div style="display:flex;gap:6px;padding-top:4px;border-top:1px solid var(--border-secondary);">
        <button id="btn-soft-refresh" class="pill-btn" style="flex:1;">刷新画面流</button>
        <button id="btn-hard-reboot" class="danger-btn" style="flex:1;" title="如果当前模拟器完全卡死/黑屏，强制关机并重新启动">强制重启假死设备</button>
      </div>

      ${
        otherRows
          ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">其他已安装设备（支持启动或删除）</div>
             <div style="display:flex;flex-direction:column;gap:4px;">${otherRows}</div>`
          : ""
      }
    </div>
  `;
}

function renderRecordingTray() {
  const mode = state.rec.mode;
  if (mode === "selecting") {
    return `
      <div class="rec-tray">
        <span style="color:var(--text-secondary);">在模拟器画面上拖拽框选要录制的区域</span>
        <div style="display:flex;gap:6px;">
          <button id="btn-rec-full" class="pill-btn">全屏录制</button>
          <button id="btn-rec-cancel" class="icon-btn">取消</button>
        </div>
      </div>
    `;
  }
  if (mode === "ready") {
    return `
      <div class="rec-tray">
        <span style="color:var(--text-secondary);">已框选区域，录制期间可正常操作 App</span>
        <div style="display:flex;gap:6px;">
          <button id="btn-rec-start" class="icon-btn primary">开始录制</button>
          <button id="btn-rec-reselect" class="pill-btn">重选区域</button>
          <button id="btn-rec-cancel" class="icon-btn">取消</button>
        </div>
      </div>
    `;
  }
  if (mode === "recording") {
    return `
      <div class="rec-tray">
        <span style="color:#f87171;font-weight:600;">● 正在录制选区（请直接点击/滑动模拟器复现问题）</span>
        <div style="display:flex;gap:6px;">
          <button id="btn-rec-stop" class="danger-btn" style="height:28px;padding:0 12px;font-weight:600;">停止录制</button>
          <button id="btn-rec-cancel" class="icon-btn">放弃</button>
        </div>
      </div>
    `;
  }
  // mode === "done"
  return `
    <div class="rec-tray">
      <input id="input-rec-note" class="text-input" value="${escapeHtml(state.rec.note)}" placeholder="补充说明你想让 AI 分析的问题（可选），如：动画卡顿/弹窗闪烁..." />
      <div style="display:flex;gap:6px;flex-shrink:0;">
        ${state.canUpdateContext ? `<button id="btn-rec-attach" class="icon-btn">附着给 AI</button>` : ""}
        ${state.canMessage ? `<button id="btn-rec-send" class="icon-btn primary">发给 AI 分析</button>` : ""}
        <button id="btn-rec-reselect" class="pill-btn">重录</button>
        <button id="btn-rec-cancel" class="icon-btn">关闭</button>
      </div>
    </div>
  `;
}

function renderAnnotationTray() {
  const archivedChips = state.archivedPages
    .map(
      (p) => `
      <div class="ann-chip" style="border-color:rgba(56,189,248,0.45)">
        <span style="color:#38bdf8;font-weight:700">第${p.pageIndex}页</span>
        <span class="ann-chip-text">${(p.items || []).length}标注${p.strokeCount ? `/${p.strokeCount}涂鸦` : ""}</span>
        <button class="ann-chip-del" data-del-page="${p.pageIndex}" title="移除该页">×</button>
      </div>
    `
    )
    .join("");

  const chips = state.annotations
    .map(
      (a) => `
      <div class="ann-chip" style="border-color:${a.color}66">
        <span style="color:${a.color};font-weight:700">#${a.index}</span>
        <span class="ann-chip-text" title="${escapeHtml(a.comment)}">${escapeHtml(a.comment)}</span>
        <button class="ann-chip-del" data-del-ann="${a.id}" title="删除">×</button>
      </div>
    `
    )
    .join("");

  const strokeChip = state.strokes.length
    ? `<div class="ann-chip" style="border-color:rgba(239,68,68,0.45)"><span style="color:#f87171;font-weight:700">涂鸦</span><span class="ann-chip-text">${state.strokes.length} 笔</span></div>`
    : "";

  const canContinuePage = state.annotateMode && state.drawTool !== "interact";

  return `
    <div class="ann-tray">
      <div class="ann-chips">${archivedChips}${strokeChip}${chips}</div>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        ${canContinuePage ? `<button id="btn-ann-next-page" class="pill-btn" title="保存本页标注并恢复页面操作，切到下一页继续标">切页继续标</button>` : ""}
        <button id="btn-ann-save-review" class="pill-btn" title="保存到跨页面评审清单">加入评审单</button>
        ${state.canUpdateContext ? `<button id="btn-ann-attach" class="icon-btn" title="附着为下一条消息的上下文胶囊">附着上下文</button>` : ""}
        ${state.canMessage ? `<button id="btn-ann-send" class="icon-btn primary" title="将全部页面标注直接发送给 AI 修复">发给 AI 修复</button>` : ""}
        ${!state.canMessage ? `<button id="btn-ann-copy" class="icon-btn primary">复制标注</button>` : ""}
        <button id="btn-ann-clear" class="icon-btn" title="清空全部标注与涂鸦">清空</button>
      </div>
    </div>
  `;
}

function renderToolboxDrawer() {
  const locBtns = LOCATION_PRESETS.map(
    (p) => `<button class="pill-btn" data-loc="${p.lat},${p.lon}">${p.name}</button>`
  ).join("");

  const appItems = state.apps.length
    ? state.apps
        .map(
          (a) => `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:3px 0;">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(a.bundleId)}">${escapeHtml(a.name)}</span>
          <div style="display:flex;gap:4px;flex-shrink:0;">
            <button class="pill-btn" data-app-launch="${escapeHtml(a.bundleId)}">启动</button>
            <button class="pill-btn" data-app-kill="${escapeHtml(a.bundleId)}">终止</button>
          </div>
        </div>
      `
        )
        .join("")
    : `<div style="color:var(--text-tertiary);font-size:11px;">点击右侧刷新查看已安装的第三方 App</div>`;

  return `
    <div class="toolbox-drawer">
      <div class="toolbox-section">
        <div class="toolbox-title">Deep Link / URL 跳转</div>
        <div class="toolbox-row">
          <input id="input-deeplink" class="text-input" placeholder="输入 myapp://... 或 https://..." />
          <button id="btn-open-url" class="pill-btn">打开</button>
        </div>
      </div>

      <div class="toolbox-section">
        <div class="toolbox-title">文本输入 / 剪贴板同步</div>
        <div class="toolbox-row">
          <input id="input-text" class="text-input" placeholder="输入中英文文本并键入到模拟器..." />
          <button id="btn-type-text" class="pill-btn">键入</button>
          <button id="btn-pbcopy" class="pill-btn" title="仅写入模拟器剪贴板">复制进设备</button>
        </div>
      </div>

      <div class="toolbox-section">
        <div class="toolbox-title">
          <span>快捷工具</span>
        </div>
        <div class="toolbox-row">
          <button id="btn-statusbar" class="pill-btn ${state.statusBarDemo ? "active" : ""}">9:41 完美状态栏</button>
          <button class="pill-btn" data-stream-preset="smooth">流畅 (30fps)</button>
          <button class="pill-btn" data-stream-preset="balanced">均衡 (45fps)</button>
          <button class="pill-btn" data-stream-preset="hd">超清 (60fps)</button>
        </div>
      </div>

      <div class="toolbox-section">
        <div class="toolbox-title">
          <span>模拟 GPS 定位</span>
          <button id="btn-clear-loc" class="icon-btn" style="height:20px;font-size:11px;">重置定位</button>
        </div>
        <div class="toolbox-row">${locBtns}</div>
      </div>

      <div class="toolbox-section">
        <div class="toolbox-title">
          <span>已安装第三方 App</span>
          <button id="btn-refresh-apps" class="icon-btn" style="height:20px;font-size:11px;">刷新列表</button>
        </div>
        <div>${appItems}</div>
      </div>
    </div>
  `;
}

// ============================================================================
// 事件绑定
// ============================================================================

function bindEvents() {
  canvasEl = document.getElementById("sim-canvas");
  canvasCtx = canvasEl ? canvasEl.getContext("2d") : null;
  screenWrapEl = document.getElementById("sim-screen-wrap");

  // 设备切换/启动
  const devSelect = document.getElementById("sim-device-select");
  if (devSelect) {
    devSelect.onchange = async () => {
      const val = devSelect.value;
      if (!val) return;
      const isBoot = val.startsWith("boot:");
      const udid = isBoot ? val.slice(5) : val;
      showToast(isBoot ? "正在启动模拟器..." : "正在切换模拟器...");
      const res = await app.callServerTool({
        name: "app_select_device",
        arguments: { udid, boot: isBoot },
      });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
    };
  }

  // 一键启动
  const quickBoot = document.getElementById("btn-quick-boot");
  if (quickBoot) {
    quickBoot.onclick = async () => {
      quickBoot.disabled = true;
      quickBoot.textContent = "正在启动...";
      const res = await app.callServerTool({
        name: "app_select_device",
        arguments: { boot: true },
      });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
    };
  }

  const retryBtn = document.getElementById("btn-retry-preflight");
  if (retryBtn) retryBtn.onclick = () => refreshState();

  // 跨页面评审清单浮层开关与操作
  const revBtn = document.getElementById("btn-reviews");
  if (revBtn) {
    revBtn.onclick = async () => {
      state.reviewsPopoverOpen = !state.reviewsPopoverOpen;
      state.devicesPopoverOpen = false;
      render();
      if (state.reviewsPopoverOpen) {
        const res = await app.callServerTool({ name: "app_review_manage", arguments: { action: "list" } }).catch(() => null);
        if (res?.structuredContent?.reviews) {
          state.reviews = res.structuredContent.reviews;
          render();
        }
      }
    };
  }
  const closeRevPop = document.getElementById("btn-close-reviews-pop");
  if (closeRevPop) closeRevPop.onclick = () => { state.reviewsPopoverOpen = false; render(); };

  const revAttachOpen = document.getElementById("btn-rev-attach-open");
  if (revAttachOpen) revAttachOpen.onclick = () => sendOpenReviewsToAI(true);
  const revSendOpen = document.getElementById("btn-rev-send-open");
  if (revSendOpen) revSendOpen.onclick = () => sendOpenReviewsToAI(false);

  const revClearResolved = document.getElementById("btn-rev-clear-resolved");
  if (revClearResolved) {
    revClearResolved.onclick = async () => {
      const res = await app.callServerTool({ name: "app_review_manage", arguments: { action: "clear_resolved" } });
      if (res?.structuredContent?.reviews) state.reviews = res.structuredContent.reviews;
      render();
    };
  }
  document.querySelectorAll("[data-rev-toggle]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-rev-toggle");
      const res = await app.callServerTool({ name: "app_review_manage", arguments: { action: "toggle", id } });
      if (res?.structuredContent?.reviews) state.reviews = res.structuredContent.reviews;
      render();
    };
  });
  document.querySelectorAll("[data-rev-del]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-rev-del");
      const res = await app.callServerTool({ name: "app_review_manage", arguments: { action: "delete", id } });
      if (res?.structuredContent?.reviews) state.reviews = res.structuredContent.reviews;
      render();
    };
  });

  // Leaf 风格绘图工具条按钮
  document.querySelectorAll("[data-draw-tool]").forEach((btn) => {
    btn.onclick = () => {
      switchAnnotateTool(btn.getAttribute("data-draw-tool") || "box");
    };
  });
  document.querySelectorAll("[data-color-idx]").forEach((btn) => {
    btn.onclick = () => {
      state.activeColorIdx = Number(btn.getAttribute("data-color-idx")) || 0;
      render();
    };
  });
  const undoInkBtn = document.getElementById("btn-ink-undo");
  if (undoInkBtn) {
    undoInkBtn.onclick = () => {
      if (state.strokes.length) {
        state.strokes.pop();
        render();
      }
    };
  }

  // 运行中模拟器管理浮层开关
  const bootedMgrBtn = document.getElementById("btn-booted-manager");
  if (bootedMgrBtn) {
    bootedMgrBtn.onclick = async () => {
      state.devicesPopoverOpen = !state.devicesPopoverOpen;
      state.confirmDeleteUdid = "";
      render();
      if (state.devicesPopoverOpen) await refreshState();
    };
  }
  const closeDevPop = document.getElementById("btn-close-devices-pop");
  if (closeDevPop) {
    closeDevPop.onclick = () => {
      state.devicesPopoverOpen = false;
      state.confirmDeleteUdid = "";
      render();
    };
  }

  // 顶栏刷新按钮（快速恢复画面与输入连接）
  const refreshSimBtn = document.getElementById("btn-refresh-sim");
  const softRefreshBtn = document.getElementById("btn-soft-refresh");
  const doRefresh = async (hardReboot = false) => {
    showToast(hardReboot ? "正在强制重启假死的模拟器..." : "正在刷新模拟器画面与输入连接...");
    wsRetryCount = 0;
    try {
      const res = await app.callServerTool({
        name: "app_refresh",
        arguments: { hardReboot },
      });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
      connectWebSocket();
      showToast(hardReboot ? "模拟器已重启恢复" : "已刷新连接");
    } catch (err) {
      showToast(`刷新失败: ${err?.message || err}`);
    }
  };
  if (refreshSimBtn) refreshSimBtn.onclick = () => doRefresh(false);
  if (softRefreshBtn) softRefreshBtn.onclick = () => { state.devicesPopoverOpen = false; doRefresh(false); };

  const hardRebootBtn = document.getElementById("btn-hard-reboot");
  if (hardRebootBtn) hardRebootBtn.onclick = () => { state.devicesPopoverOpen = false; doRefresh(true); };

  // 一键关闭其他模拟器
  const shutdownOthersBtn = document.getElementById("btn-shutdown-others");
  if (shutdownOthersBtn) {
    shutdownOthersBtn.onclick = async () => {
      showToast("正在关闭其他运行中的模拟器...");
      const res = await app.callServerTool({ name: "app_shutdown_others", arguments: {} });
      if (res?.structuredContent) {
        applySnapshot(res.structuredContent);
        showToast(`已关闭 ${res.structuredContent.closedCount || 0} 台其他模拟器`);
      }
    };
  }

  // 浮层内单台设备操作：切换 / 启动 / 关闭 / 删除（二次确认）
  document.querySelectorAll("[data-dev-switch]").forEach((btn) => {
    btn.onclick = async () => {
      const udid = btn.getAttribute("data-dev-switch");
      state.devicesPopoverOpen = false;
      const res = await app.callServerTool({ name: "app_select_device", arguments: { udid, boot: false } });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
    };
  });
  document.querySelectorAll("[data-dev-boot]").forEach((btn) => {
    btn.onclick = async () => {
      const udid = btn.getAttribute("data-dev-boot");
      showToast("正在启动模拟器...");
      const res = await app.callServerTool({ name: "app_select_device", arguments: { udid, boot: true } });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
    };
  });
  document.querySelectorAll("[data-dev-shutdown]").forEach((btn) => {
    btn.onclick = async () => {
      const udid = btn.getAttribute("data-dev-shutdown");
      showToast("正在关闭模拟器...");
      const res = await app.callServerTool({ name: "app_shutdown_device", arguments: { udid } });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
    };
  });
  document.querySelectorAll("[data-dev-delete]").forEach((btn) => {
    btn.onclick = async () => {
      const udid = btn.getAttribute("data-dev-delete");
      if (state.confirmDeleteUdid !== udid) {
        state.confirmDeleteUdid = udid;
        render();
        return;
      }
      state.confirmDeleteUdid = "";
      showToast("正在彻底删除模拟器...");
      const res = await app.callServerTool({ name: "app_delete_device", arguments: { udid } });
      if (res?.structuredContent) {
        applySnapshot(res.structuredContent);
        showToast("已删除该模拟器");
      }
    };
  });

  // 主动元素审查模式开关（默认关闭，点击才扫描）
  const runElementScan = async () => {
    state.inspectLoading = true;
    state.hoveredElement = null;
    render();
    try {
      const res = await app.callServerTool({ name: "app_inspect_elements", arguments: {} });
      state.uiElements = res?.structuredContent?.elements || [];
      showToast(`已识别 ${state.uiElements.length} 个 UI 元素，悬停即可高亮选中`);
    } catch (err) {
      showToast(`扫描元素失败: ${err?.message || err}`);
    } finally {
      state.inspectLoading = false;
      render();
    }
  };

  const inspectBtn = document.getElementById("btn-inspect");
  if (inspectBtn) {
    inspectBtn.onclick = async () => {
      if (state.inspectMode) {
        state.inspectMode = false;
        state.hoveredElement = null;
        state.paused = false;
        render();
        return;
      }
      state.annotateMode = false;
      if (state.rec.mode !== "idle") cancelRegionRecording();
      state.inspectMode = true;
      state.paused = true; // 冻结当前画面确保元素框与画面完全对齐
      await runElementScan();
    };
  }
  const inspectRescanBtn = document.getElementById("btn-inspect-rescan");
  if (inspectRescanBtn) {
    inspectRescanBtn.onclick = async () => {
      state.paused = false;
      await new Promise((r) => setTimeout(r, 120));
      state.paused = true;
      await runElementScan();
    };
  }
  const inspectExitBtn = document.getElementById("btn-inspect-exit");
  if (inspectExitBtn) {
    inspectExitBtn.onclick = () => {
      state.inspectMode = false;
      state.hoveredElement = null;
      state.paused = false;
      render();
    };
  }

  // 框选录屏按钮与控制条
  const recBtn = document.getElementById("btn-record");
  if (recBtn) {
    recBtn.onclick = () => {
      if (state.rec.mode === "recording") {
        stopRegionRecording();
        return;
      }
      if (state.rec.mode !== "idle") {
        cancelRegionRecording();
        return;
      }
      state.annotateMode = false;
      state.paused = false;
      state.rec = { mode: "selecting", region: null, startTime: 0, elapsedSec: 0, frameCount: 0, note: "", saved: null };
      showToast("请在画面上拖拽框选要录制的区域");
      render();
    };
  }
  const recFullBtn = document.getElementById("btn-rec-full");
  if (recFullBtn) {
    recFullBtn.onclick = () => {
      state.rec.region = { x: 0, y: 0, w: 1, h: 1 };
      startRegionRecording();
    };
  }
  const recStartBtn = document.getElementById("btn-rec-start");
  if (recStartBtn) recStartBtn.onclick = () => startRegionRecording();
  const recStopBtn = document.getElementById("btn-rec-stop");
  if (recStopBtn) recStopBtn.onclick = () => stopRegionRecording();
  const recReselectBtn = document.getElementById("btn-rec-reselect");
  if (recReselectBtn) {
    recReselectBtn.onclick = () => {
      state.rec = { mode: "selecting", region: null, startTime: 0, elapsedSec: 0, frameCount: 0, note: "", saved: null };
      render();
    };
  }
  const recCancelBtn = document.getElementById("btn-rec-cancel");
  if (recCancelBtn) recCancelBtn.onclick = () => cancelRegionRecording();
  const recNoteInput = document.getElementById("input-rec-note");
  if (recNoteInput) {
    recNoteInput.oninput = () => {
      state.rec.note = recNoteInput.value;
    };
  }
  const recAttachBtn = document.getElementById("btn-rec-attach");
  if (recAttachBtn) recAttachBtn.onclick = () => attachRecordingToContext();
  const recSendBtn = document.getElementById("btn-rec-send");
  if (recSendBtn) recSendBtn.onclick = () => sendRecordingToChat();

  // 标注模式切换
  const annBtn = document.getElementById("btn-annotate");
  if (annBtn) {
    annBtn.onclick = () => {
      state.annotateMode = !state.annotateMode;
      // 进入标注模式自动冻结帧方便精准框选，退出恢复实时流
      state.paused = state.annotateMode;
      state.pendingAnn = null;
      if (state.annotateMode) showToast("标注模式：点击或拖拽框选 UI 元素");
      render();
    };
  }

  // 深浅色切换
  const appBtn = document.getElementById("btn-appearance");
  if (appBtn) {
    appBtn.onclick = async () => {
      const next = state.appearance === "dark" ? "light" : "dark";
      const res = await runDeviceAction("appearance", { mode: next });
      if (res?.ok) {
        state.appearance = next;
        showToast(`已切换为${next === "dark" ? "深色" : "浅色"}模式`);
        render();
      }
    };
  }

  // 截图按钮
  const shotBtn = document.getElementById("btn-screenshot");
  if (shotBtn) {
    shotBtn.onclick = async () => {
      showToast("正在截取高清画面...");
      const res = await runDeviceAction("screenshot");
      if (res?.ok) {
        if (state.canUpdateContext && res.uri) {
          await app.updateModelContext({
            content: [
              {
                type: "resource_link",
                uri: res.uri,
                name: `iOS 截图 (${res.deviceName || "Simulator"})`,
                mimeType: "image/png",
              },
            ],
          }).catch(() => {});
          showToast("高清截图已保存并附着到输入框上下文");
        } else {
          showToast(`截图已保存: ${res.path}`);
        }
      }
    };
  }

  // 工具箱开关
  const tbBtn = document.getElementById("btn-toolbox");
  if (tbBtn) {
    tbBtn.onclick = async () => {
      state.toolboxOpen = !state.toolboxOpen;
      render();
      fitCanvasToStage();
      if (state.toolboxOpen && state.apps.length === 0) {
        const res = await runDeviceAction("list_apps");
        if (res?.apps) {
          state.apps = res.apps;
          render();
          fitCanvasToStage();
        }
      }
    };
  }

  // 冻结帧切换
  const pauseBtn = document.getElementById("btn-pause");
  if (pauseBtn) {
    pauseBtn.onclick = () => {
      state.paused = !state.paused;
      render();
    };
  }

  // 底部硬件键
  document.querySelectorAll("[data-hw]").forEach((btn) => {
    btn.onclick = async () => {
      const hw = btn.getAttribute("data-hw");
      if (hw === "shake") {
        await runDeviceAction("shake");
        showToast("已触发摇一摇");
      } else {
        sendInputEvent({ type: "button-tap", name: hw });
      }
    };
  });

  // Canvas 交互：触控转发 OR 标注框选
  if (canvasEl) {
    let dragStart = null;
    let draftEl = null;

    // 悬停命中：找到包含鼠标坐标且面积最小的 UI 元素（最贴合内部子控件）
    const hitTestElement = (pt) => {
      let best = null;
      let bestArea = Infinity;
      for (const el of state.uiElements) {
        if (
          pt.x >= el.boxX &&
          pt.x <= el.boxX + el.boxW &&
          pt.y >= el.boxY &&
          pt.y <= el.boxY + el.boxH
        ) {
          const area = el.boxW * el.boxH;
          if (area < bestArea) {
            bestArea = area;
            best = el;
          }
        }
      }
      return best;
    };

    const updateHoverOverlay = (el) => {
      state.hoveredElement = el;
      const box = document.getElementById("sim-hover-box");
      const tag = document.getElementById("sim-hover-tag");
      const statusEl = document.getElementById("inspect-status-text");
      if (!box || !tag) return;
      if (!el) {
        box.style.display = "none";
        return;
      }
      const pw = state.streamMeta.pointWidth || 393;
      const ph = state.streamMeta.pointHeight || 852;
      const wPt = Math.round(el.boxW * pw);
      const hPt = Math.round(el.boxH * ph);
      box.style.display = "block";
      box.style.left = `${(el.boxX * 100).toFixed(2)}%`;
      box.style.top = `${(el.boxY * 100).toFixed(2)}%`;
      box.style.width = `${(el.boxW * 100).toFixed(2)}%`;
      box.style.height = `${(el.boxH * 100).toFixed(2)}%`;
      const label = `${el.role || "Element"} ${el.ref} · ${wPt}×${hPt}pt`;
      tag.textContent = label;
      if (statusEl) statusEl.textContent = `当前悬停：${label}`;
    };

    canvasEl.onpointerleave = () => {
      if (state.inspectMode) updateHoverOverlay(null);
    };

    canvasEl.onpointerdown = (e) => {
      if (e.button !== 0) return;
      screenWrapEl?.focus();
      const pt = getNormalizedPoint(e.clientX, e.clientY);

      if (state.inspectMode) {
        const hit = hitTestElement(pt);
        if (hit) {
          const nextIndex = state.annotations.length + 1;
          state.pendingAnn = {
            id: `ann-${Date.now()}`,
            index: nextIndex,
            x: hit.boxX,
            y: hit.boxY,
            w: hit.boxW,
            h: hit.boxH,
            role: hit.role || "Element",
            ref: hit.ref || "",
            color: ANN_COLORS[(nextIndex - 1) % ANN_COLORS.length],
            comment: "",
          };
          render();
          setTimeout(() => document.getElementById("ann-comment-input")?.focus(), 20);
          return;
        }
        // 未命中已知控件时允许直接拖拽自由框选
        dragStart = pt;
        canvasEl.setPointerCapture(e.pointerId);
        const layer = document.getElementById("sim-ann-layer");
        if (layer) {
          draftEl = document.createElement("div");
          draftEl.className = "ann-draft-box";
          draftEl.style.left = `${pt.x * 100}%`;
          draftEl.style.top = `${pt.y * 100}%`;
          draftEl.style.width = "0%";
          draftEl.style.height = "0%";
          layer.appendChild(draftEl);
        }
        return;
      }

      const isAnnotateDrawing = state.annotateMode && state.drawTool !== "interact";

      if (isAnnotateDrawing && (state.drawTool === "pen" || state.drawTool === "arrow")) {
        const col = SEMANTIC_COLORS[state.activeColorIdx] || SEMANTIC_COLORS[0];
        const stroke = {
          id: `st-${Date.now()}`,
          type: state.drawTool,
          color: col.color,
          tag: col.tag,
          points: [pt],
        };
        state.strokes.push(stroke);
        dragStart = stroke; // 复用变量持有当前绘制中的涂鸦
        canvasEl.setPointerCapture(e.pointerId);
        return;
      }

      if (isAnnotateDrawing || state.rec.mode === "selecting") {
        dragStart = pt;
        canvasEl.setPointerCapture(e.pointerId);
        const layer = document.getElementById("sim-ann-layer");
        if (layer) {
          draftEl = document.createElement("div");
          draftEl.className = state.rec.mode === "selecting" ? "rec-region-box" : "ann-draft-box";
          draftEl.style.left = `${pt.x * 100}%`;
          draftEl.style.top = `${pt.y * 100}%`;
          draftEl.style.width = "0%";
          draftEl.style.height = "0%";
          layer.appendChild(draftEl);
        }
        return;
      }

      pointerDown = true;
      canvasEl.setPointerCapture(e.pointerId);
      spawnRipple(e.clientX, e.clientY);
      sendInputEvent({ type: "touch", phase: "down", x: pt.x, y: pt.y });
    };

    canvasEl.onpointermove = (e) => {
      const pt = getNormalizedPoint(e.clientX, e.clientY);
      if (state.inspectMode && !dragStart) {
        updateHoverOverlay(hitTestElement(pt));
        return;
      }
      const isAnnotateDrawingMove = state.annotateMode && state.drawTool !== "interact";
      if (isAnnotateDrawingMove && dragStart && dragStart.points) {
        if (dragStart.type === "pen") {
          dragStart.points.push(pt);
        } else {
          dragStart.points = [dragStart.points[0], pt];
        }
        // 局部增量更新 SVG 矢量层，60fps 零卡顿
        const svg = document.getElementById("sim-ink-svg");
        if (svg) {
          let el = svg.querySelector(`[data-live-stroke="${dragStart.id}"]`);
          if (dragStart.type === "pen") {
            if (!el) {
              el = document.createElementNS("http://www.w3.org/2000/svg", "path");
              el.setAttribute("data-live-stroke", dragStart.id);
              el.setAttribute("fill", "none");
              el.setAttribute("stroke", dragStart.color);
              el.setAttribute("stroke-width", "0.9");
              el.setAttribute("stroke-linecap", "round");
              el.setAttribute("stroke-linejoin", "round");
              svg.appendChild(el);
            }
            const d = dragStart.points
              .map((p, i) => `${i === 0 ? "M" : "L"}${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
              .join(" ");
            el.setAttribute("d", d);
          } else {
            if (!el) {
              el = document.createElementNS("http://www.w3.org/2000/svg", "line");
              el.setAttribute("data-live-stroke", dragStart.id);
              el.setAttribute("stroke", dragStart.color);
              el.setAttribute("stroke-width", "0.9");
              el.setAttribute("stroke-linecap", "round");
              svg.appendChild(el);
            }
            el.setAttribute("x1", (dragStart.points[0].x * 100).toFixed(2));
            el.setAttribute("y1", (dragStart.points[0].y * 100).toFixed(2));
            el.setAttribute("x2", (pt.x * 100).toFixed(2));
            el.setAttribute("y2", (pt.y * 100).toFixed(2));
          }
        }
        return;
      }
      if ((state.annotateMode || state.inspectMode || state.rec.mode === "selecting") && dragStart && draftEl) {
        const x = Math.min(dragStart.x, pt.x);
        const y = Math.min(dragStart.y, pt.y);
        const w = Math.abs(pt.x - dragStart.x);
        const h = Math.abs(pt.y - dragStart.y);
        draftEl.style.left = `${x * 100}%`;
        draftEl.style.top = `${y * 100}%`;
        draftEl.style.width = `${w * 100}%`;
        draftEl.style.height = `${h * 100}%`;
        return;
      }
      if (!pointerDown) return;
      sendInputEvent({ type: "touch", phase: "move", x: pt.x, y: pt.y });
    };

    const finishPointer = (e) => {
      const pt = getNormalizedPoint(e.clientX, e.clientY);
      if (state.rec.mode === "selecting" && dragStart) {
        if (draftEl) draftEl.remove();
        draftEl = null;
        const x = Math.min(dragStart.x, pt.x);
        const y = Math.min(dragStart.y, pt.y);
        const w = Math.abs(pt.x - dragStart.x);
        const h = Math.abs(pt.y - dragStart.y);
        dragStart = null;
        if (w < 0.04 || h < 0.04) {
          showToast("选区太小，请拖拽拉出更大区域或点击全屏录制");
          return;
        }
        state.rec.region = { x, y, w, h };
        state.rec.mode = "ready";
        render();
        return;
      }
      const isAnnotateDrawingEnd = state.annotateMode && state.drawTool !== "interact";
      if (isAnnotateDrawingEnd && dragStart && dragStart.points) {
        if (dragStart.points.length < 2) {
          state.strokes.pop();
        }
        dragStart = null;
        render();
        return;
      }
      if ((isAnnotateDrawingEnd || state.inspectMode) && dragStart) {
        if (draftEl) draftEl.remove();
        draftEl = null;
        const x = Math.min(dragStart.x, pt.x);
        const y = Math.min(dragStart.y, pt.y);
        const w = Math.abs(pt.x - dragStart.x);
        const h = Math.abs(pt.y - dragStart.y);
        dragStart = null;
        const nextIndex = getNextAnnotationIndex();
        const activeCol = SEMANTIC_COLORS[state.activeColorIdx] || SEMANTIC_COLORS[0];
        state.pendingAnn = {
          id: `ann-${Date.now()}`,
          index: nextIndex,
          x: w < 0.015 ? Math.max(0, pt.x - 0.03) : x,
          y: h < 0.015 ? Math.max(0, pt.y - 0.02) : y,
          w: w < 0.015 ? 0.06 : w,
          h: h < 0.015 ? 0.04 : h,
          color: activeCol.color,
          tag: activeCol.tag,
          comment: "",
        };
        render();
        setTimeout(() => document.getElementById("ann-comment-input")?.focus(), 20);
        return;
      }
      if (!pointerDown) return;
      pointerDown = false;
      sendInputEvent({ type: "touch", phase: "up", x: pt.x, y: pt.y });
    };

    canvasEl.onpointerup = finishPointer;
    canvasEl.onpointercancel = finishPointer;

    // 滚轮映射为自然列表滑动（标注的「操作页面 V」模式下同样允许滚动）
    canvasEl.onwheel = (e) => {
      if (state.annotateMode && state.drawTool !== "interact") return;
      e.preventDefault();
      if (wheelLock) return;
      wheelLock = true;
      const pt = getNormalizedPoint(e.clientX, e.clientY);
      const dy = Math.max(-0.28, Math.min(0.28, -e.deltaY * 0.0014));
      const y2 = Math.min(0.95, Math.max(0.05, pt.y + dy));
      sendInputEvent({ type: "swipe", x1: pt.x, y1: pt.y, x2: pt.x, y2, duration: 160, steps: 10 });
      setTimeout(() => (wheelLock = false), 190);
    };
  }

  // 键盘事件转发
  if (screenWrapEl) {
    screenWrapEl.onkeydown = (e) => {
      if (state.annotateMode && state.drawTool !== "interact") return;
      const usage = KEY_CODE_TO_HID.get(e.code);
      if (!usage) return;
      e.preventDefault();
      const modifiers = [];
      if (e.shiftKey) modifiers.push(225);
      if (e.ctrlKey) modifiers.push(224);
      if (e.altKey) modifiers.push(226);
      if (e.metaKey) modifiers.push(227);
      sendInputEvent({ type: "key-tap", usage, modifiers });
    };
  }

  // 标注确认/取消浮窗
  const annInput = document.getElementById("ann-comment-input");
  const annConfirm = document.getElementById("ann-confirm");
  const annCancel = document.getElementById("ann-cancel");
  const commitAnn = async () => {
    if (!state.pendingAnn) return;
    const text = (annInput?.value || "").trim() || "请检查此处的 UI 布局或样式";
    state.annotations.push({ ...state.pendingAnn, comment: text });
    state.pendingAnn = null;
    await syncAnnotationsToServer();
    render();
  };
  if (annConfirm) annConfirm.onclick = commitAnn;
  if (annCancel) {
    annCancel.onclick = () => {
      state.pendingAnn = null;
      render();
    };
  }
  if (annInput) {
    annInput.onkeydown = (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        commitAnn();
      } else if (e.key === "Escape") {
        state.pendingAnn = null;
        render();
      }
    };
  }

  // 标注汇总栏操作
  document.querySelectorAll("[data-del-ann]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-del-ann");
      state.annotations = state.annotations
        .filter((a) => a.id !== id)
        .map((a, idx) => ({ ...a, index: idx + 1 }));
      await syncAnnotationsToServer();
      render();
    };
  });

  document.querySelectorAll("[data-del-page]").forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.getAttribute("data-del-page"));
      state.archivedPages = state.archivedPages
        .filter((p) => p.pageIndex !== idx)
        .map((p, i) => ({ ...p, pageIndex: i + 1 }));
      render();
    };
  });

  const btnNextPage = document.getElementById("btn-ann-next-page");
  if (btnNextPage) btnNextPage.onclick = () => switchAnnotateTool("interact");

  const btnSaveReview = document.getElementById("btn-ann-save-review");
  if (btnSaveReview) btnSaveReview.onclick = () => saveCurrentToReviewList();

  const btnAttach = document.getElementById("btn-ann-attach");
  if (btnAttach) btnAttach.onclick = () => attachAnnotationsToContext();

  const btnSend = document.getElementById("btn-ann-send");
  if (btnSend) btnSend.onclick = () => sendAnnotationsToChat();

  const btnCopy = document.getElementById("btn-ann-copy");
  if (btnCopy) {
    btnCopy.onclick = async () => {
      await navigator.clipboard?.writeText(buildAnnotationMarkdown()).catch(() => {});
      showToast("标注 Markdown 已复制到剪贴板");
    };
  }

  const btnClear = document.getElementById("btn-ann-clear");
  if (btnClear) {
    btnClear.onclick = async () => {
      state.archivedPages = [];
      state.annotations = [];
      state.strokes = [];
      await syncAnnotationsToServer();
      render();
    };
  }

  // 工具箱事件
  const openUrlBtn = document.getElementById("btn-open-url");
  const deepLinkInput = document.getElementById("input-deeplink");
  if (openUrlBtn && deepLinkInput) {
    const go = async () => {
      const url = deepLinkInput.value.trim();
      if (!url) return;
      const res = await runDeviceAction("open_url", { url });
      if (res?.ok) showToast(`已打开: ${url}`);
    };
    openUrlBtn.onclick = go;
    deepLinkInput.onkeydown = (e) => e.key === "Enter" && go();
  }

  const typeBtn = document.getElementById("btn-type-text");
  const pbBtn = document.getElementById("btn-pbcopy");
  const textInput = document.getElementById("input-text");
  if (typeBtn && textInput) {
    typeBtn.onclick = async () => {
      const text = textInput.value;
      if (!text) return;
      await runDeviceAction("type_text", { text });
      textInput.value = "";
      showToast("已键入到模拟器");
    };
  }
  if (pbBtn && textInput) {
    pbBtn.onclick = async () => {
      const text = textInput.value;
      if (!text) return;
      await runDeviceAction("pbcopy", { text });
      showToast("已写入模拟器剪贴板");
    };
  }

  const sbBtn = document.getElementById("btn-statusbar");
  if (sbBtn) {
    sbBtn.onclick = async () => {
      const next = !state.statusBarDemo;
      const res = await runDeviceAction("status_bar", { enabled: next });
      if (res?.ok) {
        state.statusBarDemo = next;
        showToast(next ? "已开启 9:41 完美状态栏" : "已恢复默认状态栏");
        render();
      }
    };
  }

  document.querySelectorAll("[data-stream-preset]").forEach((btn) => {
    btn.onclick = async () => {
      const p = btn.getAttribute("data-stream-preset");
      const cfg =
        p === "smooth"
          ? { quality: 0.55, maxFps: 30 }
          : p === "hd"
            ? { quality: 0.85, maxFps: 60 }
            : { quality: 0.68, maxFps: 45 };
      await runDeviceAction("stream_config", cfg);
      showToast(`已切换流模式: ${btn.textContent}`);
    };
  });

  document.querySelectorAll("[data-loc]").forEach((btn) => {
    btn.onclick = async () => {
      const [lat, lon] = btn.getAttribute("data-loc").split(",").map(Number);
      const res = await runDeviceAction("set_location", { lat, lon });
      if (res?.ok) showToast(`模拟定位已设为: ${btn.textContent}`);
    };
  });

  const clearLocBtn = document.getElementById("btn-clear-loc");
  if (clearLocBtn) {
    clearLocBtn.onclick = async () => {
      await runDeviceAction("clear_location");
      showToast("已清除模拟定位");
    };
  }

  const refreshAppsBtn = document.getElementById("btn-refresh-apps");
  if (refreshAppsBtn) {
    refreshAppsBtn.onclick = async () => {
      const res = await runDeviceAction("list_apps");
      if (res?.apps) {
        state.apps = res.apps;
        render();
        fitCanvasToStage();
      }
    };
  }

  document.querySelectorAll("[data-app-launch]").forEach((btn) => {
    btn.onclick = async () => {
      const bundleId = btn.getAttribute("data-app-launch");
      await runDeviceAction("launch_app", { bundleId });
      showToast(`已启动 ${bundleId}`);
    };
  });

  document.querySelectorAll("[data-app-kill]").forEach((btn) => {
    btn.onclick = async () => {
      const bundleId = btn.getAttribute("data-app-kill");
      await runDeviceAction("terminate_app", { bundleId });
      showToast(`已终止 ${bundleId}`);
    };
  });
}

// Leaf 风格标注快捷键：1~6 切换语义色标，R 框选，D 画笔，A 箭头，Cmd/Ctrl+Z 撤销涂鸦
window.addEventListener("keydown", (e) => {
  if (!state.annotateMode || state.pendingAnn) return;
  const tag = (e.target?.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return;

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
    if (state.strokes.length) {
      e.preventDefault();
      state.strokes.pop();
      render();
    }
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  const k = e.key.toLowerCase();
  if (k >= "1" && k <= "6") {
    e.preventDefault();
    state.activeColorIdx = Number(k) - 1;
    render();
  } else if (k === "v") {
    e.preventDefault();
    switchAnnotateTool("interact");
  } else if (k === "r") {
    e.preventDefault();
    switchAnnotateTool("box");
  } else if (k === "d") {
    e.preventDefault();
    switchAnnotateTool("pen");
  } else if (k === "a") {
    e.preventDefault();
    switchAnnotateTool("arrow");
  }
});

init().catch((err) => {
  console.error("iOS Simulator MCP App 初始化失败:", err);
});
