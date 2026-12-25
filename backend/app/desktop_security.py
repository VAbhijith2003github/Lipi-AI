"""Windows credential persistence and authentication for the desktop loopback API."""

import base64
import hmac
import json
import logging
import os
import secrets
from pathlib import Path

from fastapi import Header, HTTPException

from app.config import DATA_DIR, GEMINI_API_KEY

_SETTINGS = Path(DATA_DIR) / "settings.json"
_SESSION = Path(DATA_DIR) / ".desktop-session"
_DEFAULTS = {"lipi_ai_onboarded": False, "model_mode": "ollama", "extractor_mode": "pymupdf"}
_session_token: str | None = None


def start_session():
    global _session_token
    _session_token = secrets.token_urlsafe(32)
    temporary = _SESSION.with_suffix(".tmp")
    temporary.write_text(_session_token, encoding="ascii")
    temporary.replace(_SESSION)


def require_session(x_lipi_session: str = Header(default="")):
    if not _session_token or not hmac.compare_digest(_session_token.encode(), x_lipi_session.encode()):
        raise HTTPException(401, "Desktop session expired. Reconnect Lipi AI.")


def _load():
    try:
        data = json.loads(_SETTINGS.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _protect(key):
    import win32crypt
    return base64.b64encode(win32crypt.CryptProtectData(key.encode(), "Lipi AI Gemini key", None, None, None, 1)).decode("ascii")


def _unprotect(value):
    import win32crypt
    return win32crypt.CryptUnprotectData(base64.b64decode(value), None, None, None, 1)[1].decode()


def _write(data):
    temporary = _SETTINGS.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(temporary, _SETTINGS)


def read_settings():
    data = _load()
    return {field: data.get(field, default) for field, default in _DEFAULTS.items()}


def gemini_key():
    settings = _load()
    try:
        if protected := settings.get("gemini_key_dpapi"):
            return _unprotect(protected)
        if legacy := settings.get("gemini_api_key"):
            save_settings_file(read_settings(), legacy)
            return legacy
    except Exception:
        logging.getLogger(__name__).warning("Could not access the Windows-protected Gemini key.")
    return GEMINI_API_KEY


def save_settings_file(fields, key):
    current = _load()
    protected = current.get("gemini_key_dpapi")
    if key is None:
        key = current.get("gemini_api_key") if not protected else None
    if key is not None:
        try:
            protected = _protect(key.strip()) if key.strip() else None
        except Exception as exc:
            raise ValueError("Windows credential protection failed.") from exc
    if protected:
        fields = {**fields, "gemini_key_dpapi": protected}
    _write(fields)
