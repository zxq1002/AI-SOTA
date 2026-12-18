import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileRules, scan, applyDecisions, validatePattern } from '../src/lib/scanner.js';
import { BUILTIN_RULES } from '../src/lib/rules-builtin.js';

const builtin = compileRules(BUILTIN_RULES.map((r, i) => ({ id: i + 1, builtin_key: r.key, kind: 'builtin', name: r.name, action: r.action, enabled: 1 })));
const keys = (text, rules = builtin, wl = []) => scan(text, rules, wl).hits.map((h) => h.ruleKey);
const masked = (text, rules = builtin, wl = []) => { const r = scan(text, rules, wl); return applyDecisions(text, r.hits).content; };

test('标准规则：个人信息', () => {
  assert.equal(masked('电话 13812345678。'), '电话 138****5678。');
  assert.equal(masked('+86 13812345678'), '+86 138****5678');
  assert.equal(masked('身份证 11010519491231002X'), '身份证 110***********002X');
  assert.deepEqual(keys('身份证 110105194912310021'), [], '校验位错误不计');
  assert.equal(masked('卡 6222 0212 3456 7890 128'), '卡 6222***********0128');
  assert.equal(masked('卡3 6225-8801-2345-6783 止'), '卡3 6225********6783 止');
  assert.deepEqual(keys('编号 6222021234567890'), [], 'Luhn 不通过不计');
  assert.equal(masked('mail zhangsan@corp.cn'), 'mail z***@corp.cn');
  assert.deepEqual(keys('git@github.com:org/repo.git noreply@x.com a@example.com'), []);
});

test('标准规则：凭据', () => {
  assert.equal(masked('AKIAIOSFODNN7EXAMPLE'), 'AKIA[已脱敏]');
  // 伪造的令牌样例在运行时拼接，避免被代码托管平台的密钥扫描误报
  const fakeGh = 'ghp' + '_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
  assert.equal(masked(fakeGh), 'ghp_[已脱敏]');
  const fakeAnt = 'sk' + '-ant-' + 'abcdefghijklmnopqrstuvwxyz0123';
  assert.equal(masked(`key ${fakeAnt}`), 'key sk-[已脱敏]');
  assert.equal(masked('mysql://root:S3cret!@10.0.0.9:3306/db'), 'mysql://root:****@10.*.*.*:3306/db');
  assert.equal(masked('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'), '[已脱敏:私钥]');
  assert.equal(masked('password: Hunter2024!'), 'password: ******');
  assert.equal(masked('密码：abc12345'), '密码：******');
  // 占位符与代码标识符不计
  assert.deepEqual(keys('token: ${TOKEN}\npassword: <your-password>\ntoken = ctx.Value\npassword=changeme'), []);
  assert.deepEqual(keys('连接串示例 scheme://user:pass@host'), [], '文档中的占位口令不计');
});

test('IPv4 自动脱敏，只保留第一段；排除回环、网段、文档地址与路径中的版本号', () => {
  const r = scan('10.1.2.3 127.0.0.1 10.0.0.0/8 192.0.2.10 0.0.0.0 999.1.1.1 docs/1.0.0.2/x v1.2.3.4', builtin).hits;
  assert.deepEqual(r.map((h) => h.text), ['10.1.2.3']);
  assert.equal(r[0].action, 'mask');
  assert.equal(masked('连接 10.66.20.31:35548 与 52.40.18.7'), '连接 10.*.*.*:35548 与 52.*.*.*');
  assert.equal(masked('http://10.20.30.40/api'), 'http://10.*.*.*/api', 'URL 主机位置仍计入');
});

test('自定义关键词、正则与白名单', () => {
  const rules = compileRules([
    { id: 101, kind: 'keyword', name: '公司名', pattern: 'ACME银行', ignore_case: 1, action: 'mask', replacement: '某银行', enabled: 1 },
    { id: 102, kind: 'regex', name: '工号', pattern: 'EMP\\d{6}', ignore_case: 0, action: 'block', replacement: '', enabled: 1 },
    { id: 103, kind: 'keyword', name: '停用', pattern: '不生效', ignore_case: 1, action: 'mask', replacement: '', enabled: 0 },
  ]);
  const text = 'acme银行 员工 EMP123456 与 emp654321，不生效';
  const r = scan(text, rules);
  assert.deepEqual(r.hits.map((h) => h.ruleKey), ['custom:101', 'custom:102']);
  assert.equal(applyDecisions(text, r.hits).content, '某银行 员工 *** 与 emp654321，不生效');
  // 白名单覆盖的位置不命中
  assert.deepEqual(scan('联系 service@corp.cn', builtin, ['service@corp.cn']).hits, []);
  // 人工决定保留
  const h = scan('电话 13812345678', builtin).hits;
  assert.equal(applyDecisions('电话 13812345678', h, { [h[0].fp]: 'keep' }).content, '电话 13812345678');
});

test('重叠命中只保留一个，替换不重复', () => {
  const t = 'mysql://admin:13812345678@db';
  const r = scan(t, builtin);
  assert.equal(r.hits.length, 1);
  assert.equal(applyDecisions(t, r.hits).content, 'mysql://admin:****@db');
});

test('大图载荷不消耗命中额度，图片后的真实敏感信息仍被检出', () => {
  const png = 'data:image/png;base64,' + Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(40 * 1024, 0x41),
  ]).toString('base64');
  const rules = compileRules([
    ...BUILTIN_RULES.map((r, i) => ({ id: i + 1, builtin_key: r.key, kind: 'builtin', name: r.name, action: r.action, enabled: 1 })),
    { id: 900, kind: 'regex', name: '载荷噪声', pattern: 'QUFB', ignore_case: 0, action: 'warn', replacement: '', enabled: 1 },
  ]);
  const text = `![图](${png})\n电话 13812345678`;
  const r = scan(text, rules);
  assert.equal(r.truncated, false, '载荷不触发 MAX_HITS');
  assert.ok(r.hits.some((h) => h.ruleKey === 'cn_mobile' && h.text === '13812345678'));
  assert.ok(!r.hits.some((h) => h.ruleKey === 'custom:900'), '载荷内部不产生命中');
});

test('非图片 data 文本仍正常扫描；跨载荷自定义正则不能生成替换', () => {
  const text = '示例 data:text/plain;base64,QUJD 电话 13812345678';
  assert.ok(scan(text, builtin).hits.some((h) => h.ruleKey === 'cn_mobile'));
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const cross = compileRules([{ id: 901, kind: 'regex', name: '跨载荷', pattern: 'QUFB[\\s\\S]*?13812345678', ignore_case: 0, action: 'mask', replacement: 'X', enabled: 1 }]);
  const doc = `![图](${png})\n电话 13812345678`;
  assert.deepEqual(scan(doc, cross).hits, [], '命中不得跨越受保护载荷');
  const phoneHit = scan(doc, builtin).hits.find((h) => h.ruleKey === 'cn_mobile');
  assert.ok(phoneHit);
  assert.ok(!phoneHit.before.includes('iVBOR'), '审核上下文不带 base64 载荷');
});

test('只有真实图片载荷进入保护区：代码示例与载荷后紧邻的敏感信息仍被扫描', () => {
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const awsKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
  // 代码示例中的 data URI 不是真实图片，其后的 AWS Key 必须被检出。
  const code = `\`\`\`\nconst sample = "${png}";\n${awsKey}\n\`\`\``;
  assert.ok(scan(code, builtin).hits.some((h) => h.ruleKey === 'cloud_access_key'));
  // 真实图片载荷之后换行的敏感文本不能被吞进保护区。
  const doc = `![图](${png})\n${awsKey}`;
  const hit = scan(doc, builtin).hits.find((h) => h.ruleKey === 'cloud_access_key');
  assert.ok(hit);
  assert.equal(hit.line, 2);
  // 载荷与敏感词紧邻（仅空格分隔）时也只保护载荷本身。
  const adjacent = `![图](${png} ${awsKey})`;
  assert.ok(scan(adjacent, builtin).hits.some((h) => h.ruleKey === 'cloud_access_key'));
});

test('内联图片前缀空格/实体分隔符不破坏脱敏，邻近敏感词仍命中', () => {
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const awsKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const variants = [
    png.replace('data:', 'data: '),
    png.replace(',', '&#44;'),
    png.replace(',', '&#0000044;'),
    png.replace(',', '&#x2c;'),
  ];
  for (const uri of variants) {
    const text = `<img src="${uri}"> ${awsKey}`;
    const r = scan(text, builtin);
    assert.ok(r.hits.some((h) => h.ruleKey === 'cloud_access_key'), uri);
    const { content } = applyDecisions(text, r.hits);
    assert.ok(content.includes(uri), `图片原文逐字节保持：${uri}`);
    assert.ok(content.includes('AKIA[已脱敏]'), uri);
  }
});

test('转义引用标签的跨行定义：扫描与脱敏不破坏图片字节', () => {
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const awsKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const doc = `![图][r\\]:附图]\n\n> [r\\]:附图]:\n>   ${png}\n\n${awsKey}\n`;
  const r = scan(doc, builtin);
  assert.ok(r.hits.some((h) => h.ruleKey === 'cloud_access_key'), '相邻敏感词正常命中');
  const { content } = applyDecisions(doc, r.hits);
  assert.ok(content.includes(png), '图片 URI 逐字节保持');
  assert.ok(content.includes('AKIA[已脱敏]'), '相邻敏感词正常脱敏');
  const payloadRule = compileRules([{
    id: 991, kind: 'keyword', pattern: png.split(',')[1].slice(0, 8), action: 'mask', replacement: 'X', enabled: 1,
  }]);
  assert.equal(scan(doc, payloadRule).hits.length, 0, '载荷保护区不产生命中');
});

test('正则校验', () => {
  const codes = (...items) => String.fromCharCode(...items);
  assert.match(validatePattern('regex', '('), /正则语法错误/);
  assert.match(validatePattern('regex', 'a*'), /空字符串/);
  assert.equal(validatePattern('keyword', 'abc'), null);
  assert.match(validatePattern('regex', codes(40, 40, 97, 43, 41, 41, 43, 36)), /嵌套量词/); // ((a+))+$
  assert.match(validatePattern('regex', codes(91, 92, 49, 93)), /正则语法错误/); // [\1] 仅在非 u 模式可编译
  const unvalidated = compileRules([{ id: 902, kind: 'regex', name: '旧规则', pattern: codes(40, 40, 97, 43, 41, 41, 43, 36), ignore_case: 0, action: 'mask', replacement: '', enabled: 1 }]);
  assert.deepEqual(unvalidated, [], 'compileRules 也不编译含结构风险的数据库旧规则');
});

test('固定长度固定次数的存量规则升级后仍可编译并完成脱敏', () => {
  const pattern = '((\\d{4})-){3}\\d{4}';
  assert.equal(validatePattern('regex', pattern), null);
  const rules = compileRules([{ id: 903, kind: 'regex', name: '固定编号', pattern, ignore_case: 0, action: 'mask', replacement: '[已脱敏]', enabled: 1 }]);
  assert.equal(rules.length, 1);
  const text = '业务编号 1234-5678-9012-3456';
  const result = scan(text, rules);
  assert.equal(result.hits.length, 1);
  assert.equal(applyDecisions(text, result.hits, {}).content, '业务编号 [已脱敏]');
});

test('内联 data 图片载荷不参与扫描与替换，图片两侧命中保持正确行列', () => {
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const text = `电话 13812345678\n![图](${png})\n邮箱 zhangsan@corp.cn`;
  const r = scan(text, builtin);
  assert.deepEqual(r.hits.map((h) => h.text), ['13812345678', 'zhangsan@corp.cn']);
  assert.equal(r.hits[0].line, 1);
  assert.equal(r.hits[1].line, 3);
  const { content } = applyDecisions(text, r.hits);
  assert.ok(content.includes(png), '图片字节逐字节保持');
  assert.ok(content.includes('138****5678') && content.includes('z***@corp.cn'));
  // 若某条规则跨越载荷，替换不得与载荷相交
  const cross = text.indexOf(png);
  assert.equal(applyDecisions(text, [{ start: cross - 2, end: cross + 4, fp: 'x', replacement: 'X', action: 'mask' }], {}).content, text);
});
