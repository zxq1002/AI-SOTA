// 将前端第三方库从 node_modules 拷贝到 public/vendor，避免运行时依赖外部 CDN
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public', 'vendor');
mkdirSync(out, { recursive: true });

const src = join(root, 'node_modules', 'mermaid', 'dist', 'mermaid.min.js');
if (existsSync(src)) {
  copyFileSync(src, join(out, 'mermaid.min.js'));
  console.log('vendor: mermaid.min.js copied');
} else if (!existsSync(join(out, 'mermaid.min.js'))) {
  console.warn('vendor: mermaid 未安装，报告中的图表将以源码形式显示');
}
