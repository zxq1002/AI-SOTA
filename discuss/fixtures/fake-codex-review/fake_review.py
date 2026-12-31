"""终审入口替身：按调用约定解析参数，向标准输出写出 codex exec --json 形式的事件流。

FAKE_REVIEW_MODE：
  approve（默认）  完整读取各材料，表决 APPROVE
  revise / block   完整读取，表决 REVISE / BLOCK
  revise-once      第 1 次终审（材料目录序号为 1）表决 REVISE，之后 APPROVE
  reject-once      第 1 次逐项裁决为 REJECT，之后按申报类别接受
  council          完整读取材料，要求全员复审
  sandbox-fail     读取命令全部失败（bwrap 报错），回复仍写 APPROVE
  truncated        终稿只读了前半部分，回复写 APPROVE
  forged           不读任何文件，回复伪造引用并写 APPROVE
  malformed        完整读取，回复没有合法的表决行
  search-then-read 先检索无匹配（退出 1），再完整读取，表决 APPROVE
  omit-research   读取来源记录时遗漏执行器附入的首轮证据，回复仍写 APPROVE
  omit-editorial   读取审查要求时遗漏局部文审差异，回复仍写 APPROVE
  editorial-drift  终稿把待核效果改为已验证时要求恢复原意
  exit3            参数被拒绝，退出 3，不输出事件
  quota            Codex 额度耗尽：turn.failed，退出 6
  crash            Codex 异常退出（非额度原因），退出 6
"""
import json
import os
import sys
from pathlib import Path

REQUIRED = ("--workdir", "--final", "--diff", "--request")
OPTIONAL = ("--base", "--sources", "--original", "--council", "--objections", "--model", "--effort")


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")


def main(argv):
    mode = os.environ.get("FAKE_REVIEW_MODE", "approve")
    args, i = {}, 0
    while i < len(argv):
        a = argv[i]
        if a not in REQUIRED + OPTIONAL or a in args or i + 1 >= len(argv) or not argv[i + 1]:
            print(f"codex-review: 非法参数 {a}", file=sys.stderr)
            return 3
        args[a] = argv[i + 1]
        i += 2
    if mode == "exit3" or any(k not in args for k in REQUIRED):
        print("codex-review: 参数或材料错误", file=sys.stderr)
        return 3
    for k, v in args.items():
        if k not in ("--workdir", "--model", "--effort") and (not os.path.isabs(v) or not os.path.isfile(v) or os.path.islink(v)):
            print(f"codex-review: 材料不可用 {k}", file=sys.stderr)
            return 3
    print(f"codex-review: v1 model={args.get('--model', 'gpt-test')} effort={args.get('--effort', 'high')} sandbox=read-only", file=sys.stderr)
    emit({"type": "thread.started", "thread_id": "thread-test"})
    emit({"type": "turn.started"})
    if mode == "quota":
        emit({"type": "turn.failed", "error": {"message": "You've hit your usage limit. Try again later."}})
        print("codex exited with 1", file=sys.stderr)
        return 6
    if mode == "crash":
        emit({"type": "error", "message": "stream disconnected before completion"})
        print("codex exited with 2", file=sys.stderr)
        return 6
    seq = os.path.basename(os.path.dirname(args["--final"]))
    if mode == "revise-once":
        mode = "revise" if seq == "1" else "approve"
    n = 0
    def command(cmd, output, code):
        nonlocal n
        n += 1
        emit({"type": "item.completed", "item": {"id": f"item_{n}", "type": "command_execution", "command": cmd,
                                                 "aggregated_output": output, "exit_code": code, "status": "completed"}})
    if mode == "search-then-read":
        command(f"bash -lc \"rg -n 'NOT_PRESENT' {args['--final']}\"", "", 1)
    if mode != "forged":
        for k in ("--request", "--final", "--diff", "--sources", "--base", "--council", "--objections"):
            if k not in args:
                continue
            path = args[k]
            lines = open(path, encoding="utf-8").read().splitlines()
            if mode == "omit-research" and k == "--sources":
                lines = lines[:next(i for i, line in enumerate(lines) if line.startswith("# 首轮前一手资料核验记录"))]
            if mode == "omit-editorial" and k == "--request":
                lines = lines[:lines.index("## 定稿局部文审")]
            if mode == "truncated" and k == "--final":
                lines = lines[: max(1, len(lines) // 2)]
            if mode == "sandbox-fail":
                command(f"awk 'NR>=1 && NR<=100 {{printf \"%6d\\t%s\\n\", NR, $0}} NR>100 {{exit}}' {path}", "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n", 1)
            else:
                for start in range(0, max(len(lines), 1), 100):  # 按调用约定 v1.1 的 awk 命令分段读取
                    part, last = lines[start:start + 100], start + 100
                    command(f"awk 'NR>={start + 1} && NR<={last} {{printf \"%6d\\t%s\\n\", NR, $0}} NR>{last} {{exit}}' {path}",
                            "".join(f"{start + j + 1:6}\t{l}\n" for j, l in enumerate(part)), 0)
    verdict = {"revise": "REVISE", "block": "BLOCK", "council": "REVISE"}.get(mode, "APPROVE")
    body = "1. final.md:3 结论缺少来源（依据：sources.md 未列出），建议补充引用。\n\n" if verdict != "APPROVE" else "未发现阻塞问题。\n\n"
    if mode == "editorial-drift":
        request = open(args["--request"], encoding="utf-8").read()
        final = open(args["--final"], encoding="utf-8").read()
        if "-生产效果尚待验证。" not in request or "+生产效果已经验证。" not in request:
            verdict, body = "BLOCK", "缺少首次文审的语义差异。\n\n"
        elif "生产效果已经验证。" in final:
            verdict, body = "REVISE", "恢复生产效果尚待验证的原意。\n\n"
    if mode == "forged":
        body = "已逐行核对 final.md:1-200 与 diff.patch:1-80，未发现问题。\n\n"
    council = "true" if mode == "council" else "false"
    tail = f"REQUIRES_COUNCIL: {council}\nVERDICT: {verdict}" if mode != "malformed" else "结论：可以通过"
    if "--objections" in args:
        items = json.loads(Path(args["--objections"]).read_text())
        decisions = ["REJECT" if os.environ.get("FAKE_REVIEW_FORCE_REJECT") == "1"
                     or (mode == "reject-once" and seq == "1")
                     else "ACCEPT_" + item["proposedDisposition"]["action"]
                     for item in items]
        tail = "".join(f"OBJECTION_VERDICT: {item['id']} {decision}\n" for item, decision in zip(items, decisions)) + tail
    emit({"type": "item.completed", "item": {"id": f"item_{n + 1}", "type": "agent_message", "text": body + tail}})
    emit({"type": "turn.completed", "usage": {"input_tokens": 1200, "cached_input_tokens": 800, "output_tokens": 90, "reasoning_output_tokens": 10}})
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
