// build-ui.mjs
// 使用 esbuild 将 MCP App 前端（包含 @modelcontextprotocol/ext-apps SDK）打包为单文件自包含 HTML

import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const entryJs = path.join(pluginRoot, "ui", "src", "main.js");
const stylesCss = path.join(pluginRoot, "ui", "src", "styles.css");
const outHtml = path.join(pluginRoot, "ui", "index.html");

const result = await build({
  entryPoints: [entryJs],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2022"],
  write: false,
  nodePaths: [path.join(__dirname, "node_modules")],
});

const bundledJs = result.outputFiles[0].text;
const css = fs.readFileSync(stylesCss, "utf8");

// 防止内联脚本中意外出现 </script> 截断 HTML
const safeJs = bundledJs.replace(/<\/script>/gi, "<\\/script>");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>iOS Simulator</title>
  <style>${css}</style>
</head>
<body>
  <div id="root"></div>
  <script>${safeJs}</script>
</body>
</html>`;

fs.writeFileSync(outHtml, html, "utf8");
console.log(`已构建单文件 MCP App: ${outHtml} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
