// 二维码：服务端生成内联 SVG（不依赖外部图片，符合 CSP），用于两步验证密钥导入
import qrcode from 'qrcode-generator';

/**
 * @param {string} text 编码内容（otpauth:// 链接为纯 ASCII，按字节模式编码）
 * @param {object} o { size 显示边长（像素）, margin 静区模块数, label 无障碍说明 }
 */
export function qrSvg(text, { size = 200, margin = 4, label = '二维码' } = {}) {
  const qr = qrcode(0, 'M'); // 版本自动选择，纠错等级 M
  qr.addData(String(text), 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const dim = n + margin * 2;
  let d = '';
  // 同一行连续的深色模块合并为一个矩形，缩短路径
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue;
      let w = 1;
      while (c + w < n && qr.isDark(r, c + w)) w++;
      d += `M${c + margin} ${r + margin}h${w}v1h-${w}z`;
      c += w - 1;
    }
  }
  const aria = label.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  // 深色主题下也保持白底黑码，保证扫码识别率
  return `<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="${aria}"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
