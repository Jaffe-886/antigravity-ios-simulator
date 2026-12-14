// recording.js
// 随意框选录屏与高清 AI 时序分镜大图合成引擎
// 优化点：使用 FileReader 原生零拷贝编码 base64（替代原 O(N^2) 字符拼接）

export function formatRecTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function blobToBase64(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const s = String(reader.result || "");
      const idx = s.indexOf(",");
      resolve(idx >= 0 ? s.slice(idx + 1) : "");
    };
    reader.onerror = () => resolve("");
    reader.readAsDataURL(blob);
  });
}

export function createRecorderController({ state, getCanvas, callTool, showToast, updateUI }) {
  let cropCanvas = null;
  let cropCtx = null;
  let mediaRecorder = null;
  let chunks = [];
  let sampleFrames = [];
  let drawTimer = null;
  let sampleTimer = null;
  let tickTimer = null;

  const getPixelRect = (region) => {
    const c = getCanvas();
    const cw = c?.width || 390;
    const ch = c?.height || 844;
    const r = region || { x: 0, y: 0, w: 1, h: 1 };
    const sx = Math.max(0, Math.floor(r.x * cw));
    const sy = Math.max(0, Math.floor(r.y * ch));
    const sw = Math.max(32, Math.min(cw - sx, Math.floor(r.w * cw)));
    const sh = Math.max(32, Math.min(ch - sy, Math.floor(r.h * ch)));
    return { sx, sy, sw, sh };
  };

  const captureSample = (tSec) => {
    const c = getCanvas();
    if (!c || !state.rec.region) return;
    const { sx, sy, sw, sh } = getPixelRect(state.rec.region);
    const ratio = Math.min(1, 420 / Math.max(sw, sh));
    const fw = Math.max(24, Math.round(sw * ratio));
    const fh = Math.max(24, Math.round(sh * ratio));
    const snap = document.createElement("canvas");
    snap.width = fw;
    snap.height = fh;
    snap.getContext("2d").drawImage(c, sx, sy, sw, sh, 0, 0, fw, fh);
    sampleFrames.push({ tSec, canvas: snap });
    if (sampleFrames.length > 36) {
      sampleFrames = sampleFrames.filter((_, i) => i % 2 === 0 || i === sampleFrames.length - 1);
    }
    state.rec.frameCount = sampleFrames.length;
  };

  const buildStoryboard = () => {
    if (!sampleFrames.length) return "";
    const maxTiles = 9;
    let picked = sampleFrames;
    if (sampleFrames.length > maxTiles) {
      picked = Array.from({ length: maxTiles }, (_, i) =>
        sampleFrames[Math.round((i * (sampleFrames.length - 1)) / (maxTiles - 1))]
      );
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
      ctx.fillStyle = "rgba(239,68,68,0.92)";
      ctx.beginPath();
      ctx.roundRect(x + 6, y + 6, 78, 20, 4);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.font = "700 11px -apple-system, monospace";
      ctx.fillText(`#${idx + 1}  ${item.tSec.toFixed(1)}s`, x + 12, y + 16);
    });
    return board.toDataURL("image/png");
  };

  const clearTimers = () => {
    clearInterval(drawTimer);
    clearInterval(sampleTimer);
    clearInterval(tickTimer);
    drawTimer = sampleTimer = tickTimer = null;
  };

  return {
    start() {
      const c = getCanvas();
      if (!c || !state.rec.region) return;
      const { sx, sy, sw, sh } = getPixelRect(state.rec.region);
      cropCanvas = document.createElement("canvas");
      cropCanvas.width = sw;
      cropCanvas.height = sh;
      cropCtx = cropCanvas.getContext("2d");
      cropCtx.drawImage(c, sx, sy, sw, sh, 0, 0, sw, sh);

      chunks = [];
      sampleFrames = [];
      state.rec.mode = "recording";
      state.rec.startTime = Date.now();
      state.rec.elapsedSec = 0;
      state.rec.saved = null;
      state.paused = false;

      captureSample(0);
      try {
        if (typeof MediaRecorder !== "undefined" && cropCanvas.captureStream) {
          const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
            ? "video/webm;codecs=vp9"
            : "video/webm";
          mediaRecorder = new MediaRecorder(cropCanvas.captureStream(20), {
            mimeType: mime,
            videoBitsPerSecond: 1_800_000,
          });
          mediaRecorder.ondataavailable = (e) => {
            if (e.data?.size > 0) chunks.push(e.data);
          };
          mediaRecorder.start(250);
        }
      } catch {
        mediaRecorder = null;
      }

      drawTimer = setInterval(() => {
        const cur = getCanvas();
        if (!cur || !cropCtx || !state.rec.region) return;
        const rect = getPixelRect(state.rec.region);
        cropCtx.drawImage(cur, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, cropCanvas.width, cropCanvas.height);
      }, 50);

      sampleTimer = setInterval(() => {
        captureSample((Date.now() - state.rec.startTime) / 1000);
      }, 350);

      tickTimer = setInterval(() => {
        state.rec.elapsedSec = (Date.now() - state.rec.startTime) / 1000;
        const el = document.getElementById("rec-timer-label");
        if (el) el.textContent = `REC ${formatRecTime(state.rec.elapsedSec)}`;
        const btn = document.getElementById("btn-rec-label");
        if (btn) btn.textContent = formatRecTime(state.rec.elapsedSec);
      }, 250);

      showToast("开始框选录屏：现在可直接操作模拟器复现问题");
      updateUI();
    },

    async stop() {
      if (state.rec.mode !== "recording") return;
      clearTimers();
      state.rec.elapsedSec = Math.max(0.2, (Date.now() - state.rec.startTime) / 1000);
      captureSample(state.rec.elapsedSec);

      let videoBase64 = "";
      let videoMimeType = "video/webm";
      if (mediaRecorder && mediaRecorder.state !== "inactive") {
        await new Promise((resolve) => {
          mediaRecorder.onstop = resolve;
          try { mediaRecorder.stop(); } catch { resolve(); }
        });
        if (chunks.length) {
          const blob = new Blob(chunks, { type: mediaRecorder.mimeType || "video/webm" });
          videoMimeType = blob.type || "video/webm";
          if (blob.size < 4 * 1024 * 1024) {
            videoBase64 = await blobToBase64(blob);
          }
        }
      }
      mediaRecorder = null;

      const storyboardDataUrl = buildStoryboard();
      const m = state.streamMeta;
      const pw = m.pointWidth || 393;
      const ph = m.pointHeight || 852;
      const r = state.rec.region || { x: 0, y: 0, w: 1, h: 1 };
      showToast("正在生成 AI 时序分镜大图...");
      try {
        const res = await callTool("app_save_recording", {
          storyboardDataUrl,
          videoBase64: videoBase64 || undefined,
          videoMimeType,
          meta: {
            deviceName: m.deviceName || "iOS Simulator",
            durationSec: Number(state.rec.elapsedSec.toFixed(1)),
            frameCount: sampleFrames.length,
            regionPt: {
              x: Math.round(r.x * pw),
              y: Math.round(r.y * ph),
              w: Math.round(r.w * pw),
              h: Math.round(r.h * ph),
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
      updateUI();
    },

    cancel() {
      clearTimers();
      if (mediaRecorder && mediaRecorder.state !== "inactive") {
        try { mediaRecorder.stop(); } catch {}
      }
      mediaRecorder = null;
      sampleFrames = [];
      state.rec = { mode: "idle", region: null, startTime: 0, elapsedSec: 0, frameCount: 0, note: "", saved: null };
      updateUI();
    },

    buildMarkdown() {
      const m = state.streamMeta;
      const saved = state.rec.saved;
      const r = saved?.meta?.regionPt;
      return [
        `### iOS Simulator 框选录屏分析`,
        `- **设备**: ${m.deviceName || "iOS Simulator"} (${m.pointWidth || "?"}×${m.pointHeight || "?"} pt @${m.scale || 3}x)`,
        m.deviceUDID ? `- **目标模拟器 UDID**: \`${m.deviceUDID}\`（多开并行时请在工具中传此 \`udid\`）` : "",
        `- **录制时长**: ${state.rec.elapsedSec.toFixed(1)} 秒`,
        r ? `- **框选区域**: (${r.x}, ${r.y}, ${r.w}×${r.h} pt)` : "",
        state.rec.note ? `- **问题描述**: ${state.rec.note}` : "",
        saved?.storyboard?.path ? `- **时序分镜大图**: \`${saved.storyboard.path}\`` : "",
        saved?.videoPath ? `- **原始录屏视频**: \`${saved.videoPath}\`` : "",
      ]
        .filter(Boolean)
        .join("\n");
    },
  };
}
