// annotate.js
// 标注、自由画笔、指向箭头、跨页连续归档与高清合成导出引擎

export function renderAnnotatedDataUrl(canvasEl, annotations, strokes) {
  if (!canvasEl || !canvasEl.width || !canvasEl.height) return "";
  const out = document.createElement("canvas");
  out.width = canvasEl.width;
  out.height = canvasEl.height;
  const ctx = out.getContext("2d");
  ctx.drawImage(canvasEl, 0, 0);

  const scale = Math.max(1, out.width / 390);

  // 1. 自由画笔与指向箭头
  for (const st of strokes) {
    if (!st.points || st.points.length < 2) continue;
    ctx.save();
    ctx.strokeStyle = st.color;
    ctx.fillStyle = st.color;
    ctx.lineWidth = 3.2 * scale;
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
      const [x1, y1, x2, y2] = [p1.x * out.width, p1.y * out.height, p2.x * out.width, p2.y * out.height];
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      const angle = Math.atan2(y2 - y1, x2 - x1);
      const hl = 14 * scale;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - hl * Math.cos(angle - Math.PI / 6), y2 - hl * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(x2 - hl * Math.cos(angle + Math.PI / 6), y2 - hl * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // 2. 彩色编号框标注
  for (const ann of annotations) {
    const x = ann.x * out.width;
    const y = ann.y * out.height;
    const w = Math.max(24 * scale, ann.w * out.width);
    const h = Math.max(24 * scale, ann.h * out.height);
    ctx.save();
    ctx.strokeStyle = ann.color;
    ctx.lineWidth = 3 * scale;
    ctx.fillStyle = ann.color + "26";
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 8 * scale);
    ctx.fill();
    ctx.stroke();

    const r = 13 * scale;
    ctx.fillStyle = ann.color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = `700 ${Math.round(13 * scale)}px -apple-system, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(ann.index), x, y + 1);
    ctx.restore();
  }

  return out.toDataURL("image/png");
}

// 生成轻量级微缩预览图（~4KB JPEG，<0.5ms 同步生成），供跨页面评审清单卡片零延迟展示缩略图
export function renderAnnotatedThumbnailDataUrl(canvasEl, annotations, strokes, targetWidth = 108) {
  if (!canvasEl || !canvasEl.width || !canvasEl.height) return "";
  const ratio = Math.min(1, targetWidth / canvasEl.width);
  const tw = Math.max(36, Math.round(canvasEl.width * ratio));
  const th = Math.max(64, Math.round(canvasEl.height * ratio));
  const thumb = document.createElement("canvas");
  thumb.width = tw;
  thumb.height = th;
  const tctx = thumb.getContext("2d");
  tctx.drawImage(canvasEl, 0, 0, tw, th);
  for (const st of strokes || []) {
    if (!st.points || st.points.length < 2) continue;
    tctx.save();
    tctx.strokeStyle = st.color;
    tctx.lineWidth = 1.4;
    tctx.beginPath();
    tctx.moveTo(st.points[0].x * tw, st.points[0].y * th);
    for (let i = 1; i < st.points.length; i++) {
      tctx.lineTo(st.points[i].x * tw, st.points[i].y * th);
    }
    tctx.stroke();
    tctx.restore();
  }
  for (const ann of annotations || []) {
    tctx.save();
    tctx.strokeStyle = ann.color;
    tctx.lineWidth = 1.6;
    tctx.fillStyle = ann.color + "28";
    tctx.strokeRect(ann.x * tw, ann.y * th, Math.max(6, ann.w * tw), Math.max(6, ann.h * th));
    tctx.fillRect(ann.x * tw, ann.y * th, Math.max(6, ann.w * tw), Math.max(6, ann.h * th));
    tctx.restore();
  }
  return thumb.toDataURL("image/jpeg", 0.72);
}

export function renderInkSvgMarkup(strokes) {
  return strokes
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
      const [x1, y1, x2, y2] = [p1.x * 100, p1.y * 100, p2.x * 100, p2.y * 100];
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const hl = 3.2;
      const ax1 = x2 - hl * Math.cos(angle - Math.PI / 6);
      const ay1 = y2 - hl * Math.sin(angle - Math.PI / 6);
      const ax2 = x2 - hl * Math.cos(angle + Math.PI / 6);
      const ay2 = y2 - hl * Math.sin(angle + Math.PI / 6);
      return `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${st.color}" stroke-width="0.9" stroke-linecap="round"/><polygon points="${x2.toFixed(2)},${y2.toFixed(2)} ${ax1.toFixed(2)},${ay1.toFixed(2)} ${ax2.toFixed(2)},${ay2.toFixed(2)}" fill="${st.color}"/>`;
    })
    .join("");
}

export function buildPagesMarkdown(pages) {
  const lines = [`### iOS Simulator UI 标注反馈（共 ${pages.length} 个页面）`, ""];
  for (const p of pages) {
    const pw = p.pointWidth || 393;
    const ph = p.pointHeight || 852;
    lines.push(
      `#### 页面 ${p.pageIndex}（${p.deviceName || "iOS Simulator"} · ${pw}×${ph} pt @${p.scale || 3}x · ${p.appearance || "light"}）`
    );
    if (p.deviceUDID) lines.push(`- 目标模拟器 UDID：\`${p.deviceUDID}\`（多开并行时请在工具中传此 \`udid\`）`);
    if (p.savedPath) lines.push(`- 标注截图：\`${p.savedPath}\``);
    for (const ann of p.items || []) {
      const ptX = Math.round(ann.x * pw);
      const ptY = Math.round(ann.y * ph);
      const ptW = Math.round(ann.w * pw);
      const ptH = Math.round(ann.h * ph);
      const regionDesc = ptW > 8 || ptH > 8 ? `区域 (${ptX}, ${ptY}, ${ptW}×${ptH} pt)` : `坐标 (${ptX}, ${ptY} pt)`;
      const tagPrefix = ann.tag ? `[${ann.tag}] ` : "";
      lines.push(`${ann.index}. **${tagPrefix}[#${ann.index}] ${regionDesc}**：${ann.comment}`);
    }
    if (p.strokeCount) lines.push(`- 含 ${p.strokeCount} 处手绘/箭头视觉指引`);
    lines.push("");
  }
  return lines.join("\n");
}
