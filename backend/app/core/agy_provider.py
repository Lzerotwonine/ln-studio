"""Antigravity CLI (agy) AI Provider for headless text generation and model discovery."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Callable

from app.core.gemini_pool import GeminiPoolError, PoolResponse

logger = logging.getLogger(__name__)

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
_MODEL_ID_RE = re.compile(r"\b([a-z0-9][a-z0-9._-]{2,64})\b", re.IGNORECASE)

VALID_AGY_REASONING = ("auto", "low", "medium", "high")


class AgyProviderError(GeminiPoolError):
    """Raised when Antigravity CLI (agy) is unavailable or fails after retries."""


def _strip_ansi(text: str) -> str:
    return _ANSI_RE.sub("", text or "")


def resolve_agy_binary(custom_path: str | None = None) -> str | None:
    """Locate the `agy` executable via custom path, PATH, or standard ~/.gemini/bin locations."""
    candidates: list[str] = []
    if custom_path and custom_path.strip():
        p = Path(custom_path.strip()).expanduser()
        if p.is_file():
            return str(p)
        # Allow passing a directory containing agy / agy.exe
        if p.is_dir():
            for name in ("agy.exe", "agy.cmd", "agy"):
                sub = p / name
                if sub.is_file():
                    return str(sub)
        candidates.append(custom_path.strip())

    which_hit = shutil.which("agy")
    if which_hit:
        return which_hit

    home = Path.home()
    for rel in (
        home / ".gemini" / "bin" / "agy.exe",
        home / ".gemini" / "bin" / "agy",
        home / ".antigravity" / "bin" / "agy.exe",
        home / ".antigravity" / "bin" / "agy",
    ):
        if rel.is_file():
            return str(rel)

    for cand in candidates:
        hit = shutil.which(cand)
        if hit:
            return hit

    return None


def _check_agy_auth_file() -> bool:
    """Heuristic check whether ~/.gemini/antigravity-cli has saved settings/credentials."""
    home = Path.home()
    for p in (
        home / ".gemini" / "antigravity-cli" / "settings.json",
        home / ".gemini" / "antigravity-cli" / "credentials.json",
        home / ".gemini" / "oauth_creds.json",
    ):
        if p.is_file() and p.stat().st_size > 2:
            return True
    return False


def _parse_models_output(raw: str) -> list[str]:
    """Extract model IDs from `agy models` text or JSON output."""
    cleaned = _strip_ansi(raw).strip()
    if not cleaned:
        return []
    # Try JSON first
    try:
        parsed = json.loads(cleaned)
        out: list[str] = []
        items = parsed if isinstance(parsed, list) else parsed.get("models", []) if isinstance(parsed, dict) else []
        for item in items:
            if isinstance(item, str) and item.strip():
                out.append(item.strip())
            elif isinstance(item, dict):
                mid = str(item.get("id") or item.get("name") or "").strip()
                if mid:
                    out.append(mid)
        if out:
            return list(dict.fromkeys(out))
    except (ValueError, TypeError):
        pass

    found: list[str] = []
    for line in cleaned.splitlines():
        ln = line.strip().lstrip("*-• ")
        if not ln:
            continue
        # Match known model prefixes (gemini-, claude-, gpt-, o1/o3, etc.)
        for m in _MODEL_ID_RE.finditer(ln):
            tok = m.group(1)
            if any(
                tok.lower().startswith(pref)
                for pref in ("gemini-", "claude-", "gpt-", "o1-", "o3-", "o4-")
            ):
                found.append(tok)
    return list(dict.fromkeys(found))


def probe_agy_status(
    custom_path: str | None = None,
    *,
    discover_models: bool = True,
    runner: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> dict[str, Any]:
    """Check whether `agy` CLI is installed, inspect version/login hint, and optionally list models."""
    binary = resolve_agy_binary(custom_path)
    if not binary:
        return {
            "installed": False,
            "authenticated": False,
            "binary_path": "",
            "version": "",
            "models": [],
            "error": "Không tìm thấy lệnh `agy` trong PATH hoặc ~/.gemini/bin. Hãy cài Antigravity CLI hoặc chỉ định đường dẫn tệp thực thi.",
        }

    version: str | None = None
    try:
        ver_proc = runner(
            [binary, "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            check=False,
        )
        ver_out = _strip_ansi((ver_proc.stdout or ver_proc.stderr or "").strip())
        if ver_out:
            version = ver_out.splitlines()[0].strip()[:120]
    except Exception as exc:
        logger.debug("agy --version probe failed: %s", exc)

    models: list[str] = []
    auth_hint = _check_agy_auth_file()
    status_msg = "Đã tìm thấy Antigravity CLI."

    if discover_models:
        try:
            m_proc = runner(
                [binary, "models"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
                check=False,
            )
            if m_proc.returncode == 0:
                models = _parse_models_output(m_proc.stdout or "")
                if models:
                    auth_hint = True
                    status_msg = f"Sẵn sàng ({len(models)} model khả dụng)."
            else:
                err_txt = _strip_ansi((m_proc.stderr or m_proc.stdout or "").strip())
                if any(k in err_txt.lower() for k in ("auth", "login", "sign in", "token")):
                    auth_hint = False
                    status_msg = "Đã cài `agy` nhưng chưa đăng nhập. Hãy mở terminal chạy `agy` để đăng nhập."
        except Exception as exc:
            logger.debug("agy models probe failed: %s", exc)

    return {
        "installed": True,
        "authenticated": auth_hint,
        "binary_path": binary or "",
        "version": version or "",
        "models": models,
        "error": None if auth_hint else status_msg,
    }


def _map_thinking_to_agy_effort(thinking_level: str | None, default_reasoning: str = "auto") -> str | None:
    lvl = (thinking_level or "").strip().lower()
    if not lvl or lvl == "auto":
        lvl = (default_reasoning or "auto").strip().lower()
    if lvl in ("minimal", "low"):
        return "low"
    if lvl == "medium":
        return "medium"
    if lvl in ("high", "xhigh"):
        return "high"
    return None


def generate_with_agy(
    prompt: str,
    *,
    system_instruction: str | None = None,
    model_id: str | None = None,
    thinking_level: str | None = None,
    custom_path: str | None = None,
    default_reasoning: str = "auto",
    timeout_sec: int = 600,
    retries: int = 2,
    runner: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> PoolResponse:
    """Invoke Antigravity CLI (`agy`) in headless print mode, piping long prompt via stdin."""
    binary = resolve_agy_binary(custom_path)
    if not binary:
        raise AgyProviderError(
            "Không tìm thấy lệnh `agy` (Antigravity CLI). Hãy kiểm tra đường dẫn trong Cài đặt → Nguồn AI → Antigravity CLI."
        )

    sections: list[str] = []
    if system_instruction and system_instruction.strip():
        sections.append(f"=== SYSTEM INSTRUCTIONS ===\n{system_instruction.strip()}")
    sections.append(f"=== PROMPT ===\n{(prompt or '').strip()}")
    full_input = "\n\n".join(sections)

    cmd: list[str] = [binary, "-p", "Thực hiện đúng chỉ dẫn và nội dung được cung cấp qua đầu vào chuẩn (stdin). Chỉ trả về kết quả cuối cùng, không giải thích thừa.", "--output-format", "text"]
    chosen_model = (model_id or "").strip()
    if chosen_model:
        cmd.extend(["--model", chosen_model])

    effort = _map_thinking_to_agy_effort(thinking_level, default_reasoning=default_reasoning)
    if effort:
        cmd.extend(["--effort", effort])

    effective_timeout = max(30, min(3600, int(timeout_sec or 600)))
    max_attempts = max(1, min(5, int(retries if retries is not None else 2) + 1))

    last_err = ""
    env = dict(os.environ)
    env.setdefault("NO_COLOR", "1")

    for attempt in range(1, max_attempts + 1):
        try:
            proc = runner(
                cmd,
                input=full_input,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=effective_timeout,
                env=env,
                check=False,
            )
            stdout_clean = _strip_ansi(proc.stdout or "").strip()
            stderr_clean = _strip_ansi(proc.stderr or "").strip()
            if proc.returncode == 0 and stdout_clean:
                slot_label = f"AGY|{chosen_model or 'default'}"
                return PoolResponse(
                    text=stdout_clean,
                    slot_id=slot_label,
                    key_name="AGY_CLI",
                    model_id=chosen_model or "agy-default",
                    attempts=attempt,
                )
            last_err = stderr_clean or stdout_clean or f"Mã thoát {proc.returncode}"
            # Don't retry explicit authentication errors
            if any(k in last_err.lower() for k in ("not authenticated", "please login", "sign in", "unauthorized")):
                raise AgyProviderError(
                    f"Antigravity CLI chưa đăng nhập hoặc phiên hết hạn: {last_err[:300]}"
                )
        except subprocess.TimeoutExpired:
            last_err = f"Quá thời gian chờ ({effective_timeout}s) khi gọi Antigravity CLI."
        except AgyProviderError:
            raise
        except Exception as exc:
            last_err = str(exc)

        if attempt < max_attempts:
            sleep_fn(min(4.0, 1.5 * attempt))

    raise AgyProviderError(
        f"Antigravity CLI thất bại sau {max_attempts} lần thử: {last_err[:400]}"
    )
