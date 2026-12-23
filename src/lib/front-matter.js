// front matter 解析：只接受 YAML（js-yaml 5 CORE_SCHEMA，不执行代码）与 JSON。
// 取代 gray-matter：其内置的 javascript 引擎会对 `---js` 块执行 eval，报告正文（含议题终稿）不可信。
import { loadAll, CORE_SCHEMA, YAMLException } from 'js-yaml';

const OPEN = '---';
// 结束分隔行：独占一行的 ---（允许行尾空白）
const CLOSE_RE = /\r?\n---[ \t]*(?:\r?\n|$)/;
// 单独 CR 换行（旧式 Mac）下的结束分隔行；仅用于剥离文首区块，不解析元数据
const LONE_CR_CLOSE_RE = /\r---[ \t]*(?:\r|$)/;

/**
 * 解析 Markdown 开头的 front matter
 * @param {string} input 原文
 * @returns {{ data: object, content: string }} 无 front matter 时 data 为空对象、content 为原文（去掉 BOM）
 * @throws 声明了 YAML/JSON 以外的语言或内容无法解析时抛出，由调用方按普通正文处理
 */
export function parseFrontMatter(input) {
  let str = String(input ?? '');
  if (str.charCodeAt(0) === 0xfeff) str = str.slice(1);
  // ---- 等更长的分隔线是水平线，不是 front matter
  if (!str.startsWith(OPEN) || str[OPEN.length] === '-') return { data: {}, content: str };

  const rest = str.slice(OPEN.length);
  // 单独 CR 分隔的文首区块：markdown-it 会在解析前把单独 CR 规范化为换行，
  // 若不剥离会把区块内容渲染成水平线与标题（污染目录并可能被 setext 语法误读）。
  // 与标准换行的处理保持一致：此类写法不被识别为 front matter 元数据（fail-closed，
  // 不激活 history: keep 等指令），仅按区块边界从正文移除。
  const firstBreak = rest.search(/[\r\n]/);
  if (firstBreak >= 0 && rest[firstBreak] === '\r' && rest[firstBreak + 1] !== '\n') {
    const loneClose = LONE_CR_CLOSE_RE.exec(rest);
    if (!loneClose) return { data: {}, content: str };
    return { data: {}, content: rest.slice(loneClose.index + loneClose[0].length) };
  }
  const eol = rest.search(/\r?\n|$/);
  const lang = rest.slice(0, eol).trim().toLowerCase();
  const close = CLOSE_RE.exec(rest.slice(eol));
  // 没有结束分隔行：按普通正文处理（开头的 --- 是水平线）
  if (!close) return { data: {}, content: str };

  // 先校验语言：其他语言的块不论内容如何都不解析、不移除，由调用方按正文保留
  const isJson = lang === 'json';
  if (lang && !isJson && lang !== 'yaml' && lang !== 'yml') throw new Error(`不支持的 front matter 语言：${lang.slice(0, 20)}`);

  const block = rest.slice(eol, eol + close.index);
  const content = rest.slice(eol + close.index + close[0].length);
  // YAML 中只有注释或空白时解析结果为空（js-yaml v5 的 load 会对空流抛错，改用 loadAll 保持单文档与空块兼容）；
  // JSON 严格按 JSON 语法解析，空块或注释同样报错
  let data;
  if (isJson) {
    data = JSON.parse(block);
  } else {
    const docs = loadAll(block, { schema: CORE_SCHEMA });
    if (docs.length > 1) throw new YAMLException('expected a single document in the stream, but found more');
    data = docs[0];
  }
  return { data: data && typeof data === 'object' && !Array.isArray(data) ? data : {}, content };
}

/** 与渲染器共用的安全包裹：front matter 解析失败时按普通正文处理，保留原文。 */
export function parseFrontMatterSafe(input) {
  try {
    return parseFrontMatter(input);
  } catch {
    return { data: {}, content: String(input ?? '') };
  }
}
