// 部署与应用共用同一解析器；只输出规范化源地址，不回显可能包含凭据的输入。
import { trustedSiteOrigin } from '../src/lib/site-url.js';

const origin = trustedSiteOrigin(process.argv[2]);
if (!origin) {
  console.error('PUBLIC_URL 无效：须为 HTTP/HTTPS 源地址，不含路径、凭据、查询或片段；IP 字面量须合法，端口范围为 0–65535。');
  process.exit(1);
}
console.log(origin);
