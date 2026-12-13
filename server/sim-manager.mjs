// sim-manager.mjs
// 核心模拟器管理器：负责原生 helper 编译缓存、CoreSimulator 帧流、HID 输入、simctl 调试工具箱以及本地 WebSocket 实时流服务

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

// ASCII 字符到 USB HID Usage Code 的映射表（用于 sim_type 文本输入）
const ASCII_TO_HID = (() => {
  const map = new Map();
  // a-z -> 4..29
  for (let i = 0; i < 26; i++) {
    map.set(String.fromCharCode(97 + i), { usage: 4 + i, shift: false });
    map.set(String.fromCharCode(65 + i), { usage: 4 + i, shift: true });
  }
  // 1-9 -> 30..38, 0 -> 39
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

    fs.mkdirSync(this.binDir, { recursive: true });
    fs.mkdirSync(this.screenshotDir, { recursive: true });
    fs.mkdirSync(this.recordingDir, { recursive: true });

    // 标注与截图索引必须在 _loadReviews() 之前初始化
    this.annotations = [];
    this.savedScreenshots = new Map(); // id -> { path, mimeType, deviceName, timestamp }
    this.lastOcrItems = [];
    this.accurateOcrSupported = null; // null=未探测, true=支持精准中文, false=已熔断降级 .fast

    this.reviews = this._loadReviews();
    // 启动时自动清理过期的历史截图与录屏，防止磁盘无限膨胀
    this._pruneStorage();

    // 运行时进程与帧状态
    this.captureProc = null;
    this.inputProc = null;
    this.targetUDID = "";
    this.quality = 0.72;
    this.maxFps = 60;
    this.maxWidth = 0; // 0 = 原生全分辨率，由前端按实际物理视口上报
    this.latestFrame = null; // Buffer (JPEG)
    this.latestFrameTime = 0;
    this.frameSeq = 0;
    this.lastActivityNotify = 0;
    this._compilePromise = null;
    this._streamingPromise = null;
    this._inputPromise = null;
    this._devicesCache = null;
    this._devicesCacheAt = 0;
    this._listDevicesPromise = null;
    this._cachedXcodePath = "";
    this.streamMeta = {
      status: "idle", // idle | streaming | no-booted-device | waiting-display | error
      deviceUDID: "",
      deviceName: "",
      pixelWidth: 0,
      pixelHeight: 0,
      pointWidth: 0,
      pointHeight: 0,
      scale: 3,
      fps: 0,
      frameBytes: 0,
      error: "",
    };

    // 本地高速 WebSocket 桥接服务
    this.wsToken = crypto.randomBytes(24).toString("hex");
    this.httpServer = null;
    this.wss = null;
    this.wsPort = 0;
    this.wsClients = new Set();
    this.idleStopTimer = null;
  }

  // 启动本地 127.0.0.1 WebSocket 服务
  async startBridgeServer() {
    if (this.httpServer) return { port: this.wsPort, token: this.wsToken };

    this.httpServer = http.createServer((req, res) => {
      // 健康检查接口
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: this.streamMeta.status }));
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

      this.wsClients.add(ws);
      this._cancelIdleStop();

      // 立即同步当前状态和最新帧
      this._sendJsonToClient(ws, { type: "meta", data: this.streamMeta });
      if (this.latestFrame) {
        ws.send(this.latestFrame, { binary: true });
      }

      // 确保捕获进程与 HID 输入进程提前预热就绪（消除首次触控/滑动冷启动积压延迟）
      this.ensureStreaming().catch((err) => {
        this._sendJsonToClient(ws, { type: "error", message: String(err?.message || err) });
      });
      this.ensureInput().catch(() => {});

      ws.on("message", async (raw) => {
        try {
          const msg = JSON.parse(raw.toString("utf8"));
          await this._handleWsMessage(ws, msg);
        } catch {
          // 忽略格式错误消息
        }
      });

      ws.on("close", () => {
        this.wsClients.delete(ws);
        if (this.wsClients.size === 0) {
          this._scheduleIdleStop();
        }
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
    if (msg.type === "input") {
      this.notifyActivity();
      await this.sendInput(msg.event);
    } else if (msg.type === "viewport" && typeof msg.width === "number") {
      this.setMaxWidth(msg.width);
    } else if (msg.type === "config") {
      if (typeof msg.quality === "number") this.setQuality(msg.quality);
      if (typeof msg.fps === "number") this.setMaxFps(msg.fps);
    } else if (msg.type === "ping") {
      this._sendJsonToClient(ws, { type: "pong", ts: msg.ts });
    }
  }

  // 广播 AI Agent 的操作，供右侧栏实时渲染蓝色轨迹与标签
  broadcastAgentAction(action) {
    this._broadcastJson({ type: "agent-action", action, ts: Date.now() });
  }

  // 将逻辑点坐标或归一化坐标统一换算为 0..1 归一化比例
  normalizeCoords({ x, y, pointX, pointY }) {
    const pw = this.streamMeta.pointWidth || 393;
    const ph = this.streamMeta.pointHeight || 852;
    const nx = typeof x === "number" ? x : typeof pointX === "number" ? pointX / pw : 0.5;
    const ny = typeof y === "number" ? y : typeof pointY === "number" ? pointY / ph : 0.5;
    return {
      x: Math.min(1, Math.max(0, nx)),
      y: Math.min(1, Math.max(0, ny)),
    };
  }

  // 等待画面连续 quietMs 无新帧更新（转场动画/渲染稳定检测；若无帧流则 650ms 快速短路避免空等）
  async waitSettled({ quietMs = 260, timeoutMs = 4000 } = {}) {
    await this.ensureStreaming().catch(() => {});
    const start = Date.now();
    await new Promise((r) => setTimeout(r, 120));
    while (Date.now() - start < timeoutMs) {
      const elapsed = Date.now() - start;
      if (this.latestFrameTime === 0 && elapsed >= 650) {
        return { settled: false, elapsedMs: elapsed };
      }
      const idleFor = Date.now() - this.latestFrameTime;
      if (this.latestFrameTime > 0 && idleFor >= quietMs) {
        return { settled: true, elapsedMs: elapsed };
      }
      await new Promise((r) => setTimeout(r, 55));
    }
    return { settled: false, elapsedMs: Date.now() - start };
  }

  _sendJsonToClient(ws, payload) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    }
  }

  _broadcastJson(payload) {
    const text = JSON.stringify(payload);
    for (const ws of this.wsClients) {
      if (ws.readyState === 1) ws.send(text);
    }
  }

  _broadcastFrame(jpegBuffer) {
    for (const ws of this.wsClients) {
      // 如果客户端缓冲积压（超过 512KB），跳过该帧以保持极低延迟
      if (ws.readyState === 1 && ws.bufferedAmount < 512 * 1024) {
        ws.send(jpegBuffer, { binary: true });
      }
    }
  }

  _scheduleIdleStop() {
    this._cancelIdleStop();
    this.idleStopTimer = setTimeout(() => {
      if (this.wsClients.size === 0) {
        this.stopCapture();
      }
    }, 30_000);
  }

  _cancelIdleStop() {
    if (this.idleStopTimer) {
      clearTimeout(this.idleStopTimer);
      this.idleStopTimer = null;
    }
  }

  // 编译并缓存原生二进制助手（单飞锁防止并发重复编译）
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
        [
          "-O",
          "-framework", "CoreImage",
          "-framework", "Foundation",
          "-framework", "IOSurface",
          "-framework", "CoreGraphics",
          "-framework", "ImageIO",
          captureSrc,
          "-o", captureBin,
        ],
        { timeout: 60_000 }
      );
    });

    await this._compileIfNeeded(inputSrc, inputBin, async () => {
      await execFileAsync(
        "/usr/bin/clang",
        [
          "-fobjc-arc",
          "-O2",
          "-framework", "Foundation",
          "-framework", "CoreGraphics",
          inputSrc,
          "-o", inputBin,
        ],
        { timeout: 60_000 }
      );
    });

    if (fs.existsSync(visionSrc)) {
      await this._compileIfNeeded(visionSrc, visionBin, async () => {
        await execFileAsync(
          "/usr/bin/swiftc",
          [
            "-O",
            "-framework", "Vision",
            "-framework", "CoreGraphics",
            "-framework", "CoreText",
            "-framework", "ImageIO",
            "-framework", "Foundation",
            visionSrc,
            "-o", visionBin,
          ],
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

  // 环境预检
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

  // 使设备列表短缓存立即失效（在启动/关机/删除/瘦身等状态变更后调用）
  invalidateDevicesCache() {
    this._devicesCache = null;
    this._devicesCacheAt = 0;
  }

  // 列出所有可用的 iOS 模拟器（带 1.5s 短 TTL 缓存与并发单飞锁，大幅降低连续工具调用的 simctl 开销）
  async listDevices({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._devicesCache && now - this._devicesCacheAt < 1500) {
      return this._devicesCache;
    }
    if (!force && this._listDevicesPromise) {
      return this._listDevicesPromise;
    }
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
            udid: d.udid,
            name: d.name,
            state: d.state,
            osVersion,
            osScore: osMajor * 100 + osMinor,
            deviceTypeIdentifier: d.deviceTypeIdentifier || "",
          });
        }
      }
      // 排序：已启动优先 > iOS 版本高优先 > iPhone Pro 优先 > 名称字典序
      list.sort((a, b) => {
        if (a.state === "Booted" && b.state !== "Booted") return -1;
        if (b.state === "Booted" && a.state !== "Booted") return 1;
        if (b.osScore !== a.osScore) return b.osScore - a.osScore;
        const aPhone = a.name.includes("iPhone") ? 1 : 0;
        const bPhone = b.name.includes("iPhone") ? 1 : 0;
        if (bPhone !== aPhone) return bPhone - aPhone;
        return b.name.localeCompare(a.name);
      });
      this._devicesCache = list;
      this._devicesCacheAt = Date.now();
      return list;
    })().finally(() => {
      this._listDevicesPromise = null;
    });
    return this._listDevicesPromise;
  }

  // 获取当前目标 UDID（若原绑定设备已关机，自动平滑切换到当前运行中的模拟器）
  async resolveTargetUDID(udid) {
    if (udid && UDID_RE.test(udid)) return udid;
    const devices = await this.listDevices();
    const booted = devices.filter((d) => d.state === "Booted");
    if (!booted.length) {
      throw new Error("当前没有已启动的 iOS 模拟器，请先启动一个设备。");
    }
    if (this.targetUDID && booted.some((d) => d.udid === this.targetUDID)) {
      return this.targetUDID;
    }
    if (this.streamMeta.deviceUDID && booted.some((d) => d.udid === this.streamMeta.deviceUDID)) {
      return this.streamMeta.deviceUDID;
    }
    // 原绑定设备已关机或不存在，自动切换到当前活跃的已启动设备并同步给原生助手
    const next = booted[0].udid;
    await this.selectDevice(next);
    return next;
  }

  // 启动指定模拟器，不传则智能选择一台启动
  async bootDevice(udid) {
    let target = udid;
    if (!target || !UDID_RE.test(target)) {
      const devices = await this.listDevices();
      const booted = devices.find((d) => d.state === "Booted");
      if (booted) {
        await this.selectDevice(booted.udid);
        return booted;
      }
      const preferred =
        devices.find((d) => /iPhone\s+\d+\s+Pro$/i.test(d.name)) ||
        devices.find((d) => /iPhone/i.test(d.name)) ||
        devices[0];
      if (!preferred) throw new Error("没有找到可用的 iOS 模拟器设备。");
      target = preferred.udid;
    }

    try {
      await execFileAsync("/usr/bin/xcrun", ["simctl", "boot", target], { timeout: 30_000 });
    } catch (err) {
      const msg = String(err?.stderr || err?.message || "");
      // 已经处于 Booted 状态忽略报错
      if (!msg.includes("Booted")) throw err;
    }

    await this.selectDevice(target);
    this.invalidateDevicesCache();
    const devices = await this.listDevices({ force: true });
    return devices.find((d) => d.udid === target) || { udid: target, state: "Booted" };
  }

  async shutdownDevice(udid) {
    const target = await this.resolveTargetUDID(udid);
    await execFileAsync("/usr/bin/xcrun", ["simctl", "shutdown", target], { timeout: 20_000 });
    this.invalidateDevicesCache();
    if (this.targetUDID === target) {
      this.targetUDID = "";
    }
    return { ok: true, udid: target };
  }

  // 一键关闭除指定 UDID 之外的所有运行中模拟器
  async shutdownOtherDevices(keepUdid) {
    const devices = await this.listDevices({ force: true });
    const booted = devices.filter((d) => d.state === "Booted");
    const keep = keepUdid && UDID_RE.test(keepUdid) ? keepUdid : (this.streamMeta.deviceUDID || booted[0]?.udid || "");
    const closed = [];
    for (const d of booted) {
      if (d.udid === keep) continue;
      try {
        await execFileAsync("/usr/bin/xcrun", ["simctl", "shutdown", d.udid], { timeout: 20_000 });
        closed.push({ udid: d.udid, name: d.name });
      } catch {
        // 忽略单个设备关闭失败
      }
    }
    this.invalidateDevicesCache();
    return { ok: true, kept: keep, closed };
  }

  // 彻底删除指定模拟器（先关机再 simctl delete）
  async deleteDevice(udid) {
    if (!udid || !UDID_RE.test(udid)) {
      throw new Error("无效的模拟器 UDID");
    }
    try {
      await execFileAsync("/usr/bin/xcrun", ["simctl", "shutdown", udid], { timeout: 15_000 });
    } catch {
      // 已关机时忽略
    }
    await execFileAsync("/usr/bin/xcrun", ["simctl", "delete", udid], { timeout: 20_000 });
    this.invalidateDevicesCache();
    if (this.targetUDID === udid) {
      this.targetUDID = "";
    }
    return { ok: true, deleted: udid };
  }

  // 刷新/恢复连接：重启 capture 与 input 助手；可选 hardReboot 强制重启假死的模拟器
  async refreshConnection({ hardReboot = false, udid = "" } = {}) {
    this.stopCapture();
    if (this.inputProc && !this.inputProc.killed) {
      try { this.inputProc.kill("SIGTERM"); } catch {}
    }
    this.inputProc = null;
    this.latestFrame = null;
    this.frameSeq = 0;

    let target = udid;
    if (hardReboot) {
      try {
        target = await this.resolveTargetUDID(udid);
        await execFileAsync("/usr/bin/xcrun", ["simctl", "shutdown", target], { timeout: 20_000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 600));
        await this.bootDevice(target);
      } catch {
        // 若当前没有运行中设备则尝试自动启动一台
        await this.bootDevice("").catch(() => {});
      }
    } else if (target && UDID_RE.test(target)) {
      this.targetUDID = target;
    }

    this.invalidateDevicesCache();
    await this.ensureStreaming().catch(() => {});
    return { ok: true, hardReboot, target: this.targetUDID || this.streamMeta.deviceUDID };
  }

  // 查询当前模拟器的瘦身状态与实时进程/内存统计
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

  // 一键开启极速瘦身或恢复原厂（原子写入 disabled.plist 并重启生效）
  async setSlimMode({ udid = "", enable = true, exceptCategories = [], reboot = true } = {}) {
    const target = await this.resolveTargetUDID(udid);
    const { inputBin } = await this.ensureBinaries().catch(() => ({ inputBin: path.join(this.binDir, "sim-input") }));
    const beforeStats = await measureSimulatorStats(target, inputBin);

    if (reboot) {
      this.stopCapture();
      if (this.inputProc && !this.inputProc.killed) {
        try { this.inputProc.kill("SIGTERM"); } catch {}
      }
      this.inputProc = null;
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
      await this.ensureStreaming().catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
    }

    const status = getSlimStatus(target);
    const afterStats = await measureSimulatorStats(target, inputBin);
    return {
      ok: true,
      enable,
      udid: target,
      status,
      beforeStats,
      afterStats,
    };
  }

  // 保存前端录制的视频文件与 AI 时序分镜大图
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

    return {
      ok: true,
      id,
      storyboard,
      videoPath,
      meta,
    };
  }

  // ============================================================================
  // 跨页面 UI 评审清单持久化
  // ============================================================================

  _loadReviews() {
    try {
      if (!fs.existsSync(this.reviewsFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.reviewsFile, "utf8"));
      if (!Array.isArray(parsed)) return [];
      // 恢复已保存截图到资源映射表，确保重启后 AI 仍可通过 sim://screenshot/{id} 读取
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
    } catch {
      // 忽略写入异常
    }
  }

  listReviews() {
    return this.reviews;
  }

  addReview({ title, imageDataUrl, thumbDataUrl = "", items = [], strokeCount = 0, deviceName = "", appearance = "light" }) {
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
      status: "open", // open | resolved
      createdAt: Date.now(),
      deviceName: deviceName || this.streamMeta.deviceName || "iOS Simulator",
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

  // 执行 sim-vision：首次自动 2.5s 熔断探测 --accurate 中文高精度模式，不可用则永久降级 .fast（300ms）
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

  // 使用 macOS 原生 Vision OCR 识别屏幕元素，并可选生成 Set-of-Mark (@t1/@t2) 与坐标网格标注图
  async inspectScreen(udid, { som = false, grid = false, useLiveFrame = true } = {}) {
    const { visionBin } = await this.ensureBinaries();
    let imgPath = "";
    let cleanupTmp = false;

    if (useLiveFrame && this.latestFrame && Date.now() - this.latestFrameTime < 3000) {
      imgPath = path.join(this.screenshotDir, `ocr-live-${Date.now()}.jpg`);
      fs.writeFileSync(imgPath, this.latestFrame);
      cleanupTmp = true;
    } else {
      const shot = await this.takeScreenshot(udid, { format: "jpeg" });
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
      this.lastOcrItems = items;

      let overlayBase64 = "";
      if (outOverlayPath && fs.existsSync(outOverlayPath)) {
        overlayBase64 = fs.readFileSync(outOverlayPath).toString("base64");
      }

      return {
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

  // 主动审查元素：结合视觉矩形检测与文字框，返回可供悬停吸附高亮的 UI 元素列表
  async inspectUIElements(udid) {
    const { visionBin } = await this.ensureBinaries();
    let imgPath = "";
    let cleanupTmp = false;

    if (this.latestFrame && Date.now() - this.latestFrameTime < 4000) {
      imgPath = path.join(this.screenshotDir, `elem-live-${Date.now()}.jpg`);
      fs.writeFileSync(imgPath, this.latestFrame);
      cleanupTmp = true;
    } else {
      const shot = await this.takeScreenshot(udid, { format: "jpeg" });
      imgPath = shot.path;
    }

    try {
      const parsed = await this._execVision(visionBin, ["elements", imgPath]);
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      this.lastOcrItems = items;
      return {
        ok: true,
        ocrMode: parsed.ocrMode || "fast",
        elements: items,
        pointWidth: this.streamMeta.pointWidth || 393,
        pointHeight: this.streamMeta.pointHeight || 852,
      };
    } finally {
      if (cleanupTmp && imgPath && fs.existsSync(imgPath)) {
        try { fs.unlinkSync(imgPath); } catch {}
      }
    }
  }

  // 根据短引用 (@t3) 或屏幕文字 ("登录") 精准定位归一化坐标
  async resolveTargetByTextOrRef({ ref, text, index = 0, udid } = {}) {
    if (ref) {
      const normRef = ref.startsWith("@") ? ref.toLowerCase() : `@${ref.toLowerCase()}`;
      if (!this.lastOcrItems.length) {
        await this.inspectScreen(udid, { som: false, grid: false });
      }
      const found = this.lastOcrItems.find((it) => it.ref.toLowerCase() === normRef);
      if (!found) {
        throw new Error(`未找到引用 ${ref}（请先调用 sim_inspect_screen 或 sim_screenshot(som:true) 刷新元素编号）`);
      }
      return { x: found.x, y: found.y, matchedText: found.text, ref: found.ref };
    }

    if (text) {
      const { items } = await this.inspectScreen(udid, { som: false, grid: false });
      const needle = text.trim().toLowerCase();
      // 1. 优先精确匹配
      let matches = items.filter((it) => it.text.trim().toLowerCase() === needle);
      // 2. 其次子串包含匹配
      if (!matches.length) {
        matches = items.filter((it) => it.text.toLowerCase().includes(needle));
      }
      if (!matches.length) {
        const preview = items.slice(0, 12).map((i) => `${i.ref}:"${i.text}"`).join(", ");
        throw new Error(`屏幕上未找到文字 "${text}"。当前可见文字：${preview || "(无)"}`);
      }
      const picked = matches[Math.min(Math.max(0, index), matches.length - 1)];
      return { x: picked.x, y: picked.y, matchedText: picked.text, ref: picked.ref };
    }

    return null;
  }

  // 等待指定文字在屏幕上出现（或消失），类似 Playwright waitForText
  async waitForText({ text, disappear = false, timeoutMs = 8000, intervalMs = 450, udid } = {}) {
    const start = Date.now();
    const needle = String(text || "").trim().toLowerCase();
    while (Date.now() - start < timeoutMs) {
      const { items } = await this.inspectScreen(udid, { som: false, grid: false });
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

  // 切换镜像与输入绑定的目标设备
  async selectDevice(udid) {
    if (!udid || !UDID_RE.test(udid)) return;
    this.targetUDID = udid;
    if (this.captureProc && this.captureProc.stdin && !this.captureProc.killed) {
      this.captureProc.stdin.write(JSON.stringify({ cmd: "udid", value: udid }) + "\n");
    }
    if (this.inputProc && this.inputProc.stdin && !this.inputProc.killed) {
      this.inputProc.stdin.write(JSON.stringify({ type: "target", udid }) + "\n");
    }
  }

  setQuality(q) {
    const val = Math.min(0.95, Math.max(0.25, Number(q) || 0.68));
    this.quality = val;
    if (this.captureProc && this.captureProc.stdin && !this.captureProc.killed) {
      this.captureProc.stdin.write(JSON.stringify({ cmd: "quality", value: val }) + "\n");
    }
  }

  setMaxFps(fps) {
    const val = Math.min(60, Math.max(5, Number(fps) || 60));
    this.maxFps = val;
    if (this.captureProc && this.captureProc.stdin && !this.captureProc.killed) {
      this.captureProc.stdin.write(JSON.stringify({ cmd: "fps", value: val }) + "\n");
    }
  }

  setMaxWidth(widthPx) {
    // 保留 1.15 倍清晰度余量，且最低不低于 540px，确保肉眼画质零妥协
    const val = widthPx > 0 ? Math.max(540, Math.round(widthPx * 1.15)) : 0;
    if (Math.abs(val - this.maxWidth) < 40 && this.maxWidth > 0) return;
    this.maxWidth = val;
    if (this.captureProc && this.captureProc.stdin && !this.captureProc.killed) {
      this.captureProc.stdin.write(JSON.stringify({ cmd: "maxWidth", value: val }) + "\n");
    }
  }

  notifyActivity() {
    const now = Date.now();
    // 节流：每 250ms 最多通知一次即可维持满速 60fps
    if (now - this.lastActivityNotify < 250) return;
    this.lastActivityNotify = now;
    if (this.captureProc && this.captureProc.stdin && !this.captureProc.killed) {
      this.captureProc.stdin.write('{"cmd":"activity"}\n');
    }
  }

  // 启动无头帧捕获进程（单飞锁确保全局绝对只有一个 sim-capture 进程）
  async ensureStreaming() {
    if (this.captureProc && !this.captureProc.killed) return;
    if (this._streamingPromise) return this._streamingPromise;
    this._streamingPromise = this._doStartStreaming().finally(() => {
      this._streamingPromise = null;
    });
    return this._streamingPromise;
  }

  async _doStartStreaming() {
    if (this.captureProc && !this.captureProc.killed) return;
    const { captureBin } = await this.ensureBinaries();
    if (this.captureProc && !this.captureProc.killed) return;

    const initialMaxW = this.maxWidth > 0 ? this.maxWidth : 820;
    const args = [
      "--quality", String(this.quality),
      "--max-fps", String(this.maxFps),
      "--max-width", String(initialMaxW),
    ];
    if (this.targetUDID) {
      args.push("--udid", this.targetUDID);
    }

    const proc = spawn(captureBin, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.captureProc = proc;

    // 低 GC 帧流解析器：用 chunk 队列按需提取 [u32 BE len][JPEG]，避免高频 Buffer.concat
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
        if (take === head.length) {
          chunks.shift();
        } else {
          chunks[0] = head.subarray(take);
        }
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
        this.latestFrame = jpeg;
        this.latestFrameTime = Date.now();
        this.frameSeq += 1;
        this._broadcastFrame(jpeg);
      }
    });

    // 解析 stderr JSON 状态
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
            this.streamMeta = {
              ...this.streamMeta,
              status: "streaming",
              deviceUDID: evt.deviceUDID || "",
              deviceName: evt.deviceName || "iOS Simulator",
              pixelWidth: evt.pixelWidth || 0,
              pixelHeight: evt.pixelHeight || 0,
              pointWidth: evt.pointWidth || 0,
              pointHeight: evt.pointHeight || 0,
              scale: evt.scale || 3,
              error: "",
            };
            // 若尚未显式指定 targetUDID，自动锚定到真正有画面输出的健康设备并同步给 HID 输入进程
            if (evt.deviceUDID && !this.targetUDID) {
              this.targetUDID = evt.deviceUDID;
              if (this.inputProc && this.inputProc.stdin && !this.inputProc.killed) {
                this.inputProc.stdin.write(JSON.stringify({ type: "target", udid: evt.deviceUDID }) + "\n");
              }
            }
            this._broadcastJson({ type: "meta", data: this.streamMeta });
          } else if (evt.type === "stats") {
            this.streamMeta.fps = evt.fps || 0;
            this.streamMeta.frameBytes = evt.frameBytes || 0;
            this._broadcastJson({ type: "stats", fps: evt.fps, frameBytes: evt.frameBytes });
          } else if (evt.type === "no-booted-device") {
            this.streamMeta.status = "no-booted-device";
            this.streamMeta.fps = 0;
            this.latestFrame = null;
            this._broadcastJson({ type: "meta", data: this.streamMeta });
          } else if (evt.type === "waiting-display") {
            this.streamMeta.status = "waiting-display";
            this._broadcastJson({ type: "meta", data: this.streamMeta });
          } else if (evt.type === "error") {
            this.streamMeta.status = "error";
            this.streamMeta.error = evt.message || evt.code;
            this._broadcastJson({ type: "meta", data: this.streamMeta });
          }
        } catch {
          // 忽略非 JSON 日志
        }
      }
    });

    proc.on("exit", () => {
      if (this.captureProc === proc) {
        this.captureProc = null;
        this.streamMeta.status = "idle";
      }
    });
  }

  stopCapture() {
    if (this.captureProc && !this.captureProc.killed) {
      try { this.captureProc.kill("SIGTERM"); } catch {}
    }
    this.captureProc = null;
  }

  // 启动无头 HID 输入进程（单飞锁防止并发启动多个 sim-input）
  async ensureInput() {
    if (this.inputProc && !this.inputProc.killed) return;
    if (this._inputPromise) return this._inputPromise;
    this._inputPromise = (async () => {
      const { inputBin } = await this.ensureBinaries();
      if (this.inputProc && !this.inputProc.killed) return;
      const args = this.targetUDID ? [this.targetUDID] : [];
      const proc = spawn(inputBin, args, {
        stdio: ["pipe", "ignore", "pipe"],
      });
      this.inputProc = proc;
      // 持续消费 stderr 避免管道写满阻塞，并记录最新诊断日志
      proc.stderr.on("data", (chunk) => {
        const line = chunk.toString("utf8").trim();
        if (line) this.lastInputLog = line;
      });
      proc.on("exit", () => {
        if (this.inputProc === proc) this.inputProc = null;
      });
    })().finally(() => {
      this._inputPromise = null;
    });
    return this._inputPromise;
  }

  async sendInput(event) {
    if (!event || typeof event !== "object") return;
    this.notifyActivity();
    await this.ensureInput();
    if (this.inputProc && this.inputProc.stdin && !this.inputProc.killed) {
      this.inputProc.stdin.write(JSON.stringify(event) + "\n");
    }
  }

  // 输入文本（优先使用 ASCII HID 逐字键入，含中文或特殊字符时自动走剪贴板粘贴）
  async typeText(text, udid) {
    if (!text) return;
    const isPureAscii = [...text].every((ch) => ASCII_TO_HID.has(ch));
    if (isPureAscii && text.length <= 64) {
      for (const ch of text) {
        const entry = ASCII_TO_HID.get(ch);
        if (!entry) continue;
        await this.sendInput({
          type: "key-tap",
          usage: entry.usage,
          modifiers: entry.shift ? [225] : [], // 225 = Left Shift
        });
        await new Promise((r) => setTimeout(r, 18));
      }
    } else {
      // 含中文或长文本：写入模拟器剪贴板并触发 Cmd+V
      await this.pasteToSimulator(text, udid);
      await new Promise((r) => setTimeout(r, 60));
      await this.sendInput({
        type: "key-tap",
        usage: 25, // 'v'
        modifiers: [227], // Left GUI (Command)
      });
    }
  }

  // 触发摇一摇手势 (iOS Simulator 调试菜单常用，如 React Native / Expo Dev Menu)
  async shake(udid) {
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["spawn", target, "notifyutil", "-p", "com.apple.UIKit.SimulatorShake"], { timeout: 5000 });
    return { ok: true };
  }

  // 深色 / 浅色外观切换
  async setAppearance(mode, udid) {
    const target = await this.resolveTargetUDID(udid);
    const val = mode === "dark" ? "dark" : "light";
    await this._simctl(["ui", target, "appearance", val], { timeout: 5000 });
    return { ok: true, appearance: val, udid: target };
  }

  async getAppearance(udid) {
    const target = await this.resolveTargetUDID(udid);
    try {
      // 严格限制 1.5s 超时：防止半启动或假死模拟器阻塞 open_simulator 面板初始化
      const { stdout } = await this._simctl(["ui", target, "appearance"], { timeout: 1500 });
      return stdout.trim() || "light";
    } catch {
      return "light";
    }
  }

  // 统一 simctl 调用入口
  _simctl(args, opts = {}) {
    return execFileAsync("/usr/bin/xcrun", ["simctl", ...args], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000,
      ...opts,
    });
  }

  // 自动清理过期截图与录屏（保护 reviews.json 仍在引用的文件）
  _pruneStorage() {
    const protectedPaths = new Set(
      (this.reviews || []).map((r) => r.imagePath).filter(Boolean)
    );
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
    } catch {
      // 忽略目录扫描错误
    }
  }

  // 打开 Deep Link / URL
  async openUrl(url, udid) {
    const clean = String(url || "").trim();
    if (!URL_SCHEME_RE.test(clean)) {
      throw new Error("无效的 URL 格式，需包含协议头（如 https:// 或 myapp://）");
    }
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["openurl", target, clean]);
    return { ok: true, url: clean, udid: target };
  }

  // 模拟 GPS 定位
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

  // 状态栏美化（固定 9:41、满电、满信号，适合截图/演示）
  async setStatusBarDemo(enabled, udid) {
    const target = await this.resolveTargetUDID(udid);
    if (enabled) {
      await this._simctl(
        [
          "status_bar", target, "override",
          "--time", "9:41",
          "--dataNetwork", "wifi",
          "--wifiMode", "active",
          "--wifiBars", "3",
          "--cellularMode", "active",
          "--cellularBars", "4",
          "--batteryState", "charged",
          "--batteryLevel", "100",
        ],
        { timeout: 5000 }
      );
    } else {
      await this._simctl(["status_bar", target, "clear"], { timeout: 5000 });
    }
    return { ok: true, enabled, udid: target };
  }

  // 剪贴板同步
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
    return { ok: true, length: text.length };
  }

  async copyFromSimulator(udid) {
    const target = await this.resolveTargetUDID(udid);
    const { stdout } = await this._simctl(["pbpaste", target], {
      maxBuffer: 2 * 1024 * 1024,
      timeout: 4000,
    });
    return { ok: true, text: stdout };
  }

  // 列出用户已安装 App
  async listApps(udid) {
    const target = await this.resolveTargetUDID(udid);
    const { stdout } = await this._simctl(["listapps", target], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 8000,
    });
    // simctl listapps 输出为 OpenStep plist，利用 plutil 转 JSON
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
    return { ok: true, bundleId, output: stdout.trim() };
  }

  async terminateApp(bundleId, udid) {
    if (!BUNDLE_ID_RE.test(String(bundleId || ""))) throw new Error("无效的 Bundle ID");
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["terminate", target, bundleId]);
    return { ok: true, bundleId };
  }

  async installApp(appPath, udid) {
    const target = await this.resolveTargetUDID(udid);
    await this._simctl(["install", target, appPath], { timeout: 60_000 });
    return { ok: true, appPath, udid: target };
  }

  // 高清截图（兼容双屏/折叠屏等无 'default' display port 的设备，自动降级 --display=internal 或 IOSurface 实时帧）
  async takeScreenshot(udid, { format = "png" } = {}) {
    const target = await this.resolveTargetUDID(udid);
    const id = `shot-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    let ext = format === "jpeg" ? "jpg" : "png";
    let filePath = path.join(this.screenshotDir, `${id}.${ext}`);
    let mimeType = format === "jpeg" ? "image/jpeg" : "image/png";

    try {
      await this._simctl(["io", target, "screenshot", `--type=${format}`, filePath], {
        timeout: 15_000,
      });
    } catch (err) {
      const msg = String(err?.stderr || err?.message || "");
      // 兼容双屏/折叠屏设备（如 iPhone Duo）无 'default' display port 的情况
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
          // 终极兜底：直接使用 CoreSimulator IOSurface 实时流帧（支持任意多屏设备）
          await this.ensureStreaming().catch(() => {});
          if (!this.latestFrame) {
            await new Promise((r) => setTimeout(r, 900));
          }
          if (!this.latestFrame) throw err;
          ext = "jpg";
          mimeType = "image/jpeg";
          filePath = path.join(this.screenshotDir, `${id}.jpg`);
          fs.writeFileSync(filePath, this.latestFrame);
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
      deviceName: this.streamMeta.deviceName || target,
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

  // 保存前端渲染的带标注截图（PNG data URL -> 文件），返回可给模型读取的 resource URI
  saveAnnotatedImage(dataUrl, label = "annotated") {
    const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(dataUrl || "");
    if (!match) throw new Error("无效的图片数据格式");
    const mimeType = match[1];
    const ext = mimeType === "image/jpeg" ? "jpg" : "png";
    const id = `ann-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const filePath = path.join(this.screenshotDir, `${id}.${ext}`);
    const bytes = Buffer.from(match[2], "base64");
    fs.writeFileSync(filePath, bytes);
    const meta = {
      id,
      path: filePath,
      mimeType,
      label,
      timestamp: Date.now(),
      size: bytes.length,
    };
    this.savedScreenshots.set(id, meta);
    return meta;
  }

  // 读取近期模拟器系统/应用日志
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

  // 优雅退出清理子进程
  dispose() {
    this._cancelIdleStop();
    this.stopCapture();
    if (this.inputProc && !this.inputProc.killed) {
      try { this.inputProc.kill("SIGTERM"); } catch {}
    }
    this.inputProc = null;
    if (this.wss) {
      try { this.wss.close(); } catch {}
    }
    if (this.httpServer) {
      try { this.httpServer.close(); } catch {}
    }
  }
}
