// 发布回执的非阻断 format_check 统计：en/zh 围栏配对情况（数量、未配对、是否严格交替）。
// 口径与渲染器一致：围栏块取 info 首词小写；en 块与紧邻的 zh 块（两块之间只允许空行）构成一对；
// 服务端只统计不拦截，供 Agent 与审核页立即发现「零围栏」类事故。
const FENCE_OPEN = /^ {0,3}```[ \t]*([A-Za-z][A-Za-z0-9_-]*)[ \t]*$/;
const FENCE_CLOSE = /^ {0,3}```[ \t]*$/;

export function analyzeFencePairs(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  // 解析全部围栏块（开栏行到闭栏行；未闭合的块视为不可配对但仍计数）
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const match = FENCE_OPEN.exec(lines[i]);
    if (match) {
      const info = match[1].toLowerCase();
      const start = i + 1;
      let j = i + 1;
      while (j < lines.length && !FENCE_CLOSE.test(lines[j])) j++;
      blocks.push({ info, start, end: j < lines.length ? j + 1 : lines.length, closed: j < lines.length });
      i = j + 1;
    } else i++;
  }
  // en 块之后（跳过空行）紧邻 zh 块才构成一对；中间出现其他围栏块或正文则不配对（与渲染器 token 邻接一致）
  const pairs = [];
  let k = 0;
  while (k < blocks.length) {
    if (blocks[k].info === 'en' && blocks[k].closed && k + 1 < blocks.length
        && blocks[k + 1].info === 'zh' && blocks[k + 1].closed) {
      let blankOnly = true;
      for (let x = blocks[k].end; x < blocks[k + 1].start - 1; x++) if (lines[x].trim() !== '') { blankOnly = false; break; }
      if (blankOnly) { pairs.push([blocks[k], blocks[k + 1]]); k += 2; continue; }
    }
    k++;
  }
  const enCount = blocks.filter((b) => b.info === 'en').length;
  const zhCount = blocks.filter((b) => b.info === 'zh').length;
  return {
    en_fences: enCount,
    zh_fences: zhCount,
    pairs: pairs.length,
    unpaired: enCount + zhCount - pairs.length * 2,
    strictly_alternating: pairs.length > 0 && pairs.length * 2 === enCount + zhCount,
  };
}
