// 报告类型注册表：由 store 从数据库加载，并在增删改后刷新；页面模板从这里读取名称与说明
// 单进程应用，模块级缓存即可

let list = [];
let byKey = new Map();

export const KEY_RE = /^[a-z][a-z0-9-]{1,31}$/;
// 旧版英文别名，兼容已有链接与命令行参数
const ALIASES = { research: 'external' };
// 找不到分类时使用的默认分类
export const DEFAULT_CATEGORY = 'external';

export function setCategories(rows) {
  list = [...rows].sort((a, b) => a.sort - b.sort || a.key.localeCompare(b.key));
  byKey = new Map(list.map((c) => [c.key, c]));
}

export function categories() {
  return list;
}

export function getCategory(key) {
  return byKey.get(key) || null;
}

export function normCategory(v) {
  if (!v) return null;
  const k = ALIASES[v] || v;
  return byKey.has(k) ? k : null;
}

export function catName(key) {
  const c = byKey.get(key);
  return c ? c.name : key || '未分类';
}

export function catDesc(key) {
  const c = byKey.get(key);
  return c ? c.description : '';
}

// 分类图标键（取值见 views/cat-icons.js）
export function catIconKey(key) {
  const c = byKey.get(key);
  return c && c.icon ? c.icon : 'document';
}

// 讨论组样式：三色标记、讨论组说明卡片、关于页链接
export function isConsensus(key) {
  const c = byKey.get(key);
  return !!c && c.style === 'consensus';
}

export function fallbackCategory() {
  if (byKey.has(DEFAULT_CATEGORY)) return DEFAULT_CATEGORY;
  return list[0] ? list[0].key : DEFAULT_CATEGORY;
}
