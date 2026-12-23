import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_IMAGE_MIMES, INLINE_IMAGE_DEFAULTS, parseDataImageUri,
  inspectMarkdownInlineImages, validateInlineImagePolicy, stripInlineImages, inlineImageProtectedRanges,
  inlineImageDataUriRanges, resetInlineImageScanStats, getInlineImageScanStats,
  replaceInlineImagesWithPlaceholder,
} from '../src/lib/inline-images.js';

const PREFIX = {
  'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  'image/gif': Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'latin1'),
  'image/webp': Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x1a, 0x00, 0x00, 0x00]), Buffer.from('WEBPVP8 ', 'latin1')]),
};

function dataUri(mime, bytes = PREFIX[mime]) {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

function pngOfSize(extra) {
  return dataUri('image/png', Buffer.concat([PREFIX['image/png'], Buffer.alloc(extra, 0x41)]));
}

test('parseDataImageUri：4 种白名单 MIME、大小写与魔数', () => {
  for (const mime of ALLOWED_IMAGE_MIMES) {
    const parsed = parseDataImageUri(dataUri(mime));
    assert.equal(parsed.ok, true, mime);
    assert.equal(parsed.mime, mime);
    assert.equal(parsed.bytes, PREFIX[mime].length);
  }
  const upper = parseDataImageUri(dataUri('image/png').replace('data:', 'DATA:').replace('image/png', 'IMAGE/PNG'));
  assert.equal(upper.ok, true, '协议与 MIME 大小写不敏感');
});

test('parseDataImageUri：拒绝 SVG、非 base64、非法字符、空载荷与伪造魔数', () => {
  assert.equal(parseDataImageUri('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=').code, 'unsupported_mime');
  assert.equal(parseDataImageUri('data:image/png;charset=utf-8;base64,' + Buffer.from(PREFIX['image/png']).toString('base64')).ok, false);
  assert.equal(parseDataImageUri('data:image/png,' + encodeURIComponent('<svg/>')).code, 'invalid_data_uri');
  assert.equal(parseDataImageUri('data:image/png;base64,').code, 'invalid_data_uri');
  assert.equal(parseDataImageUri('data:image/png;base64,@@@@').code, 'invalid_data_uri');
  const fake = parseDataImageUri('data:image/png;base64,' + Buffer.from('<svg/>').toString('base64'));
  assert.equal(fake.code, 'invalid_magic');
  assert.equal(parseDataImageUri('data:image/bmp;base64,' + Buffer.from(PREFIX['image/png']).toString('base64')).code, 'unsupported_mime');
  assert.equal(parseDataImageUri('https://example.com/a.png').code, 'not_data_uri');
});

test('inspectMarkdownInlineImages：Markdown、引用式、原始 HTML、实体混淆与 en/zh 围栏', () => {
  const png = dataUri('image/png');
  const doc = [
    `普通图片 ![a](${png})`,
    '',
    `引用式 ![b][ref] ![c][ref]`,
    '',
    `<img src="${png}" alt="html">`,
    '<img src="&#100;ata:image/png;base64,' + Buffer.from(PREFIX['image/png']).toString('base64') + '">',
    '',
    '```en',
    `![en](${png})`,
    '```',
    '',
    '```zh',
    `![zh](${png})`,
    '```',
    '',
    '[ref]: ' + png,
    '',
    '```js',
    'const sample = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";',
    '```',
    '',
    '行内 `data:image/png;base64,AAAA` 示例不算图片。',
  ].join('\n');
  const info = inspectMarkdownInlineImages(doc);
  assert.equal(info.hasImages, true);
  // 1 普通 + 2 引用 + 2 HTML + 2 双语围栏 = 7 次出现；引用定义不重复计费
  assert.equal(info.images.length, 7);
  assert.ok(info.expandedImageBytes > 0);
  assert.ok(info.docBytes > 0);
});

test('inspectMarkdownInlineImages：代码块与行内代码中的 data 示例不误报', () => {
  const png = dataUri('image/png');
  const doc = `\`\`\`\n![x](${png})\n\`\`\`\n\n行内 \`<img src="${png}">\` 只是示例。\n`;
  assert.equal(inspectMarkdownInlineImages(doc).hasImages, false);
});

test('validateInlineImagePolicy：单张、原文与引用展开三重上限', () => {
  const png = dataUri('image/png');
  const one = `# T\n\n![a](${png})\n`;
  const info = inspectMarkdownInlineImages(one);
  // 单张上限恰好等于解码字节数时通过
  assert.equal(validateInlineImagePolicy(one, { maxImageBytes: info.images[0].parsed.bytes, maxDocBytes: 1024 * 1024 }).ok, true);
  assert.equal(validateInlineImagePolicy(one, { maxImageBytes: info.images[0].parsed.bytes - 1, maxDocBytes: 1024 * 1024 }).code, 'inline_image_too_large');
  // 原文总上限只约束含图文档
  assert.equal(validateInlineImagePolicy(one, { maxImageBytes: 1024, maxDocBytes: 10 }).code, 'document_too_large');
  const plain = '# T\n\n无图正文可以很长。'.repeat(20);
  assert.equal(validateInlineImagePolicy(plain, { maxImageBytes: 1024, maxDocBytes: 10 }).ok, true);
  // 引用式重复引用：原文合规，但展开体积超限
  const repeated = `# T\n\n![a][r] ![b][r] ![c][r]\n\n[r]: ${png}\n`;
  const expanded = inspectMarkdownInlineImages(repeated);
  assert.ok(expanded.expandedImageBytes > expanded.docBytes, '展开体积大于原文');
  assert.equal(validateInlineImagePolicy(repeated, {
    maxImageBytes: 1024, maxDocBytes: expanded.docBytes + 1,
  }).code, 'expanded_images_too_large');
});

test('stripInlineImages：保留替代文字、普通链接与代码，移除图片与 data 引用定义', () => {
  const png = dataUri('image/png');
  const doc = [
    '# T',
    '',
    `前 ![图一](${png}) 后`,
    '',
    '<img src="' + png + '" alt="html">',
    '',
    `![图二][r] [普通链接][link]`,
    '',
    '[r]: ' + png,
    '[link]: https://example.com',
    '',
    '```md',
    `![code](${png})`,
    '```',
    '',
    `行内 \`<img src="${png}">\` 示例保留。`,
  ].join('\n');
  const { content, stripped } = stripInlineImages(doc);
  assert.ok(stripped >= 3);
  assert.ok(content.includes('图一') && content.includes('图二'));
  // 代码块与行内代码里的示例保留原样，因此只核对代码之外的正文不再含图片载荷。
  const outsideCode = content.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  assert.ok(!outsideCode.includes(';base64,'));
  assert.ok(content.includes('[link]: https://example.com'));
  assert.ok(content.includes(`![code](${png})`), '无法可靠识别为真实图片的代码示例保留');
  assert.ok(content.includes(`\`<img src="${png}">\``), '行内代码示例保留');
});

test('inspect：原始 HTML 引号内 >、data-src 与解析器实际产出的多行标签不能绕过', () => {
  const svg = 'data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64');
  const docs = [
    `<img data-src="https://example.com/a.png" src="${svg}">`,
    `<img alt="a>b" src="${svg}">`,
    // 解析器把整个 div 作为 html_block，内部跨行 img 是真实 HTML。
    `<div>\n<img\n alt="multi"\n src="${svg}"\n>\n</div>`,
  ];
  for (const doc of docs) {
    const info = inspectMarkdownInlineImages(doc);
    assert.equal(info.hasImages, true, doc);
    assert.equal(info.images[0].parsed.ok, false);
    assert.equal(info.images[0].parsed.code, 'unsupported_mime');
  }
  // 解析器不产出 HTML token 的跨行写法只是正文文本，渲染器不会生成 <img>，不得误报。
  const png = dataUri('image/png');
  assert.equal(inspectMarkdownInlineImages(`<img\n alt="multi"\n src="${png}"\n>`).hasImages, false);
  assert.equal(inspectMarkdownInlineImages(`正文 <img alt="示例\n> 引用\n" src="${png}">`).hasImages, false);
});

test('inspect：front matter 不参与图片识别，docBytes 按完整原文计算', () => {
  const png = dataUri('image/png');
  const svg = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
  const hidden = `---\ntitle: t\nnote: |\n  ![x](${svg})\n---\n\n正文\n`;
  assert.equal(inspectMarkdownInlineImages(hidden).hasImages, false, 'front matter 里的图片示例不算正文图片');
  const doc = `---\ntitle: t\n---\n\n![a](${png})\n`;
  assert.equal(inspectMarkdownInlineImages(doc).docBytes, Buffer.byteLength(doc), 'docBytes 含 front matter');
  // 单独 CR 的文首区块不是 front matter，区块内的内联图仍须被识别并受紧急禁图保护
  const loneCr = `---\r![x](${png})\r---\r\n# 标题\n\n正文`;
  assert.equal(inspectMarkdownInlineImages(loneCr, { firstOnly: true }).hasImages, true);
});

test('stripInlineImages：多行 HTML、尖括号目标、非 image data 与缩进代码', () => {
  const png = dataUri('image/png');
  const doc = [
    '# T',
    '',
    `![a](<${png}>)`,
    '',
    '![b](data:text/html;base64,PGI+)',
    '',
    '<div>',
    '<img',
    ' alt="multi"',
    ` src="${png}"`,
    '>',
    '</div>',
    '',
    `    ![code](${png})`,
  ].join('\n');
  const { content, stripped } = stripInlineImages(doc);
  assert.ok(stripped >= 3);
  // 缩进代码块本身保留，因此只核对代码之外的正文不再含图片载荷。
  const withoutIndentedCode = content.split('\n').filter((line) => !line.startsWith('    ')).join('\n');
  assert.ok(!withoutIndentedCode.includes(png));
  assert.ok(content.includes('multi'), 'HTML 图片替代文字保留');
  assert.ok(content.includes(`    ![code](${png})`), '缩进代码示例保留');
});

test('stripInlineImages：引用式图片保留替代文字，普通链接与代码不受影响', () => {
  const png = dataUri('image/png');
  const doc = [
    `![图][r] [同引用][r] [普通链接][link]`,
    '',
    `[r]: ${png}`,
    '[link]: https://example.com',
    '',
    '```md',
    `![code][r]`,
    '```',
  ].join('\n');
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 2, '引用定义与图片用法各计一次，普通链接只改写文字');
  assert.ok(content.includes('图') && content.includes('同引用'));
  assert.ok(!content.split('```')[0].includes('][r]'), 'data 引用用法已移除');
  assert.ok(content.includes('[普通链接][link]'));
  assert.ok(content.includes('[link]: https://example.com'));
  assert.ok(!content.split('```')[0].includes(';base64,'));
  assert.ok(content.includes(`![code][r]`), '代码块中的用法保留');
});

test('inspect：HTML 注释、无引号属性中的引号、反引号与反斜杠不能造成漏检或误检', () => {
  const png = dataUri('image/png');
  // 注释中的图片示例不是真实图片，不能误拒 CLI/MCP/Worker。
  assert.equal(inspectMarkdownInlineImages(`<!-- <img src="${png}"> -->`).hasImages, false);
  // HTML 解析器会忽略无分号数字字符引用后的分隔，但会解码 &#100 为 d。
  const entityNoSemicolon = `<img src="&#100ata:image/png;base64,${Buffer.from(PREFIX['image/png']).toString('base64')}">`;
  assert.equal(inspectMarkdownInlineImages(entityNoSemicolon).hasImages, true);
  // 含单引号的合法引号属性仍能被识别；Markdown 解析器不会把无引号属性中的单引号
  // 当成引号起点，因此该写法与渲染层一致地按普通文本处理。
  assert.equal(inspectMarkdownInlineImages(`<img alt="a'b" src="${png}">`).hasImages, true);
  assert.equal(inspectMarkdownInlineImages(`<img alt=a'b src="${png}">`).hasImages, false);
  // HTML 块中的反引号不影响真实标签识别。
  const backtick = `<div>\`<img src="${png}">\`</div>`;
  assert.equal(inspectMarkdownInlineImages(backtick).hasImages, true);
  // CommonMark 在 HTML 块内不处理反斜杠转义。
  const backslash = `<div>\n\\<img src="${png}">\n</div>`;
  assert.equal(inspectMarkdownInlineImages(backslash).hasImages, true);
});

test('stripInlineImages：引用块内的引用定义与引用式图片可被完整剥离', () => {
  const png = dataUri('image/png');
  const doc = [
    '> 引用块正文',
    '>',
    `> ![图][r] 与 [普通链接][link]`,
    '>',
    `> [r]: ${png}`,
    '> [link]: https://example.com',
  ].join('\n');
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 2, '引用定义与图片用法各计一次');
  assert.ok(content.includes('图'));
  assert.ok(!content.includes(';base64,'));
  assert.ok(content.includes('[普通链接][link]'));
});

test('inlineImageProtectedRanges：只保护共享语法识别出的真实图片载荷', () => {
  const png = dataUri('image/png');
  const awsKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
  // 普通正文/代码示例中的 data URI 不是真实图片，敏感信息必须照常扫描。
  const code = '```\nconst x = "' + png + '";\n' + awsKey + '\n```';
  assert.deepEqual(inlineImageProtectedRanges(code), []);
  // 真实图片后的下一行敏感文本不能被吞进保护区。
  const doc = `![图](${png})\n${awsKey}`;
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
  assert.ok(!doc.slice(ranges[0][0], ranges[0][1]).includes('AKIA'));
  // 合法折行 HTML 图片完整保护。
  const wrapped = png.replace(',', ',\n');
  const html = `<img src="${wrapped}">`;
  const htmlRanges = inlineImageProtectedRanges(html);
  assert.equal(htmlRanges.length, 1);
  assert.equal(html.slice(htmlRanges[0][0], htmlRanges[0][1]).replace(/\s+/g, ''), png.split(',')[1]);
});

test('inspect：跨块、引用块、列表、分隔线与代码围栏中的伪多行标签不误报', () => {
  const png = dataUri('image/png');
  const docs = [
    `正文 <img alt="示例\n> 引用\n" src="${png}">`,
    `正文 <img alt="示例\n- 列表\n" src="${png}">`,
    `正文 <img alt="示例\n---\n" src="${png}">`,
    `正文 <img alt="示例\r\n\r\n" src="${png}">`,
    `正文 <img alt="示例\n\`\`\`\n" src="${png}">\n\`\`\``,
    `正文 \\<img src="${png}">`,
    `<img\n alt="multi"\n src="${png}"\n>`,
  ];
  for (const doc of docs) {
    assert.equal(inspectMarkdownInlineImages(doc).hasImages, false, doc);
  }
  // 解析器实际产出 html_block 的跨行标签仍是真实图片。
  assert.equal(inspectMarkdownInlineImages(`<div>\n<img\n alt="x"\n src="${png}"\n>\n</div>`).hasImages, true);
});

test('inspect：原始 HTML 图片属性协议名内的控制字符仍按 data 图片识别', () => {
  const png = dataUri('image/png');
  const doc = `<img src="d\u0001ata:image/png;base64,${png.split(',')[1]}">`;
  const info = inspectMarkdownInlineImages(doc);
  assert.equal(info.hasImages, true);
  assert.equal(info.images[0].parsed.ok, true);
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
});

test('inspect：紧贴段落的伪引用定义不被当作真实定义', () => {
  const png = dataUri('image/png');
  assert.equal(inspectMarkdownInlineImages(`正文\n[r]: ${png}\n`).hasImages, false);
  assert.equal(stripInlineImages(`正文\n[r]: ${png}\n`).stripped, 0);
});

test('inspect：脚注续段、缩进代码与分隔线打断段落时不误报', () => {
  const png = dataUri('image/png');
  const docs = [
    `正文 <img alt="x\n\n[^1]: 脚注\n" src="${png}">`,
    `    <img alt="x\n    src="${png}">`,
    `正文 <img alt="x\n\n---\n" src="${png}">`,
    `正文 \\<img alt="x\n\n> 引用\n" src="${png}">`,
  ];
  for (const doc of docs) assert.equal(inspectMarkdownInlineImages(doc).hasImages, false, doc);
});

test('inlineImageProtectedRanges / strip：同段行内代码示例不覆盖真实图片', () => {
  const png = dataUri('image/png');
  const doc = `\`<img src="${png}">\` <img src="${png}">`;
  const codeEnd = doc.indexOf('`', 1) + 1;
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
  assert.ok(ranges[0][0] >= codeEnd, '保护区间必须落在真实图片上');
  assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1]);
  const stripped = stripInlineImages(doc);
  assert.ok(stripped.content.includes(`\`<img src="${png}">\``), '行内代码示例逐字节保留');
  assert.ok(!stripped.content.split('`')[2].includes(';base64,'), '真实图片已剥离');
  assert.equal(stripped.stripped, 1);
});

test('strip / protect：双语围栏局部引用不污染正文外部链接，同名引用互不覆盖', () => {
  const pngA = pngOfSize(5);
  const pngB = pngOfSize(9);
  const doc = [
    '[外链][r] 与 [普通外链][link]',
    '',
    '```en',
    `![en][r]`,
    '',
    `[r]: ${pngA}`,
    '```',
    '',
    '```zh',
    `![zh][r]`,
    '',
    `[r]: ${pngB}`,
    '```',
    '',
    '[r]: https://example.com',
    '[link]: https://example.org',
  ].join('\n');
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 2, '两侧同名 data 引用各自保护自己的载荷');
  assert.ok(doc.slice(...ranges[0]).startsWith('iVBOR'));
  assert.ok(doc.slice(...ranges[1]).startsWith('iVBOR'));
  assert.notEqual(doc.slice(...ranges[0]), doc.slice(...ranges[1]));
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 4, '两侧各一张图片 + 各一条引用定义');
  assert.ok(content.includes('[外链][r]'), '正文外部链接不得被围栏局部 data 引用降级');
  assert.ok(content.includes('[r]: https://example.com'));
  assert.ok(content.includes('[普通外链][link]'));
});

test('inspect / strip / protect：未被引用的实体编码 data 引用定义也被检出和清理', () => {
  const png = dataUri('image/png');
  const doc = `正文\n\n[r]: &#100;ata:image/png;base64,${png.split(',')[1]}\n`;
  assert.equal(inspectMarkdownInlineImages(doc).hasImages, true);
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 1);
  assert.ok(!content.includes(';base64,'));
});

test('inspect / strip / protect：同段前置字面 ![ 与链接标题不抢占真实图片', () => {
  const png = dataUri('image/png');
  const docs = [
    `示例 ![ ![图](${png})`,
    `![未定义] ![图](${png})`,
    `[参考](https://example.com '<img src="${png}">') <img src="${png}">`,
  ];
  for (const [index, doc] of docs.entries()) {
    const info = inspectMarkdownInlineImages(doc);
    assert.equal(info.hasImages, true, doc);
    const ranges = inlineImageProtectedRanges(doc);
    assert.equal(ranges.length, 1, doc);
    assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1], doc);
    const { content, stripped } = stripInlineImages(doc);
    assert.equal(stripped, 1, doc);
    if (index !== 2) assert.ok(!content.includes(';base64,'), doc);
  }
  // 链接标题里的形似标签必须原样保留，只剥离其后的真实图片。
  const titleDoc = docs[2];
  const kept = stripInlineImages(titleDoc).content;
  assert.ok(kept.includes(`'<img src="${png}">'`), '链接标题逐字节保留');
});

test('inspect / strip / protect：自动链接、快捷链接、嵌套图片链接与前置转义不抢占图片', () => {
  const png = dataUri('image/png');
  const docs = [
    `[参考] ![图](${png})\n\n[参考]: https://example.com`,
    `[参考](见 ![图](${png}))\n\n[参考]: https://example.com`,
    `[参考] (见 ![图](${png}))\n\n[参考]: https://example.com`,
    `[参考][未闭合 ![图](${png})\n\n[参考]: https://example.com`,
    `参考 <https://example.com> 与 ![图](${png})`,
    `[![内图](https://a.com/x.png)](https://example.com '<img src="${png}">') <img src="${png}">`,
    `\\! ![图](${png}) ! 后续`,
    `&amp; ![图](${png}) & 后续`,
  ];
  for (const doc of docs) {
    assert.equal(inspectMarkdownInlineImages(doc).hasImages, true, doc);
    const ranges = inlineImageProtectedRanges(doc);
    assert.equal(ranges.length, 1, doc);
    assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1], doc);
    const { content, stripped } = stripInlineImages(doc);
    assert.equal(stripped, 1, doc);
    if (!doc.includes("'<img")) assert.ok(!content.includes(';base64,'), doc);
  }
  const kept = stripInlineImages(docs.find((doc) => doc.includes('[![内图]'))).content;
  assert.ok(kept.includes("'<img src=\"" + png + "\">'"), '外层链接标题逐字节保留');
  assert.ok(kept.includes('[![内图](https://a.com/x.png)](https://example.com'), '外层链接与内层图片保留');
});

test('inspect / strip：图片替代文字中的行内代码 ] 不被当作标签结束', () => {
  const png = dataUri('image/png');
  const doc = `![替代 \`]\` 文本](${png})`;
  assert.equal(inspectMarkdownInlineImages(doc).hasImages, true);
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
  assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1]);
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 1);
  assert.equal(content, '替代 `]` 文本');
});

test('strip：大量转义方括号且无 data 引用时不触发二次方扫描', { timeout: 15000 }, () => {
  const doc = Array.from({ length: 4000 }, () => '\\]'.repeat(80)).join('\n\n');
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 0);
  assert.equal(content, doc);
});

test('strip：图片替代文字中大量短代码段不重复扫描长正文', { timeout: 15000 }, () => {
  const png = dataUri('image/png');
  // 用空格隔开，避免相邻反引号拼成双反引号而只形成一个代码段。
  const codeSpans = '`x` '.repeat(3000);
  const body = 'y'.repeat(500_000);
  const doc = `![${codeSpans}${body}](${png})`;
  resetInlineImageScanStats();
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 1);
  assert.equal(content, `${codeSpans}${body}`);
  // 旧实现会为每个代码段搜索一次空行；当前路径必须一次都不搜索长后缀。
  assert.equal(getInlineImageScanStats().blankLineSearches, 0);
});

test('inspect / strip：未配对的反引号段不吞掉图片标签与后续代码', () => {
  const png = dataUri('image/png');
  for (const doc of [
    `![a \`\` b](${png})`,
    `![a \`\` b](${png}) \`code\``,
    `![a ${'`'.repeat(3000)}](${png})`,
  ]) {
    assert.equal(inspectMarkdownInlineImages(doc).hasImages, true, doc.slice(0, 20));
    const ranges = inlineImageProtectedRanges(doc);
    assert.equal(ranges.length, 1, doc.slice(0, 20));
    assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1]);
    const { content, stripped } = stripInlineImages(doc);
    assert.equal(stripped, 1, doc.slice(0, 20));
    assert.ok(content.includes('a'), '替代文字保留');
  }
  const kept = stripInlineImages(`![a \`\` b](${png}) \`code\``).content;
  assert.ok(kept.includes('`code`'), '图片后的行内代码保留');

  const longCode = `${'x'.repeat(2100)}]${'y'.repeat(10)}`;
  const longDoc = `![前 \`${longCode}\` 后](${png})`;
  assert.equal(inspectMarkdownInlineImages(longDoc).hasImages, true);
  const longRanges = inlineImageProtectedRanges(longDoc);
  assert.equal(longRanges.length, 1);
  assert.equal(longDoc.slice(...longRanges[0]).replace(/\s+/g, ''), png.split(',')[1]);
  const longStripped = stripInlineImages(longDoc);
  assert.equal(longStripped.stripped, 1);
  assert.equal(longStripped.content, `前 \`${longCode}\` 后`);
});

test('strip：同段大量打开方括号与反引号不扫描后续大正文', { timeout: 15000 }, () => {
  const png = dataUri('image/png');
  const candidates = '[`a'.repeat(2000);
  const doc = `${candidates}${'x'.repeat(1_000_000)}\n\n[r]: ${png}\n`;
  const { content } = stripInlineImages(doc);
  assert.ok(content.includes(candidates));
  assert.ok(!content.includes(';base64,'), '孤立 data 定义仍被清理');
});

test('strip：有 data 引用时大量打开方括号仍按有界窗口扫描', { timeout: 15000 }, () => {
  const png = dataUri('image/png');
  const doc = `${Array.from({ length: 1000 }, () => '[' + '`'.repeat(300) + '\\]'.repeat(80)).join('\n\n')}\n\n[r]: ${png}\n`;
  const { content } = stripInlineImages(doc);
  assert.ok(content.includes(doc.split('\n\n')[0]));
  assert.ok(!content.includes(';base64,'), '孤立 data 定义仍被清理');
});

test('strip / protect：引用标签内转义 ] 的跨行定义仍被正确定位', () => {
  const png = dataUri('image/png');
  const doc = `![图][r\\]:附图]\n\n> [r\\]:附图]:\n>   ${png}\n`;
  assert.equal(inspectMarkdownInlineImages(doc).hasImages, true);
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
  assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1]);
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 2);
  assert.ok(!content.includes(';base64,'));
  assert.ok(!content.includes('![图]'), '图片用法完整剥离');
  assert.ok(content.includes('图'), '保留替代文字');
});

test('strip / protect：引用块跨行引用定义的目标仍被保护与剥离', () => {
  const png = dataUri('image/png');
  const doc = `![图][r]\n\n> [r]:\n>   ${png}\n`;
  assert.equal(inspectMarkdownInlineImages(doc).hasImages, true);
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
  assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1]);
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 2);
  assert.ok(!content.includes(';base64,'));
});

test('strip / protect：列表项与实体编码的引用定义仍被识别和剥离', () => {
  const png = dataUri('image/png');
  for (const prefix of ['- ', '1. ', '> ']) {
    const doc = `![图][r]\n\n${prefix}[r]: ${png}\n`;
    const info = inspectMarkdownInlineImages(doc);
    assert.equal(info.hasImages, true, prefix);
    const ranges = inlineImageProtectedRanges(doc);
    assert.equal(ranges.length, 1, prefix);
    const { content, stripped } = stripInlineImages(doc);
    assert.equal(stripped, 2, prefix);
    assert.ok(!content.includes(';base64,'), prefix);
  }
  const entity = `![图][r]\n\n[r]: &#100;ata:image/png;base64,${png.split(',')[1]}\n`;
  assert.equal(inspectMarkdownInlineImages(entity).hasImages, true);
  assert.equal(inlineImageProtectedRanges(entity).length, 1);
  assert.ok(!stripInlineImages(entity).content.includes(';base64,'));
});

test('inspect / strip：引用定义夹在 en/zh 围栏之间不破坏配对', () => {
  const png = dataUri('image/png');
  const doc = [
    '```en',
    `![x](${png})`,
    '```',
    '',
    '[r]: https://example.com',
    '',
    '```zh',
    '中文',
    '```',
  ].join('\n');
  assert.equal(inspectMarkdownInlineImages(doc).hasImages, true);
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 1);
  assert.ok(!content.includes(';base64,'));
  assert.ok(content.includes('[r]: https://example.com'), '普通外部引用定义保留');
});

test('strip / protect：引用块内的双语围栏按行映射定位', () => {
  const png = dataUri('image/png');
  const doc = [
    '> ```en',
    '> ![x][r]',
    '>',
    `> [r]: ${png}`,
    '> ```',
    '> ```zh',
    '> ![y][r]',
    '>',
    `> [r]: ${png}`,
    '> ```',
  ].join('\n');
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 2);
  for (const range of ranges) assert.equal(doc.slice(...range).replace(/\s+/g, ''), png.split(',')[1]);
  const { content, stripped } = stripInlineImages(doc);
  assert.equal(stripped, 4);
  assert.ok(!content.includes(';base64,'));
  assert.ok(content.includes('> x') && content.includes('> y'));
});

test('inlineImageDataUriRanges：完整 URI 覆盖协议前缀空格与实体分隔符', () => {
  const png = dataUri('image/png');
  const spaced = png.replace('data:', 'data: ');
  const spacedDoc = `<img src="${spaced}"> 邻接敏感词`;
  const spacedRanges = inlineImageDataUriRanges(spacedDoc);
  assert.equal(spacedRanges.length, 1);
  assert.equal(spacedDoc.slice(...spacedRanges[0]), spaced);
  for (const comma of ['&#44;', '&#000044;', '&#x2c;', '&comma;']) {
    const entity = png.replace(',', comma);
    const entityDoc = `<img src="${entity}">`;
    const ranges = inlineImageDataUriRanges(entityDoc);
    assert.equal(ranges.length, 1, comma);
    assert.equal(entityDoc.slice(...ranges[0]), entity, comma);
    const payload = inlineImageProtectedRanges(entityDoc);
    assert.equal(payload.length, 1, comma);
    assert.equal(entityDoc.slice(...payload[0]).replace(/&#?[a-z0-9]+;?/gi, (m) => (m === comma ? ',' : m)).includes('iVBOR'), true);
  }
});

test('保护区间：混合行内代码与链接不因链接定位退化为平方开销', { timeout: 15000 }, () => {
  const png = dataUri('image/png');
  const lines = Array.from({ length: 3000 }, () => '`x` [参考](https://example.com)');
  lines.push(`![图](${png})`);
  const doc = lines.join('\n');
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
  assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1]);
});

test('保护区间：多行重复引用不因行表全量扫描退化为平方开销', { timeout: 15000 }, () => {
  const png = dataUri('image/png');
  const doc = `${Array.from({ length: 5000 }, () => '![a][r]').join('\n')}\n\n[r]: ${png}\n`;
  const ranges = inlineImageProtectedRanges(doc);
  assert.equal(ranges.length, 1);
  assert.equal(doc.slice(...ranges[0]).replace(/\s+/g, ''), png.split(',')[1]);
});

test('inspect：重复引用超限时在首个超限 token 后停止访问', () => {
  const png = pngOfSize(40);
  const doc = `![a][r] ![b][r] ![c][r]\n\n[r]: ${png}\n`;
  const visitLog = [];
  const info = inspectMarkdownInlineImages(doc, {
    maxExpandedBytes: Buffer.byteLength(png, 'utf8') + 10,
    visitLog,
  });
  assert.equal(info.overflow, true);
  assert.equal(visitLog.length, 2, '第一个在预算内、第二个超限后不再访问第三个');
  assert.deepEqual(visitLog, [png, png]);
});

test('默认设置常量与单张/总上限默认值', () => {
  assert.deepEqual(ALLOWED_IMAGE_MIMES, ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  assert.equal(INLINE_IMAGE_DEFAULTS.maxImageKB, 1024);
  assert.equal(INLINE_IMAGE_DEFAULTS.maxDocKB, 5120);
  assert.equal(INLINE_IMAGE_DEFAULTS.enabled, true);
});

test('replaceInlineImagesWithPlaceholder：Markdown/HTML/引用图替换为占位符、去除 data 定义并保留代码示例', () => {
  const png = dataUri('image/png');
  const doc = [
    '# T',
    '',
    `前 ![图一](${png}) 后`,
    '',
    `<img src="${png}" alt="网页图&#10;换行">`,
    '',
    '<img src="' + png + '">',
    '',
    '![图二][r] [普通链接][link]',
    '',
    '[r]: ' + png,
    '[link]: https://example.com',
    '',
    '```md',
    `![code](${png})`,
    '```',
    '',
    `行内 \`<img src="${png}">\` 示例。`,
  ].join('\n');
  const out = replaceInlineImagesWithPlaceholder(doc);
  assert.ok(out.includes('[内联图片: 图一]'));
  assert.ok(out.includes('[内联图片: 网页图 换行]'));
  assert.ok(out.includes('[内联图片: 图二]'));
  assert.ok(out.includes('[内联图片]'));
  assert.ok(out.includes('[普通链接][link]'));
  assert.ok(out.includes('[link]: https://example.com'));
  const outside = out.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  assert.ok(!outside.includes(';base64,'), '代码围栏与行内代码之外不保留载荷');
  assert.ok(out.includes(`![code](${png})`), '代码围栏内示例保留');
  assert.ok(out.includes(`\`<img src="${png}">\``), '行内代码示例保留');
  // 章节切片后引用定义不在片段内，通过 extraDataRefs 仍可替换
  const sliced = `## 图片节\n\n![跨节引用][r]\n`;
  const refs = new Map([['r', png]]);
  const replaced = replaceInlineImagesWithPlaceholder(sliced, { extraDataRefs: refs });
  assert.ok(replaced.includes('[内联图片: 跨节引用]'));
  assert.ok(!replaced.includes(';base64,'));
  // 对象形式同样支持
  assert.ok(replaceInlineImagesWithPlaceholder(sliced, { extraDataRefs: { r: png } }).includes('[内联图片: 跨节引用]'));
});
