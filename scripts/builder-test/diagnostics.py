"""包装服务与 MCP 各自对外部诊断执行同一限长和脱敏规则。"""
import re

MAX_CAPTURED_OUTPUT_BYTES = 64 * 1024
MAX_SUMMARY_CHARS = 12 * 1024
MAX_CLEANUP_CHARS = 2048

ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
SECRET_PATTERNS = (
    (re.compile(r"(https?://)[^/\s@]+@", re.IGNORECASE), r"\1[已脱敏]@"),
    (re.compile(r"((?:_authToken|api[_-]?key|password|token)\s*[:=]\s*)[^\s,;]+", re.IGNORECASE), r"\1[已脱敏]"),
    (re.compile(r"(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,})"), "[已脱敏:GitHub令牌]"),
    (re.compile(r"\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,})\b"), "[已脱敏:API密钥]"),
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}", re.IGNORECASE), r"\1[已脱敏]"),
    (re.compile(r"-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----"), "[已脱敏:私钥]"),
)


def sanitize_test_output(raw_bytes: bytes, *, max_chars: int = MAX_SUMMARY_CHARS) -> tuple[str, bool]:
    """清洗测试容器输出：去 ANSI/控制符、中和 GitHub Actions 指令、遮罩疑似密钥与限长截断。"""
    truncated = len(raw_bytes) > MAX_CAPTURED_OUTPUT_BYTES
    text = raw_bytes[-MAX_CAPTURED_OUTPUT_BYTES:].decode("utf-8", errors="replace")
    text = ANSI_RE.sub("", text)
    text = "".join(ch for ch in text if ch in ("\n", "\t") or ch.isprintable())
    text = re.sub(r"\[/?EXTERNAL_TEST_OUTPUT", "(external data", text, flags=re.IGNORECASE)
    for pat, repl in SECRET_PATTERNS:
        text = pat.sub(repl, text)
    # 中和任何可能伪造 Actions workflow command 的行首/行内 ::token::
    text = re.sub(r"::(?=[a-zA-Z0-9_-]+)", "[:][: ]", text)
    if len(text) > max_chars:
        text = text[-max_chars:]
        truncated = True
    return text.strip(), truncated


def clean_text(value: str, limit: int = MAX_SUMMARY_CHARS) -> tuple[str, bool]:
    return sanitize_test_output(value.encode("utf-8", errors="replace"), max_chars=limit)
