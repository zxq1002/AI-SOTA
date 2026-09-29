// 内置标准脱敏规则
// 规则的匹配逻辑固定在代码中；后台只能调整启用状态与处置动作，不能改写正则
// action：mask 自动脱敏 | block 须人工确认后才能发布 | warn 仅提示、默认保留

const stars = (n) => '*'.repeat(Math.max(1, n));

// 身份证校验位（GB 11643）
function validIdCard(id) {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(id[i]) * w[i];
  return codes[sum % 11] === id[17].toUpperCase();
}

// 银行卡 Luhn 校验
function luhn(num) {
  let sum = 0;
  let dbl = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let d = Number(num[i]);
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

// 常见占位值：文档里的示例配置不应当作真实凭据
const PLACEHOLDER_RE = /^(?:x{3,}|\*{3,}|\.{3,}|-+|<.*|\$\{.*|\{\{.*|%.*|your[_-]?.*|my[_-]?.*|example.*|sample.*|changeme|change[_-]?me|placeholder|redacted|null|none|nil|true|false|undefined|string|str|required|optional|secret|password|passwd|pass|pwd|token|口令|密码|\[已脱敏.*)$/i;

function ipOctets(s) {
  const p = s.split('.').map(Number);
  return p.length === 4 && p.every((n, i) => Number.isInteger(n) && n >= 0 && n <= 255 && String(n) === s.split('.')[i]) ? p : null;
}

export const BUILTIN_RULES = [
  {
    key: 'private_key',
    name: '私钥块',
    action: 'mask',
    note: 'PEM 格式私钥（RSA / EC / OpenSSH 等），整块替换',
    re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/g,
    replace: () => '[已脱敏:私钥]',
  },
  {
    key: 'cloud_access_key',
    name: '云厂商 AccessKey',
    action: 'mask',
    note: 'AWS AKIA/ASIA、阿里云 LTAI、腾讯云 AKID、华为云等访问密钥 ID',
    re: /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|LTAI[0-9A-Za-z]{12,20}|AKID[0-9A-Za-z]{32})\b/g,
    replace: (m) => m.slice(0, 4) + '[已脱敏]',
  },
  {
    key: 'vcs_token',
    name: '代码托管令牌',
    action: 'mask',
    note: 'GitHub ghp_/gho_/github_pat_、GitLab glpat- 等个人访问令牌',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}|glpat-[A-Za-z0-9_-]{20,})\b/g,
    replace: (m) => m.split(/[_-]/)[0] + '_[已脱敏]',
  },
  {
    key: 'llm_api_key',
    name: '模型服务 API Key',
    action: 'mask',
    note: 'OpenAI / Anthropic / DeepSeek 等 sk- 前缀密钥，Google AIza 密钥',
    re: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}|AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/g,
    replace: (m) => (m.startsWith('AIza') ? 'AIza' : 'sk-') + '[已脱敏]',
  },
  {
    key: 'slack_token',
    name: 'Slack / 飞书 / 钉钉机器人凭据',
    action: 'mask',
    note: 'Slack xox 令牌；飞书、钉钉、企业微信 Webhook 地址中的密钥段',
    re: /\bxox[abprs]-[A-Za-z0-9-]{10,}|https:\/\/(?:open\.feishu\.cn\/open-apis\/bot\/v2\/hook|oapi\.dingtalk\.com\/robot\/send\?access_token=|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=)[/]?[A-Za-z0-9-]{16,}/g,
    replace: (m) => (m.startsWith('xox') ? m.slice(0, 5) + '[已脱敏]' : m.replace(/[A-Za-z0-9-]{16,}$/, '[已脱敏]')),
  },
  {
    key: 'jwt',
    name: 'JWT 令牌',
    action: 'mask',
    note: '三段式 eyJ… 令牌',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    replace: () => '[已脱敏:JWT]',
  },
  {
    key: 'url_credential',
    name: 'URL 内嵌账号密码',
    action: 'mask',
    note: '形如 scheme://user:password@host 的连接串',
    re: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s:/@'"`]{1,64}):([^\s@/'"`]{1,128})@/gi,
    validate: (m, g) => !PLACEHOLDER_RE.test(g[3]) && g[3] !== '****',
    replace: (m, g) => `${g[1]}${g[2]}:****@`,
  },
  {
    key: 'credential_assign',
    name: '密码 / 密钥赋值',
    action: 'block',
    note: 'password=、secret:、token=、密码： 等赋值语句中的取值；占位符与纯字母标识符不计',
    re: /(\b(?:password|passwd|pwd|secret|client_secret|secret_key|access_key|access_token|refresh_token|api_key|apikey|auth_token|private_key)\b|密码|口令|密钥)(\s*["']?\s*(?:[:=：]|=>)\s*["']?)([^\s"'`,;，；<>()[\]{}|]{6,128})/gi,
    validate: (m, g) => {
      const v = g[3];
      if (PLACEHOLDER_RE.test(v)) return false;
      // 纯字母或变量引用（如 ctx.Value、os.Getenv）多为代码标识符
      if (/^[A-Za-z_]+$/.test(v) && v.length < 16) return false;
      if (/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+(?:\(.*)?$/.test(v)) return false;
      if (/^[\u3400-\u9fff]/.test(v)) return false;
      return true;
    },
    // 只替换取值部分
    span: (m, g, idx) => {
      const off = g[1].length + g[2].length;
      return [idx + off, idx + off + g[3].length];
    },
    replace: () => '******',
  },
  {
    key: 'cn_id_card',
    name: '居民身份证号',
    action: 'mask',
    note: '18 位身份证号，带校验位验证；保留前 3 位与后 4 位',
    re: /(?<![0-9A-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g,
    validate: (m) => validIdCard(m),
    replace: (m) => m.slice(0, 3) + stars(11) + m.slice(-4),
  },
  {
    key: 'cn_mobile',
    name: '手机号码',
    action: 'mask',
    note: '中国大陆 11 位手机号，可带 +86；保留前 3 位与后 4 位',
    re: /(?<![\d.\-/])(?:\+?86[- ]?)?1[3-9]\d{9}(?![\d.\-/])/g,
    replace: (m) => { const d = m.slice(-11); return m.slice(0, m.length - 11) + d.slice(0, 3) + '****' + d.slice(-4); },
  },
  {
    key: 'bank_card',
    name: '银行卡号',
    action: 'mask',
    note: '16–19 位卡号（可含空格或短横线），带 Luhn 校验；保留前 4 位与后 4 位',
    re: /(?<![\d.])[3-6]\d{3}(?:[ -]?\d){12,15}(?![\d.]|[ -]\d)/g,
    validate: (m) => { const d = m.replace(/[ -]/g, ''); return d.length >= 16 && d.length <= 19 && luhn(d); },
    replace: (m) => { const d = m.replace(/[ -]/g, ''); return d.slice(0, 4) + stars(d.length - 8) + d.slice(-4); },
  },
  {
    key: 'email',
    name: '电子邮箱',
    action: 'mask',
    note: '保留首字符与域名；git@、noreply 与 example 域名不计',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}\b/g,
    validate: (m) => {
      const [local, domain] = m.split('@');
      if (/^git$/i.test(local)) return false;
      if (/^(?:no-?reply|donotreply|user|username|someone|test|foo|name)$/i.test(local)) return false;
      if (/(^|\.)(?:example\.(?:com|org|net)|example|test|localhost|invalid|users\.noreply\.github\.com)$/i.test(domain)) return false;
      if (/\.(?:png|jpe?g|gif|svg|webp|js|css|md)$/i.test(domain)) return false;
      return true;
    },
    replace: (m) => { const [local, domain] = m.split('@'); return local[0] + '***@' + domain; },
  },
  {
    key: 'ipv4',
    name: 'IPv4 地址',
    action: 'mask',
    note: '具体主机地址（内网或公网），只保留第一段；回环、0.0.0.0、广播、网段写法（带 /掩码）、路径中的版本号（如 docs/1.0.0.2/）不计',
    // 排除：前面是数字或点、单斜杠路径段（URL 主机前的 // 仍计入）、版本前缀 v
    re: /(?<!(?:[\d.]|[^/]\/|[vV]))(?:\d{1,3}\.){3}\d{1,3}(?![\d.]|\/\d)/g,
    validate: (m) => {
      const o = ipOctets(m);
      if (!o) return false;
      if (o[0] === 127 || o[0] === 0 || o[0] >= 224) return false;
      if (o[3] === 0 || o[3] === 255) return false;
      // 文档保留地址 RFC 5737
      if ((o[0] === 192 && o[1] === 0 && o[2] === 2) || (o[0] === 198 && o[1] === 51 && o[2] === 100) || (o[0] === 203 && o[1] === 0 && o[2] === 113)) return false;
      return true;
    },
    replace: (m) => `${m.split('.')[0]}.*.*.*`,
  },
];

export const BUILTIN_BY_KEY = Object.fromEntries(BUILTIN_RULES.map((r) => [r.key, r]));
