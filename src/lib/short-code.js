// 报告短链接 /s/<短码>：随机生成，不用自增 id。私密、未上架报告不出现在公开列表，
// 自增 id 可被逐个遍历，跳转地址会暴露这些报告的链接标识（多取自标题）
import { randomBytes } from 'node:crypto';

// 去掉易混淆的 0 O o 1 l I，便于手抄与口述；56 个字符 × 6 位约 3.1×10¹⁰ 种组合
export const SHORT_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
export const SHORT_LEN = 6;
export const SHORT_RE = new RegExp(`^[${SHORT_ALPHABET}]{${SHORT_LEN}}$`);

export function newShortCode() {
  // 拒绝采样：只取小于 56×4=224 的字节，避免取模偏差
  const limit = SHORT_ALPHABET.length * Math.floor(256 / SHORT_ALPHABET.length);
  let out = '';
  while (out.length < SHORT_LEN) {
    for (const b of randomBytes(SHORT_LEN * 2)) {
      if (b < limit) out += SHORT_ALPHABET[b % SHORT_ALPHABET.length];
      if (out.length === SHORT_LEN) break;
    }
  }
  return out;
}

export const isShortCode = (s) => SHORT_RE.test(String(s || ''));

export const shortPath = (code) => `/s/${code}`;
