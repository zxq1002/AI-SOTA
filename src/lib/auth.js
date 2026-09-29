// 认证：管理员会话（无状态 HMAC Cookie）、发布令牌、私密报告口令
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function sha256(s) {
  return createHash('sha256').update(String(s)).digest('hex');
}

export function safeEqual(a, b) {
  const x = createHash('sha256').update(String(a)).digest();
  const y = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(x, y);
}

// scrypt 口令哈希：scrypt$N$r$p$salt$hash
export function hashPassword(pw) {
  const salt = randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const hash = scryptSync(String(pw), salt, 32, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, N, r, p, salt, hash] = stored.split('$');
  try {
    const calc = scryptSync(String(pw), Buffer.from(salt, 'base64url'), 32, { N: +N, r: +r, p: +p });
    const expect = Buffer.from(hash, 'base64url');
    return expect.length === calc.length && timingSafeEqual(calc, expect);
  } catch {
    return false;
  }
}

export function newToken(prefix = 'rs') {
  return `${prefix}_${randomBytes(24).toString('base64url')}`;
}

export function createSigner(secret) {
  const sign = (data) => createHmac('sha256', secret).update(data).digest('base64url');
  return {
    sign,
    // 生成带过期时间的签名值
    seal(obj, ttlSec) {
      const payload = Buffer.from(JSON.stringify({ ...obj, exp: Math.floor(Date.now() / 1000) + ttlSec })).toString('base64url');
      return `${payload}.${sign(payload)}`;
    },
    unseal(value) {
      if (!value || typeof value !== 'string') return null;
      const i = value.lastIndexOf('.');
      if (i <= 0) return null;
      const payload = value.slice(0, i);
      const sig = value.slice(i + 1);
      if (!safeEqual(sig, sign(payload))) return null;
      try {
        const obj = JSON.parse(Buffer.from(payload, 'base64url').toString());
        if (!obj.exp || obj.exp < Date.now() / 1000) return null;
        return obj;
      } catch {
        return null;
      }
    },
  };
}

// 登录失败限流：同一 IP 15 分钟内最多 10 次失败
export function createRateLimiter({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
  const hits = new Map();
  return {
    blocked(key) {
      const e = hits.get(key);
      if (!e) return false;
      if (Date.now() > e.reset) { hits.delete(key); return false; }
      return e.count >= max;
    },
    fail(key) {
      const e = hits.get(key);
      if (!e || Date.now() > e.reset) hits.set(key, { count: 1, reset: Date.now() + windowMs });
      else e.count++;
      if (hits.size > 10000) hits.clear();
    },
    reset(key) { hits.delete(key); },
  };
}
