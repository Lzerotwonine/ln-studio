"""LAN Access Control: PIN authentication, HMAC HttpOnly cookie sessions, IPv4 discovery & LanGuardMiddleware."""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import re
import secrets
import socket
import time
from pathlib import Path
from typing import Any

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from app.core.database import DEFAULT_LAN_CONFIG, db_session, get_setting, set_setting

LAN_COOKIE_NAME = "ln_studio_lan_session"
LAN_SESSION_TTL_SEC = 7 * 24 * 3600  # 7 days
_PIN_RE = re.compile(r"^\d{6,12}$")


def generate_random_pin(length: int = 6) -> str:
    return "".join(str(secrets.randbelow(10)) for _ in range(max(6, min(12, length))))


def validate_pin_format(pin: str) -> str:
    cleaned = (pin or "").strip()
    if not _PIN_RE.match(cleaned):
        raise ValueError("Mã PIN phải gồm từ 6 đến 12 chữ số (0–9).")
    return cleaned


def is_loopback_host(host: str | None) -> bool:
    if not host:
        return True
    cleaned = host.strip().lower()
    if cleaned in ("localhost", "127.0.0.1", "::1", "testclient"):
        return True
    if cleaned.startswith("::ffff:"):
        cleaned = cleaned[7:]
    try:
        ip = ipaddress.ip_address(cleaned)
        return bool(ip.is_loopback)
    except ValueError:
        return False


def get_lan_ipv4_addresses() -> list[str]:
    """Discover non-loopback local LAN IPv4 addresses without making external network requests."""
    candidates: list[str] = []

    def _add(ip_str: str) -> None:
        try:
            ip = ipaddress.ip_address(ip_str)
            if ip.version == 4 and not ip.is_loopback and not ip.is_link_local:
                if ip_str not in candidates:
                    candidates.append(ip_str)
        except ValueError:
            pass

    # Method 1: UDP route socket trick (no packets sent)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            _add(s.getsockname()[0])
    except OSError:
        pass

    # Method 2: Local hostname resolution
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            _add(str(info[4][0]))
    except OSError:
        pass

    # Sort private RFC1918 addresses first (192.168.*, 10.*, 172.16-31.*)
    def _rank(ip_str: str) -> tuple[int, str]:
        if ip_str.startswith("192.168."):
            return (0, ip_str)
        if ip_str.startswith("10."):
            return (1, ip_str)
        if ip_str.startswith("172."):
            return (2, ip_str)
        return (3, ip_str)

    return sorted(candidates, key=_rank)


def load_lan_config(conn: Any) -> dict[str, Any]:
    """Load merged LAN config from app_settings, lazily initializing a secret & default 6-digit PIN if empty."""
    raw = get_setting(conn, "lan_access", None)
    cfg = dict(DEFAULT_LAN_CONFIG)
    changed = False
    if isinstance(raw, dict):
        for k in DEFAULT_LAN_CONFIG:
            if k in raw and raw[k] is not None:
                cfg[k] = raw[k]
    else:
        changed = True

    if not str(cfg.get("session_secret") or "").strip():
        cfg["session_secret"] = secrets.token_hex(32)
        changed = True

    if not _PIN_RE.match(str(cfg.get("pin") or "").strip()):
        cfg["pin"] = generate_random_pin(6)
        changed = True

    if changed:
        set_setting(conn, "lan_access", cfg)
    return cfg


def save_lan_config(
    conn: Any,
    *,
    enabled: bool | None = None,
    pin: str | None = None,
    regenerate_pin: bool = False,
) -> dict[str, Any]:
    cfg = load_lan_config(conn)
    pin_changed = False
    if enabled is not None:
        cfg["enabled"] = bool(enabled)
    if regenerate_pin:
        cfg["pin"] = generate_random_pin(6)
        pin_changed = True
    elif pin is not None and pin.strip():
        new_pin = validate_pin_format(pin)
        if new_pin != cfg.get("pin"):
            cfg["pin"] = new_pin
            pin_changed = True
    if pin_changed:
        # Rotate session secret so any previously issued LAN cookies are immediately invalidated
        cfg["session_secret"] = secrets.token_hex(32)
    set_setting(conn, "lan_access", cfg)
    return cfg


def _sign_token(secret_key: str, pin: str, issued_at: int) -> str:
    msg = f"{issued_at}:{pin}".encode("utf-8")
    sig = hmac.new(secret_key.encode("utf-8"), msg, hashlib.sha256).hexdigest()
    return f"{issued_at}.{sig}"


def make_lan_session_token(cfg: dict[str, Any]) -> str:
    issued_at = int(time.time())
    return _sign_token(str(cfg["session_secret"]), str(cfg["pin"]), issued_at)


def is_lan_session_valid(token: str | None, cfg: dict[str, Any]) -> bool:
    if not token or "." not in token:
        return False
    ts_part, _ = token.split(".", 1)
    try:
        issued_at = int(ts_part)
    except ValueError:
        return False
    now = int(time.time())
    if issued_at > now + 60 or (now - issued_at) > LAN_SESSION_TTL_SEC:
        return False
    expected = _sign_token(str(cfg["session_secret"]), str(cfg["pin"]), issued_at)
    return hmac.compare_digest(token, expected)


def verify_lan_pin(submitted_pin: str, cfg: dict[str, Any]) -> bool:
    cand = (submitted_pin or "").strip()
    actual = str(cfg.get("pin") or "").strip()
    if not cand or not actual:
        return False
    return hmac.compare_digest(cand, actual)


class LanGuardMiddleware(BaseHTTPMiddleware):
    """Protects LAN requests dynamically without requiring a server restart.

    - Loopback (127.0.0.1, ::1, localhost, testclient) is always permitted directly.
    - Non-loopback clients:
      * If lan_access.enabled is False -> 403 Forbidden.
      * If lan_access.enabled is True:
        - Always allow static SPA assets, /api/health, and /api/auth/lan/* so the phone can render the PIN screen.
        - Require a valid HMAC session cookie for all other /api/* endpoints (else 401 LAN_PIN_REQUIRED).
    """

    def __init__(self, app: Any, db_path: Path | str | None = None) -> None:
        super().__init__(app)
        self._db_path = db_path

    async def dispatch(self, request: Request, call_next: Any) -> Response:
        client_host = request.client.host if request.client else None
        if is_loopback_host(client_host):
            return await call_next(request)

        with db_session(self._db_path) as conn:
            cfg = load_lan_config(conn)

        if not bool(cfg.get("enabled")):
            return JSONResponse(
                status_code=403,
                content={
                    "detail": "Truy cập qua mạng LAN đang tắt trên máy chủ LN-Studio. Hãy bật mục Điện thoại (LAN) trong Cài đặt trên máy tính.",
                    "code": "LAN_DISABLED",
                },
            )

        path = request.url.path or "/"
        # Allow CORS preflight, SPA static shell, health check, and LAN PIN auth endpoints
        if (
            request.method == "OPTIONS"
            or not path.startswith("/api/")
            or path == "/api/health"
            or path.startswith("/api/auth/lan/")
        ):
            return await call_next(request)

        token = request.cookies.get(LAN_COOKIE_NAME)
        if not is_lan_session_valid(token, cfg):
            return JSONResponse(
                status_code=401,
                content={
                    "detail": "LAN_PIN_REQUIRED",
                    "message": "Vui lòng nhập mã PIN để kết nối vào LN-Studio.",
                },
            )

        return await call_next(request)
