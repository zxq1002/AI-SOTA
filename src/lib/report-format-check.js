// 发布回执的非阻断 format_check 统计：en/zh 围栏配对情况（数量、未配对、是否严格交替）。
// 口径统一由 src/lib/bilingual-fences.js 的 markdown-it 块级解析给出：只认严格 3 反引号单语言词 en/zh。
// 服务端只统计不拦截；异常时返回保守零统计，避免非阻断回执演变为 500。
import { analyzeFencePairs as analyze } from './bilingual-fences.js';

const EMPTY = { en_fences: 0, zh_fences: 0, pairs: 0, unpaired: 0, strictly_alternating: false };

export function analyzeFencePairs(text) {
  try {
    return analyze(text);
  } catch {
    return { ...EMPTY };
  }
}
