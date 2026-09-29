// 行级差异：未改动的长段落折叠，只保留上下文
import { diffLines } from 'diff';

function splitLines(value) {
  const lines = value.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function lineDiff(a, b, ctx = 3) {
  const parts = diffLines(String(a || ''), String(b || ''));
  const rows = [];
  let la = 1;
  let lb = 1;
  let add = 0;
  let del = 0;
  parts.forEach((p, pi) => {
    const lines = splitLines(p.value);
    if (p.added) {
      for (const t of lines) rows.push({ type: 'add', a: null, b: lb++, text: t });
      add += lines.length;
    } else if (p.removed) {
      for (const t of lines) rows.push({ type: 'del', a: la++, b: null, text: t });
      del += lines.length;
    } else {
      const isFirst = pi === 0;
      const isLast = pi === parts.length - 1;
      const head = isFirst ? 0 : ctx;
      const tail = isLast ? 0 : ctx;
      if (lines.length > head + tail + 1) {
        for (let i = 0; i < head; i++) rows.push({ type: 'eq', a: la + i, b: lb + i, text: lines[i] });
        const skipped = lines.length - head - tail;
        rows.push({ type: 'gap', count: skipped });
        for (let i = lines.length - tail; i < lines.length; i++) rows.push({ type: 'eq', a: la + i, b: lb + i, text: lines[i] });
      } else {
        lines.forEach((t, i) => rows.push({ type: 'eq', a: la + i, b: lb + i, text: t }));
      }
      la += lines.length;
      lb += lines.length;
    }
  });
  const changed = add + del > 0;
  return { rows: changed ? rows : [], stat: { add, del } };
}
