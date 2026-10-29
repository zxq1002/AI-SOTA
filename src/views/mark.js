// 品牌图形：三角测定（Triangulation）
// 三个观测源各自发出测距环，交叠处为共识点——取自 AI 讨论组海报的视觉语言
// 颜色全部走 CSS 变量（--claude / --codex / --agy / --ink），随亮暗主题切换
import { raw } from '../lib/html.js';

const r2 = (n) => Math.round(n * 100) / 100;
const polar = (cx, cy, deg, r) => [r2(cx + r * Math.cos((deg * Math.PI) / 180)), r2(cy + r * Math.sin((deg * Math.PI) / 180))];
// 观测源方位与海报一致：Claude 在上，Codex 左下，Antigravity 右下
const SOURCES = [
  { k: 'claude', a: -90, tag: 'C' },
  { k: 'codex', a: 150, tag: 'X' },
  { k: 'agy', a: 30, tag: 'G' },
];

/**
 * 标志：刻度盘外环 + 三个彩色席位 + 三个交叠的测距圆 + 共识准星
 * 与海报主图同构，缩小后仍可辨认：外环与席位点决定轮廓；48px 以上才画准星十字，小尺寸只保留共识点
 * @param {object} o { size, title }
 */
export function logoMark({ size = 36, title = '' } = {}) {
  const c = 20;
  const R = 18;
  const seatAngles = { claude: -90, codex: 150, agy: 30 };
  const ticks = [];
  for (let a = 0; a < 360; a += 30) {
    if ([270, 150, 30].includes(a)) continue;
    const [x1, y1] = polar(c, c, a, R);
    const [x2, y2] = polar(c, c, a, R - 2.4);
    ticks.push(`M${x1} ${y1}L${x2} ${y2}`);
  }
  const circles = SOURCES.map((s) => {
    const [x, y] = polar(c, c, s.a, 4.7);
    return `<circle class="mk-${s.k}" cx="${x}" cy="${y}" r="7.9"/>`;
  }).join('');
  const seats = SOURCES.map((s) => {
    const [x, y] = polar(c, c, seatAngles[s.k], R);
    return `<circle class="mk-seat mk-${s.k}" cx="${x}" cy="${y}" r="2.7"/>`;
  }).join('');
  return raw(`<svg class="logo-mark" width="${size}" height="${size}" viewBox="0 0 40 40" ${title ? `role="img" aria-label="${title}"` : 'aria-hidden="true"'} focusable="false">
<circle class="mk-rim" cx="${c}" cy="${c}" r="${R}"/><path class="mk-ticks" d="${ticks.join('')}"/>
<g class="mk-rings">${circles}</g>
<g class="mk-cross">${size >= 48 ? `<path d="M${c - 4.6} ${c}h2.4M${c + 2.2} ${c}h2.4M${c} ${c - 4.6}v2.4M${c} ${c + 2.2}v2.4"/>` : ''}<circle class="halo" cx="${c}" cy="${c}" r="2.3"/><circle cx="${c}" cy="${c}" r="${size >= 48 ? 1.25 : 1.5}"/></g>
${seats}
</svg>`);
}

// 首页外圈的六站闭环，顺时针自正上方起；与宣发短片的流程轨道一致
export const FLOW_STEPS = ['资讯提交', '读者议题', '讨论与质询', '审核发布', '再次审议', '更新通知'];

/**
 * 测定刻度盘：刻度环 + 三组测距环 + 席位 + 共识准星
 * flow 为 true 时外加六站闭环（不与 labels 同用）：加载动画中亮弧顺时针走过各站，走到“讨论与质询”时共识点闪一次，只播一轮
 * @param {object} o { size, labels: 是否标注席位名称, flow: 是否画外圈流程, animate: 是否加载动画, id }
 */
export function dial({ size = 420, labels = false, flow = false, animate = false, id = 'dial' } = {}) {
  const withFlow = flow && !labels;
  const W = labels ? 520 : withFlow ? 640 : 420;
  const cx = W / 2;
  const cy = labels ? 270 : withFlow ? 280 : 210;
  const H = labels ? 520 : withFlow ? 560 : 420;
  const R = 180;
  const d = 72;
  const rMax = 100;
  const step = 10;
  const out = [];

  // 外圈虚线与刻度：每 3° 一刻，15° 中刻，45° 长刻
  out.push(`<circle class="dl-orbit" cx="${cx}" cy="${cy}" r="${R + 12}"/>`);
  out.push(`<circle class="dl-rim" cx="${cx}" cy="${cy}" r="${R}"/>`);
  const ticks = [];
  for (let a = 0; a < 360; a += 3) {
    const L = a % 45 === 0 ? 13 : a % 15 === 0 ? 8 : 4;
    const [x1, y1] = polar(cx, cy, a, R);
    const [x2, y2] = polar(cx, cy, a, R - L);
    ticks.push(`<line class="${a % 15 === 0 ? 'dl-tick major' : 'dl-tick'}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`);
  }
  out.push(`<g>${ticks.join('')}</g>`);

  // 三组测距环
  SOURCES.forEach((s, i) => {
    const [x, y] = polar(cx, cy, s.a, d);
    const rings = [];
    for (let r = step; r <= rMax; r += step) {
      const outer = r + step > rMax;
      rings.push(`<circle class="${outer ? 'dl-ring outer' : 'dl-ring'}" cx="${x}" cy="${y}" r="${outer ? rMax : r}" style="--o:${r2(0.18 + 0.5 * (r / rMax))}"/>`);
    }
    out.push(`<g class="dl-src dl-${s.k}" style="--i:${i}">
<circle class="dl-field" cx="${x}" cy="${y}" r="${rMax}"/>${rings.join('')}
<line class="dl-ray" x1="${x}" y1="${y}" x2="${cx}" y2="${cy}"/><circle class="dl-core" cx="${x}" cy="${y}" r="3.5"/>
</g>`);
    if (labels) {
      const off = { claude: [0, -12, 'middle'], codex: [-10, 18, 'end'], agy: [10, 18, 'start'] }[s.k];
      out.push(`<text class="dl-tag dl-${s.k}-t" x="${x + off[0]}" y="${y + off[1]}" text-anchor="${off[2]}">${s.tag}</text>`);
    }
  });

  // 共识准星
  out.push(`<g class="dl-cross"><path d="M${cx - 22} ${cy}h44M${cx} ${cy - 22}v44"/><circle class="ring" cx="${cx}" cy="${cy}" r="9"/><circle class="dot" cx="${cx}" cy="${cy}" r="3.5"/></g>`);

  // 五个席位：三个计票席实心，两个主持席空心
  const seat = (a, k, filled) => {
    const [x, y] = polar(cx, cy, a, R);
    return `<circle class="dl-seat ${filled ? 'filled' : 'hollow'} dl-${k}" cx="${x}" cy="${y}" r="${filled ? 9 : 7.5}"/>`;
  };
  out.push(seat(-90, 'claude', true), seat(150, 'codex', true), seat(30, 'agy', true), seat(-118, 'claude', false), seat(-62, 'codex', false));

  if (labels) {
    const t = (x, y, s, cls, anchor = 'middle') => `<text class="${cls}" x="${r2(x)}" y="${r2(y)}" text-anchor="${anchor}">${s}</text>`;
    const [vx, vy] = polar(cx, cy, -90, R);
    out.push(t(vx, vy - 22, '核验席', 'dl-lb dl-claude-t'));
    let [hx, hy] = polar(cx, cy, -118, R);
    out.push(t(hx - 14, hy - 6, '主主持（不计票）', 'dl-lb muted', 'end'));
    [hx, hy] = polar(cx, cy, -62, R);
    out.push(t(hx + 14, hy - 6, '第二主持（不计票）', 'dl-lb muted', 'start'));
    [hx, hy] = polar(cx, cy, 150, R);
    out.push(t(hx - 16, hy + 26, '质疑席', 'dl-lb dl-codex-t', 'end'));
    [hx, hy] = polar(cx, cy, 30, R);
    out.push(t(hx + 16, hy + 26, '顾问席', 'dl-lb dl-agy-t', 'start'));
    out.push(`<text class="dl-lb halo" x="${cx + 16}" y="${cy - 30}">共识</text><text class="dl-num halo" x="${cx + 16}" y="${cy - 12}">≥ 2/3</text>`);
  }

  if (withFlow) {
    // 外圈轨道与亮弧：pathLength 归一为 100，便于用 dashoffset 画出整圈
    const RF = 220;
    out.push(`<circle class="fl-track" cx="${cx}" cy="${cy}" r="${RF}"/>`);
    out.push(`<circle class="fl-arc" cx="${cx}" cy="${cy}" r="${RF}" pathLength="100" transform="rotate(-90 ${cx} ${cy})"/>`);
    out.push(`<g class="fl-head" style="transform-origin:${cx}px ${cy}px"><circle cx="${cx}" cy="${cy - RF}" r="6"/></g>`);
    FLOW_STEPS.forEach((name, i) => {
      const a = -90 + i * 60;
      const [x, y] = polar(cx, cy, a, RF);
      // 标签放在圆环外侧：上下两站居中，左右四站向外
      const [lx, ly, anchor] = a === -90 ? [x, y - 26, 'middle'] : a === 90 ? [x, y + 40, 'middle'] : x > cx ? [x + 22, y + 6, 'start'] : [x - 22, y + 6, 'end'];
      out.push(`<g class="fl-st" style="--i:${i}"><circle class="fl-node" cx="${x}" cy="${y}" r="13"/><text class="fl-no" x="${x}" y="${r2(y + 5.5)}" text-anchor="middle">${i + 1}</text><text class="fl-lb" x="${r2(lx)}" y="${r2(ly)}" text-anchor="${anchor}">${name}</text></g>`);
    });
  }

  const aria = withFlow
    ? `AI 讨论组流程：三个模型的测距环交叠于共识点；外圈依次为${FLOW_STEPS.join('、')}，首尾相接形成闭环`
    : '三角测定示意：三个模型各自的测距环交叠于共识点';
  return raw(`<svg class="dial${withFlow ? ' flow' : ''}${animate ? ' animate' : ''}" id="${id}" viewBox="0 0 ${W} ${H}" width="${size}" height="${Math.round((size * H) / W)}" role="img" aria-label="${aria}">
${out.join('\n')}
</svg>`);
}
