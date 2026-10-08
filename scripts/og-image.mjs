// 生成社交分享图 public/img/og-cover.png（1200×630，供 og:image 使用）
// 图中只放品牌刻度盘、不放文字：站点名称可配置，标题与摘要由 og:title / og:description 承载；
// 刻度盘居中：聊天卡片若把分享图裁成方形缩略图（按经验推断，未见平台官方说明），图形仍可完整保留
// 用法：node scripts/og-image.mjs（需本机安装 Chrome/Chromium，可用 CHROME 指定路径）
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dial } from '../src/views/mark.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public', 'img', 'og-cover.png');
const W = 1200;
const H = 630;

const chrome = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p) => p && existsSync(p));
if (!chrome) {
  console.error('og-image: 未找到 Chrome/Chromium，请用 CHROME=<路径> 指定');
  process.exit(1);
}

const css = pathToFileURL(join(root, 'public', 'css', 'site.css')).href;
const page = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head><meta charset="utf-8"><link rel="stylesheet" href="${css}">
<style>
  html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; }
  body {
    display: grid; place-items: center;
    background:
      radial-gradient(ellipse 560px 380px at 14% 10%, rgba(229, 139, 100, .10), transparent),
      radial-gradient(ellipse 560px 380px at 10% 96%, rgba(86, 196, 166, .10), transparent),
      radial-gradient(ellipse 600px 400px at 92% 90%, rgba(138, 165, 238, .11), transparent),
      var(--bg);
  }
</style></head>
<body>${dial({ size: 560, id: 'og-dial' })}</body>
</html>`;

const dir = mkdtempSync(join(tmpdir(), 'og-image-'));
try {
  const file = join(dir, 'og.html');
  writeFileSync(file, page);
  const started = Date.now();
  try {
    execFileSync(chrome, [
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
      `--user-data-dir=${join(dir, 'profile')}`, `--window-size=${W},${H}`, `--screenshot=${out}`,
      pathToFileURL(file).href,
    ], { stdio: 'ignore', timeout: 30000, killSignal: 'SIGKILL' });
  } catch (err) {
    // 部分 Chrome 版本截图写出后进程不退出，按超时结束，成败由下面的截图检查判定
    if (err.code !== 'ETIMEDOUT') throw err;
  }
  // Chrome 正常退出也可能没写出截图（参数被拒、配置目录被占用等），只认本次新写入的文件
  if (!existsSync(out) || statSync(out).mtimeMs < started) {
    console.error('og-image: Chrome 未写出截图，分享图未更新');
    process.exit(1);
  }
  console.log(`og-image: ${out}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
