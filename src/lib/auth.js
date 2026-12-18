// 认证工具：口令哈希、签名值、限流、两步验证（TOTP）
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function sha256(s) {
  return createHash('sha256').update(String(s)).digest('hex');
}

// 恒定时间字符串比较。直接按字节比较并补齐到相同长度，避免把口令、令牌等
// 敏感输入送入通用哈希（SHA-256 不是口令存储算法，也无需为等值比较计算摘要）。
export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  const len = Math.max(x.length, y.length, 1);
  const xp = Buffer.alloc(len);
  const yp = Buffer.alloc(len);
  x.copy(xp);
  y.copy(yp);
  const equal = timingSafeEqual(xp, yp);
  return equal && x.length === y.length;
}

// scrypt 口令哈希：scrypt$N$r$p$salt$hash
// N=2^15（约 32 MB 内存）兼顾强度与小内存服务器上的并发；参数写在哈希里，旧哈希登录成功后自动升级
const SCRYPT = { N: 32768, r: 8, p: 1 };
const SCRYPT_MAXMEM = 128 * 1024 * 1024;

export function hashPassword(pw) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(pw), salt, 32, { ...SCRYPT, maxmem: SCRYPT_MAXMEM });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, N, r, p, salt, hash] = stored.split('$');
  // 拒绝异常参数，防止被篡改的哈希拖垮内存
  if (!(+N >= 1024 && +N <= 1048576 && +r >= 1 && +r <= 32 && +p >= 1 && +p <= 4)) return false;
  try {
    const calc = scryptSync(String(pw), Buffer.from(salt, 'base64url'), 32, { N: +N, r: +r, p: +p, maxmem: SCRYPT_MAXMEM });
    const expect = Buffer.from(hash, 'base64url');
    return expect.length === calc.length && timingSafeEqual(calc, expect);
  } catch {
    return false;
  }
}

// 哈希参数低于当前标准时返回 true，调用方在验证成功后重新哈希
export function needsRehash(stored) {
  if (!stored || !stored.startsWith('scrypt$')) return true;
  const [, N, r, p] = stored.split('$');
  return +N < SCRYPT.N || +r < SCRYPT.r || +p < SCRYPT.p;
}

export function newToken(prefix = 'rs') {
  return `${prefix}_${randomBytes(24).toString('base64url')}`;
}

// 签名值：payload.签名；t 为用途类型，不同用途的值互不通用
export function createSigner(secret) {
  const sign = (data) => createHmac('sha256', secret).update(data).digest('base64url');
  return {
    sign,
    seal(type, obj, ttlSec) {
      const payload = Buffer.from(JSON.stringify({ ...obj, t: type, exp: Math.floor(Date.now() / 1000) + ttlSec })).toString('base64url');
      return `${payload}.${sign(payload)}`;
    },
    unseal(type, value) {
      if (!value || typeof value !== 'string' || value.length > 4096) return null;
      const i = value.lastIndexOf('.');
      if (i <= 0) return null;
      const payload = value.slice(0, i);
      const sig = value.slice(i + 1);
      if (!safeEqual(sig, sign(payload))) return null;
      try {
        const obj = JSON.parse(Buffer.from(payload, 'base64url').toString());
        if (obj.t !== type) return null;
        if (!obj.exp || obj.exp < Date.now() / 1000) return null;
        return obj;
      } catch {
        return null;
      }
    },
  };
}

// 限流键：IPv6 按 /64 前缀归并（单个用户通常持有整个 /64），IPv4 按单个地址
export function clientKey(ip) {
  const s = String(ip || '').replace(/^::ffff:/i, '');
  if (!s.includes(':')) return s;
  const [head] = s.split('%');
  const parts = head.split('::');
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  const full = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return full.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/**
 * 失败计数限流：窗口内失败达到 max 次即拦截
 * 记录数超过 maxKeys 时淘汰最早的记录（不会整体清空，避免被刷满后重置所有计数）
 */
export function createRateLimiter({ max = 10, windowMs = 15 * 60 * 1000, maxKeys = 50000 } = {}) {
  const hits = new Map();
  const live = (key) => {
    const e = hits.get(key);
    if (e && Date.now() > e.reset) { hits.delete(key); return null; }
    return e || null;
  };
  return {
    blocked(key) {
      const e = live(key);
      return !!e && e.count >= max;
    },
    fail(key) {
      const e = live(key);
      if (e) e.count++;
      else {
        hits.set(key, { count: 1, reset: Date.now() + windowMs });
        while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
      }
    },
    reset(key) { hits.delete(key); },
    count(key) { const e = live(key); return e ? e.count : 0; },
  };
}

/**
 * 请求频率限制（固定窗口）：窗口内请求数超过 max 返回 false
 */
export function createThrottle({ max = 60, windowMs = 60 * 1000, maxKeys = 50000 } = {}) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || now > e.reset) {
      hits.delete(key);
      e = { count: 0, reset: now + windowMs };
      hits.set(key, e);
      while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
    }
    e.count++;
    return e.count <= max;
  };
}

// ---------- 两步验证（RFC 6238 TOTP，30 秒步长，6 位，SHA-1，兼容常见验证器应用） ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function newTotpSecret() {
  return base32Encode(randomBytes(20));
}

export function totpCode(secret, step = Math.floor(Date.now() / 30000)) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 1000000).padStart(6, '0');
}

/**
 * 校验验证码：允许前后各 1 个步长的时钟偏差
 * lastStep：上次成功使用的步长，同一步长的验证码不能重复使用（防重放）
 * 返回成功的步长，失败返回 0
 */
export function verifyTotp(secret, code, lastStep = 0) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c) || !secret) return 0;
  const now = Math.floor(Date.now() / 30000);
  for (const step of [now - 1, now, now + 1]) {
    if (step <= lastStep) continue;
    if (safeEqual(totpCode(secret, step), c)) return step;
  }
  return 0;
}

export function totpUri(secret, account, issuer) {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
