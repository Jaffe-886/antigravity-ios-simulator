// sim-manager.mjs
// 核心模拟器管理器（多项目并行 · Per-UDID 多会话隔离版）：
// 1. 按 UDID 池化管理独立的 sim-capture / sim-input 进程与 WebSocket 订阅者，支持多个项目窗口同时 60fps 独立投屏与操控不同模拟器
// 2. 支持 Project ↔ Simulator 持久化绑定与多开防串台护栏，杜绝不同窗口的 AI Agent 互相抢占误点
// 3. 支持一键新建项目专属模拟器（首次开机前预写入极速瘦身规则，开机即享 ~0.9GB 超低内存）

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { WebSocketServer } from "ws";
import {
  SLIM_CATEGORIES,
  computeDesiredDisabled,
  getAllManagedLabels,
  getSlimStatus,
  measureSimulatorStats,
  writeDisabledStore,
} from "./sim-slim.mjs";

const execFileAsync = promisify(execFile);

const UDID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const BUNDLE_ID_RE = /^[A-Za-z0-9._-]+$/;

// 标准 iOS 高频导航与滚动手势预设（供 sim_swipe / sim_batch 语义化调用）
export const SWIPE_PRESETS = {
  back: { x1: 0.025, y1: 0.52, x2: 0.82, y2: 0.52, durationMs: 240, label: "边缘侧滑返回" },
  scroll_down: { x1: 0.5, y1: 0.76, x2: 0.5, y2: 0.24, durationMs: 280, label: "向下滚动内容" },
  scroll_up: { x1: 0.5, y1: 0.26, x2: 0.5, y2: 0.76, durationMs: 280, label: "向上滚动内容" },
  scroll_left: { x1: 0.84, y1: 0.5, x2: 0.16, y2: 0.5, durationMs: 250, label: "向左翻页" },
  scroll_right: { x1: 0.16, y1: 0.5, x2: 0.84, y2: 0.5, durationMs: 250, label: "向右翻页" },
  pull_refresh: { x1: 0.5, y1: 0.22, x2: 0.5, y2: 0.78, durationMs: 380, label: "下拉刷新" },
  dismiss_modal: { x1: 0.5, y1: 0.32, x2: 0.5, y2: 0.88, durationMs: 260, label: "下拉关闭弹窗" },
};

export function resolveSwipePreset(preset) {
  if (!preset || typeof preset !== "string") return null;
  return SWIPE_PRESETS[preset] || null;
}

export function normalizeProjectKey(project) {
  const raw = String(project || "").trim().replace(/\/+$/, "");
  return raw;
}

// ASCII 字符到 USB HID Usage Code 的映射表（用于 sim_type 文本输入）
const ASCII_TO_HID = (() => {
  const map = new Map();
  for (let i = 0; i < 26; i++) {
    map.set(String.fromCharCode(97 + i), { usage: 4 + i, shift: false });
    map.set(String.fromCharCode(65 + i), { usage: 4 + i, shift: true });
  }
  const digits = "1234567890";
  const shiftedDigits = "!@#$%^&*()";
  for (let i = 0; i < 10; i++) {
    map.set(digits[i], { usage: 30 + i, shift: false });
    map.set(shiftedDigits[i], { usage: 30 + i, shift: true });
  }
  const extra = [
    ["\n", 40, false], ["\r", 40, false], ["\t", 43, false], [" ", 44, false],
    ["-", 45, false], ["_", 45, true], ["=", 46, false], ["+", 46, true],
    ["[", 47, false], ["{", 47, true], ["]", 48, false], ["}", 48, true],
    ["\\", 49, false], ["|", 49, true], [";", 51, false], [":", 51, true],
    ["'", 52, false], ['"', 52, true], ["`", 53, false], ["~", 53, true],
    [",", 54, false], ["<", 54, true], [".", 55, false], [">", 55, true],
    ["/", 56, false], ["?", 56, true],
  ];
  for (const [ch, usage, shift] of extra) {
    map.set(ch, { usage, shift });
  }
  return map;
})();

export class SimulatorManager {
  constructor({ pluginRoot, dataDir }) {
    this.pluginRoot = pluginRoot;
    this.dataDir = dataDir || path.join(os.homedir(), "Library", "Caches", "com.antigravity.ios-simulator");
    this.nativeDir = path.join(pluginRoot, "native");
    this.binDir = path.join(this.dataDir, "bin");
    this.screenshotDir = path.join(this.dataDir, "screenshots");
    this.recordingDir = path.join(this.dataDir, "recordings");
    this.reviewsFile = path.join(this.dataDir, "reviews.json");
    this.bindingsFile = path.join(this.dataDir, "project-bindings.json");

    fs.mkdirSync(this.binDir, { recursive: true });
    fs.mkdirSync(this.screenshotDir, { recursive: true });
    fs.mkdirSync(this.recordingDir, { recursive: true });

    this.savedScreenshots = new Map();
    this.accurateOcrSupported = null;
    this.reviews = this._loadReviews();
    this.projectBindings = this._loadProjectBindings(); // { [projectKey]: { project, label, bundleId, udid, updatedAt } }
    this._pruneStorage();

    // Per-UDID 独立会话池：Map<UDID, DeviceSession>
    this.sessions = new Map();
    this.defaultUDID = ""; // 仅在单设备或未传 UDID 的兜底展示时作为最近活跃提示
    this.quality = 0.72;
    this.maxFps = 60;

    this._compilePromise = null;
    this._devicesCache = null;
    this._devicesCacheAt = 0;
    this._listDevicesPromise = null;
    this._cachedXcodePath = "";

    // 本地高速 WebSocket 多路复用桥接服务
    this.wsToken = crypto.randomBytes(24).toString("hex");
    this.httpServer = null;
    this.wss = null;
    this.wsPort = 0;
    this.allWsClients = new Set();
  }

  // ============================================================================
  // Per-UDID 独立会话池管理
  // ============================================================================

  _normUdid(udid) {
    const s = String(udid || "").trim();
    return UDID_RE.test(s) ? s.toUpperCase() : "";
  }

  _getOrCreateSession(udid) {
    const key = this._normUdid(udid);
    if (!key) return null;
    let sess = this.sessions.get(key);
    if (!sess) {
      sess = {
        udid: key,
        captureProc: null,
        inputProc: null,
        _streamingPromise: null,
        _inputPromise: null,
        wsClients: new Set(),
        idleStopTimer: null,
        quality: this.quality,
        maxFps: this.maxFps,
        maxWidth: 0,
        latestFrame: null,
        latestFrameTime: 0,
        frameSeq: 0,
        lastActivityNotify: 0,
        lastOcrItems: [],
        annotations: [],
        lastInputLog: "",
        streamMeta: {
          status: "idle",
          deviceUDID: key,
          deviceName: "",
          pixelWidth: 0,
          pixelHeight: 0,
          pointWidth: 0,
          pointHeight: 0,
          scale: 3,
          fps: 0,
          frameBytes: 0,
          error: "",
        },
      };
      this.sessions.set(key, sess);
    }
    return sess;
  }

  getSessionSnapshot(udid) {
    const key = this._normUdid(udid) || this._normUdid(this.defaultUDID);
    const sess = key ? this.sessions.get(key) : null;
    if (sess) {
      return {
        streamMeta: sess.streamMeta,
        annotations: sess.annotations,
        latestFrame: sess.latestFrame,
        latestFrameTime: sess.latestFrameTime,
        frameSeq: sess.frameSeq,
        quality: sess.quality,
        maxFps: sess.maxFps,
      };
    }
    return {
      streamMeta: {
        status: "idle",
        deviceUDID: key || "",
        deviceName: "",
        pixelWidth: 0,
        pixelHeight: 0,
        pointWidth: 0,
        pointHeight: 0,
        scale: 3,
        fps: 0,
        frameBytes: 0,
        error: "",
      },
      annotations: [],
      latestFrame: null,
      latestFrameTime: 0,
      frameSeq: 0,
      quality: this.quality,
      maxFps: this.maxFps,
    };
  }

  getViewerCount(udid) {
    const key = this._normUdid(udid);
    return key && this.sessions.has(key) ? this.sessions.get(key).wsClients.size : 0;
  }

  _stopSession(udid, { closeInput = true } = {}) {
    const key = this._normUdid(udid);
    const sess = key ? this.sessions.get(key) : null;
    if (!sess) return;
    if (sess.idleStopTimer) {
      clearTimeout(sess.idleStopTimer);
      sess.idleStopTimer = null;
    }
    if (sess.captureProc && !sess.captureProc.killed) {
      try { sess.captureProc.kill("SIGTERM"); } catch {}
    }
    sess.captureProc = null;
    sess.streamMeta.status = "idle";
    sess.streamMeta.fps = 0;
    if (closeInput) {
      if (sess.inputProc && !sess.inputProc.killed) {
        try { sess.inputProc.kill("SIGTERM"); } catch {}
      }
      sess.inputProc = null;
    }
  }

  _scheduleSessionIdleStop(sess) {
    if (!sess) return;
    if (sess.idleStopTimer) clearTimeout(sess.idleStopTimer);
    sess.idleStopTimer = setTimeout(() => {
      if (sess.wsClients.size === 0) {
        this._stopSession(sess.udid, { closeInput: true });
      }
    }, 30_000);
  }

  _cancelSessionIdleStop(sess) {
    if (sess?.idleStopTimer) {
      clearTimeout(sess.idleStopTimer);
      sess.idleStopTimer = null;
    }
  }

  // 订阅切换：每个前端面板（WebSocket）可独立切换到自己选中的模拟器 UDID，绝不干扰其他窗口的面板
  async _subscribeClientToDevice(ws, requestedUdid) {
    let target = this._normUdid(requestedUdid);
    if (!target) {
      try {
        target = await this.resolveTargetUDID("");
      } catch {
        target = "";
      }
    }

    const prevUdid = ws._subscribedUdid || "";
    if (prevUdid && prevUdid !== target) {
      const prevSess = this.sessions.get(prevUdid);
      if (prevSess) {
        prevSess.wsClients.delete(ws);
        this._recomputeSessionMaxWidth(prevSess);
        if (prevSess.wsClients.size === 0) {
          this._scheduleSessionIdleStop(prevSess);
        }
        this._broadcastViewerCounts();
      }
    }

    ws._subscribedUdid = target;
    if (!target) {
      this._sendJsonToClient(ws, {
        type: "meta",
        data: { status: "no-booted-device", deviceUDID: "", deviceName: "", fps: 0 },
      });
      return;
    }

    const sess = this._getOrCreateSession(target);
    sess.wsClients.add(ws);
    this._cancelSessionIdleStop(sess);
    if (ws._viewportWidth > 0) {
      this._recomputeSessionMaxWidth(sess);
    }

    // 立即向该面板下发该模拟器的当前元信息与最新缓存帧
    this._sendJsonToClient(ws, { type: "meta", data: sess.streamMeta });
    if (sess.latestFrame) {
      ws.send(sess.latestFrame, { binary: true });
    }
    this._broadcastViewerCounts();

    this.ensureStreaming(target).catch((err) => {
      this._sendJsonToClient(ws, { type: "error", message: String(err?.message || err) });
    });
    this.ensureInput(target).catch(() => {});
  }

  _recomputeSessionMaxWidth(sess) {
    if (!sess) return;
    let maxClientW = 0;
    for (const c of sess.wsClients) {
      if ((c._viewportWidth || 0) > maxClientW) maxClientW = c._viewportWidth;
    }
    if (maxClientW > 0) {
      this.setMaxWidth(maxClientW, sess.udid);
    }
  }

  _broadcastViewerCounts() {
    const counts = {};
    for (const [u, s] of this.sessions.entries()) {
      if (s.wsClients.size > 0) counts[u] = s.wsClients.size;
    }
    const text = JSON.stringify({ type: "viewers", counts });
    for (const ws of this.allWsClients) {
      if (ws.readyState === 1) ws.send(text);
    }
  }

  // ============================================================================
  // 本地 127.0.0.1 多路复用 WebSocket 服务
  // ============================================================================

  async startBridgeServer() {
    if (this.httpServer) return { port: this.wsPort, token: this.wsToken };

    this.httpServer = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, activeSessions: this.sessions.size }));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    this.wss = new WebSocketServer({ server: this.httpServer });
    this.wss.on("connection", (ws, req) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.searchParams.get("token") !== this.wsToken) {
        ws.close(1008, "Unauthorized");
        return;
      }

      this.allWsClients.add(ws);
      ws._subscribedUdid = "";
      ws._viewportWidth = 0;

      const initialUdid = url.searchParams.get("udid") || "";
      this._subscribeClientToDevice(ws, initialUdid).catch(() => {});

      ws.on("message", async (raw) => {
        try {
          const msg = JSON.parse(raw.toString("utf8"));
          await this._handleWsMessage(ws, msg);
        } catch {}
      });

      ws.on("close", () => {
        this.allWsClients.delete(ws);
        const u = ws._subscribedUdid;
        if (u && this.sessions.has(u)) {
          const sess = this.sessions.get(u);
          sess.wsClients.delete(ws);
          this._recomputeSessionMaxWidth(sess);
          if (sess.wsClients.size === 0) {
            this._scheduleSessionIdleStop(sess);
          }
        }
        this._broadcastViewerCounts();
      });
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(0, "127.0.0.1", () => {
        const addr = this.httpServer.address();
        this.wsPort = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });

    return { port: this.wsPort, token: this.wsToken };
  }

  async _handleWsMessage(ws, msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "subscribe") {
      await this._subscribeClientToDevice(ws, msg.udid || "");
      return;
    }
    const targetUdid = this._normUdid(msg.udid) || ws._subscribedUdid;
    if (msg.type === "input") {
      if (targetUdid) await this.sendInput(msg.event, targetUdid);
    } else if (msg.type === "viewport" && typeof msg.width === "number") {
      ws._viewportWidth = msg.width;
      if (targetUdid && this.sessions.has(targetUdid)) {
        this._recomputeSessionMaxWidth(this.sessions.get(targetUdid));
      }
    } else if (msg.type === "config") {
      if (typeof msg.quality === "number") this.setQuality(msg.quality, targetUdid);
      if (typeof msg.fps === "number") this.setMaxFps(msg.fps, targetUdid);
    } else if (msg.type === "ping") {
      this._sendJsonToClient(ws, { type: "pong", ts: msg.ts });
    }
  }

  // 仅向正在观看目标 UDID 的面板广播 AI 操作轨迹，绝不在其他项目的面板上串台闪烁
  broadcastAgentAction(action, udid = "") {
    const key = this._normUdid(udid) || this._normUdid(this.defaultUDID);
    const sess = key ? this.sessions.get(key) : null;
    if (!sess) return;
    this._broadcastJsonToSession(sess, { type: "agent-action", action, ts: Date.now() });
  }

  normalizeCoords({ x, y, pointX, pointY }, udid = "") {
    const key = this._normUdid(udid) || this._normUdid(this.defaultUDID);
    const meta = (key && this.sessions.get(key)?.streamMeta) || {};
    const pw = meta.pointWidth || 393;
    const ph = meta.pointHeight || 852;
    const nx = typeof x === "number" ? x : typeof pointX === "number" ? pointX / pw : 0.5;
    const ny = typeof y === "number" ? y : typeof pointY === "number" ? pointY / ph : 0.5;
    return {
      x: Math.min(1, Math.max(0, nx)),
      y: Math.min(1, Math.max(0, ny)),
    };
  }

  async waitSettled({ quietMs = 260, timeoutMs = 4000, udid = "" } = {}) {
    let target = this._normUdid(udid);
    if (!target) {
      try { target = await this.resolveTargetUDID(""); } catch { return { settled: false, elapsedMs: 0 }; }
    }
    await this.ensureStreaming(target).catch(() => {});
    const sess = this._getOrCreateSession(target);
    const start = Date.now();
    await new Promise((r) => setTimeout(r, 120));
    while (Date.now() - start < timeoutMs) {
      const elapsed = Date.now() - start;
      if (sess.latestFrameTime === 0 && elapsed >= 650) {
        return { settled: false, elapsedMs: elapsed };
      }
      const idleFor = Date.now() - sess.latestFrameTime;
      if (sess.latestFrameTime > 0 && idleFor >= quietMs) {
        return { settled: true, elapsedMs: elapsed };
      }
      await new Promise((r) => setTimeout(r, 55));
    }
    return { settled: false, elapsedMs: Date.now() - start };
  }

  _sendJsonToClient(ws, payload) {
    if (ws.readyState === 1) ws.send(JSON.stringify(payload));
  }

  _broadcastJsonToSession(sess, payload) {
    const text = JSON.stringify(payload);
    for (const ws of sess.wsClients) {
      if (ws.readyState === 1) ws.send(text);
    }
  }

  _broadcastFrameToSession(sess, jpegBuffer) {
    for (const ws of sess.wsClients) {
      if (ws.readyState === 1 && ws.bufferedAmount < 512 * 1024) {
        ws.send(jpegBuffer, { binary: true });
      }
    }
  }

  // ============================================================================
  // Project ↔ Simulator 持久化绑定与多开防串台解析器
  // ============================================================================

  _loadProjectBindings() {
    try {
      if (!fs.existsSync(this.bindingsFile)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.bindingsFile, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  _saveProjectBindings() {
    try {
      fs.writeFileSync(this.bindingsFile, JSON.stringify(this.projectBindings, null, 2), "utf8");
    } catch {}
  }

  listProjectBindings() {
    return Object.values(this.projectBindings);
  }

  getBoundProjectsForUdid(udid) {
    const key = this._normUdid(udid);
    if (!key) return [];
    return Object.values(this.projectBindings)
      .filter((b) => this._normUdid(b.udid) === key)
      .map((b) => b.label || path.basename(b.project) || b.project);
  }

  bindProject({ project, bundleId = "", udid }) {
    const pKey = normalizeProjectKey(project);
    const normUdid = this._normUdid(udid);
    if (!pKey) throw new Error("project 参数不能为空（请传入项目工作区路径或项目名称）");
    if (!normUdid) throw new Error("无效的模拟器 UDID");
    const label = path.basename(pKey) || pKey;
    const entry = {
      project: pKey,
      label,
      bundleId: String(bundleId || "").trim(),
      udid: normUdid,
      updatedAt: Date.now(),
    };
    this.projectBindings[pKey] = entry;
    this._saveProjectBindings();
    return entry;
  }

  unbindProject({ project = "", udid = "" } = {}) {
    const pKey = normalizeProjectKey(project);
    const normUdid = this._normUdid(udid);
    let removed = 0;
    if (pKey && this.projectBindings[pKey]) {
      delete this.projectBindings[pKey];
      removed += 1;
    }
    if (normUdid) {
      for (const [k, v] of Object.entries(this.projectBindings)) {
        if (this._normUdid(v.udid) === normUdid) {
          delete this.projectBindings[k];
          removed += 1;
        }
      }
    }
    if (removed > 0) this._saveProjectBindings();
    return { ok: true, removed };
  }

  findBindingByProject(project) {
    const pKey = normalizeProjectKey(project);
    if (!pKey) return null;
    if (this.projectBindings[pKey]) return this.projectBindings[pKey];
    const base = path.basename(pKey).toLowerCase();
    return (
      Object.values(this.projectBindings).find(
        (b) => b.project.toLowerCase() === pKey.toLowerCase() || (b.label && b.label.toLowerCase() === base)
      ) || null
    );
  }

  // 面向 AI Agent 的智能防串台目标解析：
  // 1. 显式传了 udid -> 直接使用
  // 2. 传了 project 且绑定了已启动设备 -> 自动路由到该项目专属设备（若绑定设备未启动则自动启动！）
  // 3. 只有 1 台运行中模拟器 -> 零配置直接使用
  // 4. 同时运行 >=2 台模拟器且未指定 udid/project -> 阻断写操作并列出各设备与绑定关系，防止跨项目串台误点！
  async resolveAgentTargetUDID({ udid = "", project = "", requireExplicitOnMultiBoot = true } = {}) {
    const explicit = this._normUdid(udid);
    if (explicit) return explicit;

    const devices = await this.listDevices();
    const booted = devices.filter((d) => d.state === "Booted");

    if (project) {
      const bound = this.findBindingByProject(project);
      if (bound) {
        const boundUdid = this._normUdid(bound.udid);
        const exists = devices.find((d) => this._normUdid(d.udid) === boundUdid);
        if (exists) {
          if (exists.state !== "Booted") {
            await this.bootDevice(boundUdid);
          }
          return boundUdid;
        }
      }
    }

    if (booted.length === 0) {
      throw new Error("当前没有已启动的 iOS 模拟器，请先调用 sim_boot 或 open_simulator 启动设备。");
    }
    if (booted.length === 1) {
      return this._normUdid(booted[0].udid);
    }

    if (requireExplicitOnMultiBoot) {
      const summary = booted
        .map((d, idx) => {
          const projs = d.boundProjects?.length ? ` · 已绑定项目: ${d.boundProjects.join(",")}` : "";
          const views = d.viewerCount > 0 ? ` · ${d.viewerCount} 个面板投屏中` : "";
          return `  [${idx + 1}] ${d.name} (${d.osVersion}) — udid: "${d.udid}"${projs}${views}`;
        })
        .join("\n");
      throw new Error(
        `检测到当前同时运行了 ${booted.length} 台 iOS 模拟器：\n${summary}\n` +
        `为防止多项目并行时误操作其他项目的模拟器，请先调用 sim_bind_project(project, udid) 绑定当前项目，或在本次工具调用中显式传入 udid（或 project）。`
      );
    }

    return this.resolveTargetUDID("");
  }

  // 内部/面板默认目标解析（优先选正在投屏或最近活跃的已启动设备）
  async resolveTargetUDID(udid) {
    const explicit = this._normUdid(udid);
    if (explicit) return explicit;

    const devices = await this.listDevices();
    const booted = devices.filter((d) => d.state === "Booted");
    if (!booted.length) {
      throw new Error("当前没有已启动的 iOS 模拟器，请先启动一个设备。");
    }
    // 优先选择已有正常流输出的已启动设备，并跳过已知无显示屏的半启动设备
    for (const d of booted) {
      const u = this._normUdid(d.udid);
      if (this.sessions.get(u)?.streamMeta?.status === "streaming") return u;
    }
    const def = this._normUdid(this.defaultUDID);
    if (def && booted.some((d) => this._normUdid(d.udid) === def) && !this.sessions.get(def)?.hasNoDisplay) {
      return def;
    }
    const healthy = booted.find((d) => !this.sessions.get(this._normUdid(d.udid))?.hasNoDisplay);
    return this._normUdid((healthy || booted[0]).udid);
  }

  // ============================================================================
  // 原生二进制编译缓存
  // ============================================================================

  async ensureBinaries() {
    if (this._compilePromise) return this._compilePromise;
    this._compilePromise = this._doEnsureBinaries().finally(() => {
      this._compilePromise = null;
    });
    return this._compilePromise;
  }

  async _doEnsureBinaries() {
    if (process.platform !== "darwin") {
      throw new Error("iOS Simulator 插件仅支持 macOS 系统。");
    }
    const captureSrc = path.join(this.nativeDir, "sim-capture.swift");
    const inputSrc = path.join(this.nativeDir, "sim-input.m");
    const visionSrc = path.join(this.nativeDir, "sim-vision.swift");
    const captureBin = path.join(this.binDir, "sim-capture");
    const inputBin = path.join(this.binDir, "sim-input");
    const visionBin = path.join(this.binDir, "sim-vision");

    await this._compileIfNeeded(captureSrc, captureBin, async () => {
      await execFileAsync(
        "/usr/bin/swiftc",
        ["-O", "-framework", "CoreImage", "-framework", "Foundation", "-framework", "IOSurface", "-framework", "CoreGraphics", "-framework", "ImageIO", captureSrc, "-o", captureBin],
        { timeout: 60_000 }
      );
    });

    await this._compileIfNeeded(inputSrc, inputBin, async () => {
      await execFileAsync(
        "/usr/bin/clang",
        ["-fobjc-arc", "-O2", "-framework", "Foundation", "-framework", "CoreGraphics", inputSrc, "-o", inputBin],
        { timeout: 60_000 }
      );
    });

    if (fs.existsSync(visionSrc)) {
      await this._compileIfNeeded(visionSrc, visionBin, async () => {
        await execFileAsync(
          "/usr/bin/swiftc",
          ["-O", "-framework", "Vision", "-framework", "CoreGraphics", "-framework", "CoreText", "-framework", "ImageIO", "-framework", "Foundation", visionSrc, "-o", visionBin],
          { timeout: 60_000 }
        );
      });
    }

    return { captureBin, inputBin, visionBin };
  }

  async _compileIfNeeded(srcPath, binPath, compileFn) {
    const hashPath = binPath + ".sha256";
    const srcHash = crypto.createHash("sha256").update(fs.readFileSync(srcPath)).digest("hex");
    if (fs.existsSync(binPath) && fs.existsSync(hashPath)) {
      const cached = fs.readFileSync(hashPath, "utf8").trim();
      if (cached === srcHash) return;
    }
    await compileFn();
    fs.chmodSync(binPath, 0o755);
    fs.writeFileSync(hashPath, srcHash, "utf8");
  }

  // ============================================================================
  // 设备发现、启动、一键新建专属模拟器与安全防误关管理
  // ============================================================================

  async preflight() {
    const checks = {
      platform: process.platform,
      isMac: process.platform === "darwin",
      xcodePath: "",
      hasFullXcode: false,
      simctlOk: false,
      bootedCount: 0,
      availableCount: 0,
      hints: [],
    };
    if (!checks.isMac) {
      checks.hints.push("iOS Simulator 仅支持在 macOS 上运行。");
      return checks;
    }
    try {
      if (!this._cachedXcodePath) {
        const { stdout } = await execFileAsync("/usr/bin/xcode-select", ["-p"]);
        const p = stdout.trim();
        if (p.includes(".app/Contents/Developer")) this._cachedXcodePath = p;
        checks.xcodePath = p;
      } else {
        checks.xcodePath = this._cachedXcodePath;
      }
      checks.hasFullXcode = checks.xcodePath.includes(".app/Contents/Developer");
      if (!checks.hasFullXcode) {
        checks.hints.push("当前指向 Command Line Tools，请执行: sudo xcode-select -s /Applications/Xcode.app");
      }
    } catch {
      checks.hints.push("未检测到 Xcode，请先安装 Xcode。");
    }

    try {
      const devices = await this.listDevices();
      checks.simctlOk = true;
      checks.availableCount = devices.length;
      checks.bootedCount = devices.filter((d) => d.state === "Booted").length;
      if (devices.length === 0) {
        checks.hints.push("未检测到可用的 iOS 模拟器，请在 Xcode Settings → Platforms 中下载 iOS Runtime。");
      }
    } catch (err) {
      checks.hints.push(`simctl 不可用: ${err?.message || err}`);
    }
    return checks;
  }

  invalidateDevicesCache() {
    this._devicesCache = null;
    this._devicesCacheAt = 0;
  }

  async listDevices({ force = false } = {}) {
    const now = Date.now();
    let baseList = null;
    if (!force && this._devicesCache && now - this._devicesCacheAt < 1500) {
      baseList = this._devicesCache;
    } else {
      if (!force && this._listDevicesPromise) {
        baseList = await this._listDevicesPromise;
      } else {
        this._listDevicesPromise = (async () => {
          const { stdout } = await execFileAsync("/usr/bin/xcrun", ["simctl", "list", "devices", "available", "--json"], {
            maxBuffer: 10 * 1024 * 1024,
          });
          const parsed = JSON.parse(stdout);
          const list = [];
          for (const [runtimeKey, devices] of Object.entries(parsed.devices || {})) {
            if (!runtimeKey.includes("iOS")) continue;
            const runtimeMatch = runtimeKey.match(/iOS[-.](\d+)[-.](\d+)/);
            const osVersion = runtimeMatch ? `iOS ${runtimeMatch[1]}.${runtimeMatch[2]}` : runtimeKey;
            const osMajor = runtimeMatch ? Number(runtimeMatch[1]) : 0;
            const osMinor = runtimeMatch ? Number(runtimeMatch[2]) : 0;

            for (const d of devices) {
              if (d.isAvailable === false) continue;
              list.push({
                udid: this._normUdid(d.udid) || d.udid,
                name: d.name,
                state: d.state,
                osVersion,
                osScore: osMajor * 100 + osMinor,
                deviceTypeIdentifier: d.deviceTypeIdentifier || "",
              });
            }
          }
          list.sort((a, b) => {
            if (a.state === "Booted" && b.state !== "Booted") return -1;
            if (b.state === "Booted" && a.state !== "Booted") return 1;
            if (b.osScore !== a.osScore) return b.osScore - a.osScore;
            const aPhone = a.name.includes("iPhone") && !/Duo/i.test(a.name) ? 1 : 0;
            const bPhone = b.name.includes("iPhone") && !/Duo/i.test(b.name) ? 1 : 0;
            if (bPhone !== aPhone) return bPhone - aPhone;
            return b.name.localeCompare(a.name);
          });
          this._devicesCache = list;
          this._devicesCacheAt = Date.now();
          return list;
        })().finally(() => {
          this._listDevicesPromise = null;
        });
        baseList = await this._listDevicesPromise;
      }
    }

    // 实时附加每台模拟器的多窗口投屏人数（viewerCount）与绑定的项目标签（boundProjects）
    return baseList.map((d) => ({
      ...d,
      viewerCount: this.getViewerCount(d.udid),
      boundProjects: this.getBoundProjectsForUdid(d.udid),
    }));
  }

  // 一键新建项目专属模拟器（支持首次开机前预写入极速瘦身规则，开机即享 ~0.9GB 超低内存！）
  async createDevice({ name = "", deviceTypeId = "", runtimeId = "", preSlim = true, boot = true, project = "" } = {}) {
    const cleanName = String(name || "").trim() || `iPhone · 项目 ${new Date().toTimeString().slice(0, 5)}`;

    // 自动探测最新可用 iOS Runtime 与旗舰 iPhone 机型
    let resolvedRuntime = runtimeId;
    let resolvedType = deviceTypeId;
    if (!resolvedRuntime || !resolvedType) {
      const { stdout } = await this._simctl(["list", "devicetypes", "runtimes", "--json"], { timeout: 15_000 });
      const info = JSON.parse(stdout);
      if (!resolvedRuntime) {
        const iosRuntimes = (info.runtimes || [])
          .filter((r) => r.isAvailable !== false && (String(r.platform || "").includes("iOS") || String(r.name || "").includes("iOS")))
          .sort((a, b) => String(b.version || b.name).localeCompare(String(a.version || a.name), undefined, { numeric: true }));
        if (!iosRuntimes.length) throw new Error("未找到可用的 iOS Runtime，请先在 Xcode 中安装。");
        resolvedRuntime = iosRuntimes[0].identifier;
      }
      if (!resolvedType) {
        const iphoneTypes = (info.devicetypes || []).filter(
          (t) => String(t.productFamily || t.name || "").includes("iPhone") && !/Duo|Fold/i.test(t.name || "")
        );
        // 优先选择带 Pro（非 Max）的主流开发机型，兼顾视野与渲染性能
        const pro =
          iphoneTypes.filter((t) => /iPhone\s+\d+\s+Pro$/i.test(t.name)).pop() ||
          iphoneTypes.filter((t) => /iPhone\s+\d+$/i.test(t.name)).pop() ||
          iphoneTypes[iphoneTypes.length - 1];
        if (!pro) throw new Error("未找到可用的 iPhone 设备机型定义。");
        resolvedType = pro.identifier;
      }
    }

    const { stdout } = await this._simctl(["create", cleanName, resolvedType, resolvedRuntime], { timeout: 25_000 });
    const newUdid = this._normUdid(stdout.trim());
    if (!newUdid) {
      throw new Error(`创建模拟器失败，未返回有效 UDID: ${stdout}`);
    }

    // 首次开机前预写入 disabled.plist：第一次启动即跳过 ~170 个无关后台服务，无需二次重启！
    if (preSlim) {
      const managed = [...getAllManagedLabels()];
      const desired = computeDesiredDisabled([]);
      const toDisable = managed.filter((l) => desired.has(l));
      const toEnable = managed.filter((l) => !desired.has(l));
      writeDisabledStore(newUdid, toDisable, toEnable);
    }

    if (project) {
      this.bindProject({ project, udid: newUdid });
    }

    this.invalidateDevicesCache();
    let device = { udid: newUdid, name: cleanName, state: "Shutdown" };
    if (boot) {
      device = await this.bootDevice(newUdid);
    } else {
      const all = await this.listDevices({ force: true });
      device = all.find((d) => d.udid === newUdid) || device;
    }
    return { ok: true, udid: newUdid, preSlim, device };
  }

  async bootDevice(udid, { avoidBusy = false } = {}) {
    let target = this._normUdid(udid);
    if (!target) {
      const devices = await this.listDevices();
      // 若不希望抢占已有繁忙设备（avoidBusy），优先挑未被其他窗口投屏/未绑定的设备
      const freeBooted = devices.find(
        (d) => d.state === "Booted" && (!avoidBusy || (d.viewerCount === 0 && (!d.boundProjects || d.boundProjects.length === 0)))
      );
      if (freeBooted) {
        this.defaultUDID = freeBooted.udid;
        return freeBooted;
      }
      const candidates = avoidBusy
        ? devices.filter((d) => d.state !== "Booted" && (!d.boundProjects || d.boundProjects.length === 0))
        : devices;
      const pool = candidates.length ? candidates : devices;
      const preferred =
        pool.find((d) => /iPhone\s+\d+\s+Pro$/i.test(d.name)) ||
        pool.find((d) => /iPhone/i.test(d.name) && !/Duo/i.test(d.name)) ||
        pool[0];
      if (!preferred) throw new Error("没有找到可用的 iOS 模拟器设备。");
      target = this._normUdid(preferred.udid);
    }

    try {
      await execFileAsync("/usr/bin/xcrun", ["simctl", "boot", target], { timeout: 30_000 });
    } catch (err) {
      const msg = String(err?.stderr || err?.message || "");
      if (!msg.includes("Booted")) throw err;
    }

    this.defaultUDID = target;
    this.invalidateDevicesCache();
    const devices = await this.listDevices({ force: true });
    return devices.find((d) => d.udid === target) || { udid: target, state: "Booted" };
  }

  async selectDevice(udid) {
    const key = this._normUdid(udid);
    if (!key) return;
    this.defaultUDID = key;
  }

  async shutdownDevice(udid) {
    const target = await this.resolveTargetUDID(udid);
    this._stopSession(target, { closeInput: true });
    await execFileAsync("/usr/bin/xcrun", ["simctl", "shutdown", target], { timeout: 20_000 });
    this.invalidateDevicesCache();
    if (this.defaultUDID === target) this.defaultUDID = "";
    return { ok: true, udid: target };
  }

  // 一键关闭闲置模拟器：自动保护当前面板设备以及正在被其他项目窗口实时投屏的模拟器！
  async shutdownOtherDevices(keepUdid, { forceCloseActiveViewers = false } = {}) {
    const devices = await this.listDevices({ force: true });
    const booted = devices.filter((d) => d.state === "Booted");
    const keep = this._normUdid(keepUdid) || this._normUdid(this.defaultUDID) || this._normUdid(booted[0]?.udid || "");
    const closed = [];
    const protectedDevices = [];

    for (const d of booted) {
      const u = this._normUdid(d.udid);
      if (u === keep) continue;
      if (!forceCloseActiveViewers && this.getViewerCount(u) > 0) {
        protectedDevices.push({ udid: u, name: d.name, viewerCount: this.getViewerCount(u) });
        continue;
      }
      try {
        this._stopSession(u, { closeInput: true });
        await execFileAsync("/usr/bin/xcrun", ["simctl", "shutdown", u], { timeout: 20_000 });
        closed.push({ udid: u, name: d.name });
      } catch {}
    }
    this.invalidateDevicesCache();
    return { ok: true, kept: keep, closed, protectedDevices };
  }

  async deleteDevice(udid) {
    const target = this._normUdid(udid);
    if (!target) throw new Error("无效的模拟器 UDID");
    this._stopSession(target, { closeInput: true });
    this.sessions.delete(target);
    this.unbindProject({ udid: target });
    try {
      await execFileAsync("/usr/bin/xcrun", ["simctl", "shutdown", target], { timeout: 15_000 });
    } catch {}
    await execFileAsync("/usr/bin/xcrun", ["simctl", "delete", target], { timeout: 20_000 });
    this.invalidateDevicesCache();
    if (this.defaultUDID === target) this.defaultUDID = "";
    return { ok: true, deleted: target };
  }

  // 刷新指定模拟器的捕获与输入连接（绝不中断其他项目窗口正在运行的模拟器会话）
  async refreshConnection({ hardReboot = false, udid = "" } = {}) {
    let target = this._normUdid(udid);
    if (!target) {
      try { target = await this.resolveTargetUDID(""); } catch { target = ""; }
    }

    if (target) {
      this._stopSession(target, { closeInput: true });
      const sess = this.sessions.get(target);
      if (sess) {
        sess.latestFrame = null;
        sess.frameSeq = 0;
      }
    }

    if (hardReboot) {
      try {
        if (!target) target = await this.resolveTargetUDID("");
        await execFileAsync("/usr/bin/xcrun", ["simctl", "shutdown", target], { timeout: 20_000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 600));
        const booted = await this.bootDevice(target);
        target = this._normUdid(booted.udid);
      } catch {
        const booted = await this.bootDevice("").catch(() => null);
        target = this._normUdid(booted?.udid || "");
      }
    }

    this.invalidateDevicesCache();
    if (target) {
      await this.ensureStreaming(target).catch(() => {});
      await this.ensureInput(target).catch(() => {});
    }
    return { ok: true, hardReboot, target };
  }

  // ============================================================================
  // 极速瘦身、录屏与跨页评审单
  // ============================================================================

  async getSlimInfo(udid) {
    try {
      const target = await this.resolveTargetUDID(udid);
      const status = getSlimStatus(target);
      const inputBin = path.join(this.binDir, "sim-input");
      const stats = await measureSimulatorStats(target, inputBin);
      return { ok: true, ...status, stats };
    } catch {
      return {
        ok: false,
        isSlim: false,
        disabledCount: 0,
        managedTotal: getAllManagedLabels().size,
        categories: SLIM_CATEGORIES.map((c) => ({ id: c.id, name: c.name, approxMB: c.approxMB, disabled: false })),
        stats: { ok: false, processCount: 0, memoryMB: 0 },
      };
    }
  }

  async setSlimMode({ udid = "", enable = true, exceptCategories = [], reboot = true } = {}) {
    const target = await this.resolveTargetUDID(udid);
    const { inputBin } = await this.ensureBinaries().catch(() => ({ inputBin: path.join(this.binDir, "sim-input") }));
    const beforeStats = await measureSimulatorStats(target, inputBin);

    if (reboot) {
      this._stopSession(target, { closeInput: true });
      await this._simctl(["shutdown", target], { timeout: 20_000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }

    const managed = [...getAllManagedLabels()];
    if (enable) {
      const desired = computeDesiredDisabled(exceptCategories);
      const toDisable = managed.filter((l) => desired.has(l));
      const toEnable = managed.filter((l) => !desired.has(l));
      writeDisabledStore(target, toDisable, toEnable);
    } else {
      writeDisabledStore(target, [], managed);
    }

    if (reboot) {
      await this.bootDevice(target);
      this.invalidateDevicesCache();
      await this.ensureStreaming(target).catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
    }

    const status = getSlimStatus(target);
    const afterStats = await measureSimulatorStats(target, inputBin);
    return { ok: true, enable, udid: target, status, beforeStats, afterStats };
  }

  saveRecording({ storyboardDataUrl, videoBase64, videoMimeType = "video/webm", meta = {} }) {
    const id = `rec-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    let storyboard = null;
    let videoPath = "";

    if (storyboardDataUrl) {
      const m = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(storyboardDataUrl);
      if (m) {
        const ext = m[1] === "image/jpeg" ? "jpg" : "png";
        const filePath = path.join(this.recordingDir, `${id}-storyboard.${ext}`);
        const bytes = Buffer.from(m[2], "base64");
        fs.writeFileSync(filePath, bytes);
        const shotMeta = {
          id,
          path: filePath,
          mimeType: m[1],
          label: "iOS Simulator 框选录屏分镜",
          timestamp: Date.now(),
          size: bytes.length,
        };
        this.savedScreenshots.set(id, shotMeta);
        storyboard = { ...shotMeta, uri: `sim://screenshot/${id}` };
      }
    }

    if (videoBase64) {
      const ext = videoMimeType.includes("mp4") ? "mp4" : "webm";
      videoPath = path.join(this.recordingDir, `${id}.${ext}`);
      fs.writeFileSync(videoPath, Buffer.from(videoBase64, "base64"));
    }

    return { ok: true, id, storyboard, videoPath, meta };
  }

  _loadReviews() {
    try {
      if (!fs.existsSync(this.reviewsFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.reviewsFile, "utf8"));
      if (!Array.isArray(parsed)) return [];
      for (const r of parsed) {
        if (r.imageId && r.imagePath && fs.existsSync(r.imagePath)) {
          this.savedScreenshots.set(r.imageId, {
            id: r.imageId,
            path: r.imagePath,
            mimeType: "image/png",
            label: r.title || "UI 评审截图",
            timestamp: r.createdAt || Date.now(),
          });
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  _saveReviews() {
    try {
      fs.writeFileSync(this.reviewsFile, JSON.stringify(this.reviews, null, 2), "utf8");
    } catch {}
  }

  listReviews() {
    return this.reviews;
  }

  addReview({ title, imageDataUrl, thumbDataUrl = "", items = [], strokeCount = 0, deviceName = "", deviceUDID = "", appearance = "light" }) {
    let imageId = "";
    let imagePath = "";
    let imageUri = "";
    if (imageDataUrl) {
      const saved = this.saveAnnotatedImage(imageDataUrl, title || "UI 评审截图");
      imageId = saved.id;
      imagePath = saved.path;
      imageUri = `sim://screenshot/${saved.id}`;
    }
    const safeThumb = typeof thumbDataUrl === "string" && thumbDataUrl.startsWith("data:image/") && thumbDataUrl.length < 32_000
      ? thumbDataUrl
      : "";
    const entry = {
      id: `rev-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`,
      title: title || items[0]?.comment?.slice(0, 24) || `页面评审 (${items.length} 处标注)`,
      status: "open",
      createdAt: Date.now(),
      deviceName: deviceName || "iOS Simulator",
      deviceUDID: this._normUdid(deviceUDID),
      appearance,
      strokeCount,
      items,
      imageId,
      imagePath,
      imageUri,
      thumbDataUrl: safeThumb,
    };
    this.reviews.unshift(entry);
    if (this.reviews.length > 50) this.reviews = this.reviews.slice(0, 50);
    this._saveReviews();
    return entry;
  }

  toggleReviewStatus(id) {
    const item = this.reviews.find((r) => r.id === id);
    if (!item) return null;
    item.status = item.status === "resolved" ? "open" : "resolved";
    this._saveReviews();
    return item;
  }

  deleteReview(id) {
    this.reviews = this.reviews.filter((r) => r.id !== id);
    this._saveReviews();
    return { ok: true };
  }

  clearResolvedReviews() {
    this.reviews = this.reviews.filter((r) => r.status !== "resolved");
    this._saveReviews();
    return { ok: true };
  }

  setAnnotations(annotations, udid = "") {
    const key = this._normUdid(udid) || this._normUdid(this.defaultUDID);
    const sess = key ? this._getOrCreateSession(key) : null;
    if (sess) sess.annotations = Array.isArray(annotations) ? annotations : [];
  }

  // ============================================================================
  // Vision OCR 与 UI 元素检测（按会话隔离 lastOcrItems，防止两个项目的 @t1 引用串台！）
  // ============================================================================

  async _execVision(visionBin, baseArgs) {
    if (this.accurateOcrSupported !== false) {
      try {
        const { stdout } = await execFileAsync(visionBin, [...baseArgs, "--accurate"], {
          maxBuffer: 8 * 1024 * 1024,
          timeout: 2500,
        });
        this.accurateOcrSupported = true;
        return JSON.parse(stdout);
      } catch {
        this.accurateOcrSupported = false;
      }
    }
    const { stdout } = await execFileAsync(visionBin, baseArgs, {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 15_000,
    });
    return JSON.parse(stdout);
  }

  async inspectScreen(udid, { som = false, grid = false, useLiveFrame = true } = {}) {
    const target = await this.resolveTargetUDID(udid);
    const sess = this._getOrCreateSession(target);
    const { visionBin } = await this.ensureBinaries();
    let imgPath = "";
    let cleanupTmp = false;

    if (useLiveFrame && sess.latestFrame && Date.now() - sess.latestFrameTime < 3000) {
      imgPath = path.join(this.screenshotDir, `ocr-live-${target.slice(0, 8)}-${Date.now()}.jpg`);
      fs.writeFileSync(imgPath, sess.latestFrame);
      cleanupTmp = true;
    } else {
      const shot = await this.takeScreenshot(target, { format: "jpeg" });
      imgPath = shot.path;
    }

    const args = [];
    let outOverlayPath = "";
    if (som || grid) {
      outOverlayPath = path.join(this.screenshotDir, `som-${Date.now()}-${crypto.randomBytes(2).toString("hex")}.jpg`);
      args.push("som", imgPath, outOverlayPath);
      if (grid) args.push("--grid");
      if (!som) args.push("--no-som");
    } else {
      args.push("ocr", imgPath);
    }

    try {
      const parsed = await this._execVision(visionBin, args);
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      sess.lastOcrItems = items;

      let overlayBase64 = "";
      if (outOverlayPath && fs.existsSync(outOverlayPath)) {
        overlayBase64 = fs.readFileSync(outOverlayPath).toString("base64");
      }

      return {
        udid: target,
        items,
        ocrMode: parsed.ocrMode || "fast",
        width: parsed.width || 0,
        height: parsed.height || 0,
        overlayPath: outOverlayPath,
        overlayBase64,
        mimeType: "image/jpeg",
      };
    } finally {
      if (cleanupTmp && imgPath && fs.existsSync(imgPath)) {
        try { fs.unlinkSync(imgPath); } catch {}
      }
    }
  }

  async inspectUIElements(udid) {
    const target = await this.resolveTargetUDID(udid);
    const sess = this._getOrCreateSession(target);
    const { visionBin } = await this.ensureBinaries();
    let imgPath = "";
    let cleanupTmp = false;

    if (sess.latestFrame && Date.now() - sess.latestFrameTime < 4000) {
      imgPath = path.join(this.screenshotDir, `elem-live-${target.slice(0, 8)}-${Date.now()}.jpg`);
      fs.writeFileSync(imgPath, sess.latestFrame);
      cleanupTmp = true;
    } else {
      const shot = await this.takeScreenshot(target, { format: "jpeg" });
      imgPath = shot.path;
    }

    try {
      const parsed = await this._execVision(visionBin, ["elements", imgPath]);
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      sess.lastOcrItems = items;
      return {
        ok: true,
        udid: target,
        ocrMode: parsed.ocrMode || "fast",
        elements: items,
        pointWidth: sess.streamMeta.pointWidth || 393,
        pointHeight: sess.streamMeta.pointHeight || 852,
      };
    } finally {
      if (cleanupTmp && imgPath && fs.existsSync(imgPath)) {
        try { fs.unlinkSync(imgPath); } catch {}
      }
    }
  }

  async resolveTargetByTextOrRef({ ref, text, index = 0, udid } = {}) {
    const target = await this.resolveTargetUDID(udid);
    const sess = this._getOrCreateSession(target);

    if (ref) {
      const normRef = ref.startsWith("@") ? ref.toLowerCase() : `@${ref.toLowerCase()}`;
      if (!sess.lastOcrItems.length) {
        await this.inspectScreen(target, { som: false, grid: false });
      }
      const found = sess.lastOcrItems.find((it) => it.ref.toLowerCase() === normRef);
      if (!found) {
        throw new Error(`未在设备 ${target} 上找到引用 ${ref}（请先调用 sim_inspect_screen 刷新该设备的元素编号）`);
      }
      return { x: found.x, y: found.y, matchedText: found.text, ref: found.ref };
    }

    if (text) {
      const { items } = await this.inspectScreen(target, { som: false, grid: false });
      const needle = text.trim().toLowerCase();
      let matches = items.filter((it) => it.text.trim().toLowerCase() === needle);
      if (!matches.length) {
        matches = items.filter((it) => it.text.toLowerCase().includes(needle));
      }
      if (!matches.length) {
        const preview = items.slice(0, 12).map((i) => `${i.ref}:"${i.text}"`).join(", ");
        throw new Error(`设备 ${target} 屏幕上未找到文字 "${text}"。当前可见文字：${preview || "(无)"}`);
      }
      const picked = matches[Math.min(Math.max(0, index), matches.length - 1)];
      return { x: picked.x, y: picked.y, matchedText: picked.text, ref: picked.ref };
    }

    return null;
  }

  async waitForText({ text, disappear = false, timeoutMs = 8000, intervalMs = 450, udid } = {}) {
    const target = await this.resolveTargetUDID(udid);
    const start = Date.now();
    const needle = String(text || "").trim().toLowerCase();
    while (Date.now() - start < timeoutMs) {
      const { items } = await this.inspectScreen(target, { som: false, grid: false });
      const found = items.find((it) => it.text.toLowerCase().includes(needle));
      if (!disappear && found) {
        return { matched: true, elapsedMs: Date.now() - start, item: found };
      }
      if (disappear && !found) {
        return { matched: true, elapsedMs: Date.now() - start, item: null };
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return { matched: false, elapsedMs: Date.now() - start, item: null };
  }

  // ============================================================================
  // Per-UDID 独立流捕获与 HID 输入进程管理
  // ============================================================================

  setQuality(q, udid = "") {
    const val = Math.min(0.95, Math.max(0.25, Number(q) || 0.68));
    this.quality = val;
    const key = this._normUdid(udid);
    const targets = key && this.sessions.has(key) ? [this.sessions.get(key)] : [...this.sessions.values()];
    for (const sess of targets) {
      sess.quality = val;
      if (sess.captureProc && sess.captureProc.stdin && !sess.captureProc.killed) {
        sess.captureProc.stdin.write(JSON.stringify({ cmd: "quality", value: val }) + "\n");
      }
    }
  }

  setMaxFps(fps, udid = "") {
    const val = Math.min(60, Math.max(5, Number(fps) || 60));
    this.maxFps = val;
    const key = this._normUdid(udid);
    const targets = key && this.sessions.has(key) ? [this.sessions.get(key)] : [...this.sessions.values()];
    for (const sess of targets) {
      sess.maxFps = val;
      if (sess.captureProc && sess.captureProc.stdin && !sess.captureProc.killed) {
        sess.captureProc.stdin.write(JSON.stringify({ cmd: "fps", value: val }) + "\n");
      }
    }
  }

  setMaxWidth(widthPx, udid = "") {
    const val = widthPx > 0 ? Math.max(540, Math.round(widthPx * 1.15)) : 0;
    const key = this._normUdid(udid) || this._normUdid(this.defaultUDID);
    const sess = key ? this._getOrCreateSession(key) : null;
    if (!sess) return;
    if (Math.abs(val - sess.maxWidth) < 40 && sess.maxWidth > 0) return;
    sess.maxWidth = val;
    if (sess.captureProc && sess.captureProc.stdin && !sess.captureProc.killed) {
      sess.captureProc.stdin.write(JSON.stringify({ cmd: "maxWidth", value: val }) + "\n");
    }
  }

  notifyActivity(udid = "") {
    const key = this._normUdid(udid) || this._normUdid(this.defaultUDID);
    const sess = key ? this.sessions.get(key) : null;
    if (!sess) return;
    const now = Date.now();
    if (now - sess.lastActivityNotify < 250) return;
    sess.lastActivityNotify = now;
    if (sess.captureProc && sess.captureProc.stdin && !sess.captureProc.killed) {
      sess.captureProc.stdin.write('{"cmd":"activity"}\n');
    }
  }

  // 为指定 UDID 启动专属无头帧捕获进程（若未指定则自动选择有屏健康设备）
  async ensureStreaming(udid = "") {
    let target = this._normUdid(udid);
    if (!target) {
      target = await this.resolveTargetUDID("");
    }
    const sess = this._getOrCreateSession(target);
    if (sess.captureProc && !sess.captureProc.killed) return sess;
    if (sess._streamingPromise) return sess._streamingPromise;
    sess._streamingPromise = this._doStartSessionStreaming(sess).finally(() => {
      sess._streamingPromise = null;
    });
    return sess._streamingPromise;
  }

  async _doStartSessionStreaming(sess) {
    if (sess.captureProc && !sess.captureProc.killed) return sess;
    const { captureBin } = await this.ensureBinaries();
    if (sess.captureProc && !sess.captureProc.killed) return sess;

    const initialMaxW = sess.maxWidth > 0 ? sess.maxWidth : 820;
    const args = [
      "--udid", sess.udid,
      "--quality", String(sess.quality),
      "--max-fps", String(sess.maxFps),
      "--max-width", String(initialMaxW),
    ];

    const proc = spawn(captureBin, args, { stdio: ["pipe", "pipe", "pipe"] });
    sess.captureProc = proc;

    const chunks = [];
    let totalBytes = 0;
    let expectedLen = -1;

    const readExact = (n) => {
      if (chunks.length === 1 && chunks[0].length === n) {
        totalBytes -= n;
        return chunks.shift();
      }
      const out = Buffer.allocUnsafe(n);
      let offset = 0;
      while (offset < n) {
        const head = chunks[0];
        const take = Math.min(head.length, n - offset);
        head.copy(out, offset, 0, take);
        offset += take;
        if (take === head.length) chunks.shift();
        else chunks[0] = head.subarray(take);
      }
      totalBytes -= n;
      return out;
    };

    proc.stdout.on("data", (chunk) => {
      chunks.push(chunk);
      totalBytes += chunk.length;
      while (true) {
        if (expectedLen < 0) {
          if (totalBytes < 4) break;
          const hdr = readExact(4);
          expectedLen = hdr.readUInt32BE(0);
          if (expectedLen === 0 || expectedLen > 20 * 1024 * 1024) {
            chunks.length = 0;
            totalBytes = 0;
            expectedLen = -1;
            break;
          }
        }
        if (totalBytes < expectedLen) break;
        const jpeg = readExact(expectedLen);
        expectedLen = -1;
        sess.latestFrame = jpeg;
        sess.latestFrameTime = Date.now();
        sess.frameSeq += 1;
        this._broadcastFrameToSession(sess, jpeg);
      }
    });

    let errBuf = "";
    proc.stderr.on("data", (chunk) => {
      errBuf += chunk.toString("utf8");
      const lines = errBuf.split("\n");
      errBuf = lines.pop() || "";
      for (const line of lines) {
        const idx = line.indexOf("[sim-capture] ");
        if (idx === -1) continue;
        const payload = line.slice(idx + "[sim-capture] ".length).trim();
        if (!payload.startsWith("{")) continue;
        try {
          const evt = JSON.parse(payload);
          if (evt.type === "stream-started") {
            sess.hasNoDisplay = false;
            sess.streamMeta = {
              ...sess.streamMeta,
              status: "streaming",
              deviceUDID: sess.udid,
              deviceName: evt.deviceName || "iOS Simulator",
              pixelWidth: evt.pixelWidth || 0,
              pixelHeight: evt.pixelHeight || 0,
              pointWidth: evt.pointWidth || 0,
              pointHeight: evt.pointHeight || 0,
              scale: evt.scale || 3,
              error: "",
            };
            if (!this.defaultUDID) this.defaultUDID = sess.udid;
            this._broadcastJsonToSession(sess, { type: "meta", data: sess.streamMeta });
          } else if (evt.type === "stats") {
            sess.streamMeta.fps = evt.fps || 0;
            sess.streamMeta.frameBytes = evt.frameBytes || 0;
            this._broadcastJsonToSession(sess, { type: "stats", fps: evt.fps, frameBytes: evt.frameBytes });
          } else if (evt.type === "no-booted-device") {
            sess.streamMeta.status = "no-booted-device";
            sess.streamMeta.fps = 0;
            sess.latestFrame = null;
            this._broadcastJsonToSession(sess, { type: "meta", data: sess.streamMeta });
          } else if (evt.type === "waiting-display") {
            sess.hasNoDisplay = true;
            sess.streamMeta.status = "waiting-display";
            this._broadcastJsonToSession(sess, { type: "meta", data: sess.streamMeta });
          } else if (evt.type === "error") {
            sess.streamMeta.status = "error";
            sess.streamMeta.error = evt.message || evt.code;
            this._broadcastJsonToSession(sess, { type: "meta", data: sess.streamMeta });
          }
        } catch {}
      }
    });

    proc.on("exit", () => {
      if (sess.captureProc === proc) {
        sess.captureProc = null;
        sess.streamMeta.status = "idle";
      }
    });

    return sess;
  }

  // 为指定 UDID 启动专属无头 HID 输入进程（不同模拟器的触摸与键盘完全物理隔离！）
  async ensureInput(udid = "") {
    let target = this._normUdid(udid);
    if (!target) {
      target = await this.resolveTargetUDID("");
    }
    const sess = this._getOrCreateSession(target);
    if (sess.inputProc && !sess.inputProc.killed) return sess;
    if (sess._inputPromise) return sess._inputPromise;
    sess._inputPromise = (async () => {
      const { inputBin } = await this.ensureBinaries();
      if (sess.inputProc && !sess.inputProc.killed) return sess;
      const proc = spawn(inputBin, [sess.udid], { stdio: ["pipe", "ignore", "pipe"] });
      sess.inputProc = proc;
      proc.stderr.on("data", (chunk) => {
        const line = chunk.toString("utf8").trim();
        if (line) sess.lastInputLog = line;
      });
      proc.on("exit", () => {
        if (sess.inputProc === proc) sess.inputProc = null;
      });
      return sess;
    })().finally(() => {
      sess._inputPromise = null;
    });
    return sess._inputPromise;
  }

  async sendInput(event, udid = "") {
    if (!event || typeof event !== "object") return;
    const target = this._normUdid(udid) || (await this.resolveTargetUDID(""));
    this.notifyActivity(target);
    const sess = await this.ensureInput(target);
    if (sess?.inputProc && sess.inputProc.stdin && !sess.inputProc.killed) {
      sess.inputProc.stdin.write(JSON.stringify(event) + "\n");
    }
  }

  async typeText(text, udid) {
    if (!text) return;
    const target = await this.resolveTargetUDID(udid);
    const isPureAscii = [...text].every((ch) => ASCII_TO_HID.has(ch));
    if (isPureAscii && text.length <= 64) {
      for (const ch of text) {
        const entry = ASCII_TO_HID.get(ch);
        if (!entry) continue;
        await this.sendInput(
          { type: "key-tap", usage: entry.usage, modifiers: entry.shift ? [225] : [] },
          target
        );
        await new Promise((r) => setTimeout(r, 18));
      }
    } else {
      await this.pasteToSimulator(text, target);
      await new Promise((r) => setTimeout(r, 60));
      await this.sendInput({ type: "key-tap", usage: 25, modifiers: [227] }, target);
    }
  }

  async shake(udid) {
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["spawn", target, "notifyutil", "-p", "com.apple.UIKit.SimulatorShake"], { timeout: 5000 });
    return { ok: true, udid: target };
  }

  async setAppearance(mode, udid) {
    const target = await this.resolveTargetUDID(udid);
    const val = mode === "dark" ? "dark" : "light";
    await this._simctl(["ui", target, "appearance", val], { timeout: 5000 });
    return { ok: true, appearance: val, udid: target };
  }

  async getAppearance(udid) {
    const target = await this.resolveTargetUDID(udid);
    try {
      const { stdout } = await this._simctl(["ui", target, "appearance"], { timeout: 1500 });
      return stdout.trim() || "light";
    } catch {
      return "light";
    }
  }

  _simctl(args, opts = {}) {
    return execFileAsync("/usr/bin/xcrun", ["simctl", ...args], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000,
      ...opts,
    });
  }

  _pruneStorage() {
    const protectedPaths = new Set((this.reviews || []).map((r) => r.imagePath).filter(Boolean));
    this._pruneDir(this.screenshotDir, 25, protectedPaths);
    this._pruneDir(this.recordingDir, 15, protectedPaths);
  }

  _pruneDir(dir, maxFiles, protectedPaths) {
    try {
      const entries = fs
        .readdirSync(dir)
        .map((name) => {
          const full = path.join(dir, name);
          try {
            const st = fs.statSync(full);
            return st.isFile() ? { full, mtime: st.mtimeMs } : null;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);

      for (const item of entries.slice(maxFiles)) {
        if (protectedPaths.has(item.full)) continue;
        try { fs.unlinkSync(item.full); } catch {}
      }
    } catch {}
  }

  async openUrl(url, udid) {
    const clean = String(url || "").trim();
    if (!URL_SCHEME_RE.test(clean)) {
      throw new Error("无效的 URL 格式，需包含协议头（如 https:// 或 myapp://）");
    }
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["openurl", target, clean]);
    return { ok: true, url: clean, udid: target };
  }

  async setLocation(lat, lon, udid) {
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["location", target, "set", `${lat},${lon}`], { timeout: 5000 });
    return { ok: true, lat, lon, udid: target };
  }

  async clearLocation(udid) {
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["location", target, "clear"], { timeout: 5000 });
    return { ok: true, udid: target };
  }

  async setStatusBarDemo(enabled, udid) {
    const target = await this.resolveTargetUDID(udid);
    if (enabled) {
      await this._simctl(
        [
          "status_bar", target, "override",
          "--time", "9:41", "--dataNetwork", "wifi", "--wifiMode", "active", "--wifiBars", "3",
          "--cellularMode", "active", "--cellularBars", "4", "--batteryState", "charged", "--batteryLevel", "100",
        ],
        { timeout: 5000 }
      );
    } else {
      await this._simctl(["status_bar", target, "clear"], { timeout: 5000 });
    }
    return { ok: true, enabled, udid: target };
  }

  async pasteToSimulator(text, udid) {
    const target = await this.resolveTargetUDID(udid);
    await new Promise((resolve, reject) => {
      const p = spawn("/usr/bin/xcrun", ["simctl", "pbcopy", target], { stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d.toString("utf8")));
      p.on("error", reject);
      p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(err || `pbcopy exited ${code}`))));
      p.stdin.end(text, "utf8");
    });
    return { ok: true, length: text.length, udid: target };
  }

  async copyFromSimulator(udid) {
    const target = await this.resolveTargetUDID(udid);
    const { stdout } = await this._simctl(["pbpaste", target], {
      maxBuffer: 2 * 1024 * 1024,
      timeout: 4000,
    });
    return { ok: true, text: stdout, udid: target };
  }

  async listApps(udid) {
    const target = await this.resolveTargetUDID(udid);
    const { stdout } = await this._simctl(["listapps", target], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 8000,
    });
    const jsonText = await new Promise((resolve, reject) => {
      const p = spawn("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d.toString("utf8")));
      p.stderr.on("data", (d) => (err += d.toString("utf8")));
      p.on("error", reject);
      p.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(err || `plutil exited ${code}`))));
      p.stdin.end(stdout, "utf8");
    });

    const parsed = JSON.parse(jsonText);
    const apps = [];
    for (const [bundleId, info] of Object.entries(parsed)) {
      if (info.ApplicationType === "User") {
        apps.push({
          bundleId,
          name: info.CFBundleDisplayName || info.CFBundleName || bundleId,
          version: info.CFBundleShortVersionString || info.CFBundleVersion || "",
        });
      }
    }
    apps.sort((a, b) => a.name.localeCompare(b.name));
    return apps;
  }

  async launchApp(bundleId, udid) {
    if (!BUNDLE_ID_RE.test(String(bundleId || ""))) throw new Error("无效的 Bundle ID");
    const target = await this.resolveTargetUDID(udid);
    const { stdout } = await this._simctl(["launch", target, bundleId]);
    return { ok: true, bundleId, udid: target, output: stdout.trim() };
  }

  async terminateApp(bundleId, udid) {
    if (!BUNDLE_ID_RE.test(String(bundleId || ""))) throw new Error("无效的 Bundle ID");
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["terminate", target, bundleId]);
    return { ok: true, bundleId, udid: target };
  }

  async installApp(appPath, udid) {
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["install", target, appPath], { timeout: 60_000 });
    return { ok: true, appPath, udid: target };
  }

  async takeScreenshot(udid, { format = "png" } = {}) {
    const target = await this.resolveTargetUDID(udid);
    const sess = this._getOrCreateSession(target);
    const id = `shot-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    let ext = format === "jpeg" ? "jpg" : "png";
    let filePath = path.join(this.screenshotDir, `${id}.${ext}`);
    let mimeType = format === "jpeg" ? "image/jpeg" : "image/png";

    try {
      await this._simctl(["io", target, "screenshot", `--type=${format}`, filePath], { timeout: 15_000 });
    } catch (err) {
      const msg = String(err?.stderr || err?.message || "");
      if (msg.includes("display port") || msg.includes("Invalid argument")) {
        let recovered = false;
        for (const disp of ["internal", "external"]) {
          try {
            await this._simctl(["io", target, "screenshot", `--display=${disp}`, `--type=${format}`, filePath], {
              timeout: 15_000,
            });
            recovered = true;
            break;
          } catch {}
        }
        if (!recovered) {
          await this.ensureStreaming(target).catch(() => {});
          if (!sess.latestFrame) {
            await new Promise((r) => setTimeout(r, 900));
          }
          if (!sess.latestFrame) throw err;
          ext = "jpg";
          mimeType = "image/jpeg";
          filePath = path.join(this.screenshotDir, `${id}.jpg`);
          fs.writeFileSync(filePath, sess.latestFrame);
        }
      } else {
        throw err;
      }
    }

    const bytes = fs.readFileSync(filePath);
    const meta = {
      id,
      path: filePath,
      mimeType,
      udid: target,
      deviceName: sess.streamMeta.deviceName || target,
      timestamp: Date.now(),
      size: bytes.length,
    };
    this.savedScreenshots.set(id, meta);
    if (this.savedScreenshots.size > 25) {
      const oldestKey = this.savedScreenshots.keys().next().value;
      this.savedScreenshots.delete(oldestKey);
    }
    this._pruneStorage();
    return { ...meta, base64: bytes.toString("base64") };
  }

  saveAnnotatedImage(dataUrl, label = "annotated") {
    const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(dataUrl || "");
    if (!match) throw new Error("无效的图片数据格式");
    const mimeType = match[1];
    const ext = mimeType === "image/jpeg" ? "jpg" : "png";
    const id = `ann-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const filePath = path.join(this.screenshotDir, `${id}.${ext}`);
    const bytes = Buffer.from(match[2], "base64");
    fs.writeFileSync(filePath, bytes);
    const meta = { id, path: filePath, mimeType, label, timestamp: Date.now(), size: bytes.length };
    this.savedScreenshots.set(id, meta);
    return meta;
  }

  async getRecentLogs(udid, { processName = "", lastSeconds = 30, limit = 80 } = {}) {
    const target = await this.resolveTargetUDID(udid);
    const args = [
      "simctl", "spawn", target, "log", "show",
      "--style", "compact",
      "--last", `${Math.min(300, Math.max(5, lastSeconds))}s`,
    ];
    if (processName) {
      args.push("--predicate", `process == "${processName.replace(/"/g, "")}"`);
    }
    const { stdout } = await execFileAsync("/usr/bin/xcrun", args, {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 15_000,
    });
    const lines = stdout.trim().split("\n");
    return lines.slice(-limit).join("\n");
  }

  dispose() {
    for (const u of [...this.sessions.keys()]) {
      this._stopSession(u, { closeInput: true });
    }
    this.sessions.clear();
    if (this.wss) {
      try { this.wss.close(); } catch {}
    }
    if (this.httpServer) {
      try { this.httpServer.close(); } catch {}
    }
  }
}
