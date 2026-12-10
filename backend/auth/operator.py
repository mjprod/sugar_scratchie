from __future__ import annotations

import os
import secrets
from typing import Mapping

from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp, Receive, Scope, Send

HEADER = "x-dashboard-token"
COOKIE_NAME = os.environ.get("DASHBOARD_COOKIE_NAME", "sugar_dashboard")
COOKIE_MAX_AGE = 14 * 24 * 3600  # 14 days

# Player-owned prefixes: cookie session (or public GETs) — never this token.
_PLAYER_PREFIXES = (
    "/api/auth",
    "/api/me",
    "/api/store",
    "/api/packs",
    "/api/rewards",
    "/api/inbox",
    "/api/health",
)


def dashboard_token() -> str:
    raw = os.environ.get("DASHBOARD_TOKEN", "dev-dashboard").strip()
    return raw or "dev-dashboard"


def _cookie_secure() -> bool:
    raw = os.environ.get("SESSION_COOKIE_SECURE", "").strip()
    if raw:
        return raw not in ("0", "false", "False")
    return False


def _path(scope: Scope) -> str:
    return scope.get("path") or ""


def _decode_headers(scope: Scope) -> dict[str, str]:
    return {
        k.decode("latin-1").lower(): v.decode("latin-1")
        for k, v in (scope.get("headers") or [])
    }


def _cookie_value(headers: Mapping[str, str], name: str) -> str:
    raw = headers.get("cookie") or ""
    if not raw:
        return ""
    for part in raw.split(";"):
        piece = part.strip()
        if not piece:
            continue
        if "=" not in piece:
            continue
        key, value = piece.split("=", 1)
        if key.strip() == name:
            return value.strip()
    return ""


def provided_operator_secret(headers: Mapping[str, str]) -> str:
    header = (headers.get(HEADER) or "").strip()
    if header:
        return header
    return _cookie_value(headers, COOKIE_NAME)


def operator_secret_ok(provided: str) -> bool:
    expected = dashboard_token()
    if not provided or not expected:
        return False
    return secrets.compare_digest(provided, expected)


def set_operator_cookie(response: Response, token: str | None = None) -> None:
    response.set_cookie(
        key=COOKIE_NAME,
        value=token or dashboard_token(),
        httponly=True,
        samesite="lax",
        secure=_cookie_secure(),
        path="/",
        max_age=COOKIE_MAX_AGE,
    )


def clear_operator_cookie(response: Response) -> None:
    response.delete_cookie(COOKIE_NAME, path="/")


def needs_operator(scope: Scope) -> bool:
    if scope.get("type") != "http":
        return False
    method = (scope.get("method") or "GET").upper()
    if method == "OPTIONS":
        return False
    path = _path(scope)
    if not path.startswith("/api/"):
        return False
    if any(path == p or path.startswith(p + "/") for p in _PLAYER_PREFIXES):
        return False
    # n8n posts live lines with its own progress token. The route checks that token.
    if method == "POST" and path.startswith("/api/jobs/") and "/progress" in path:
        return False
    # The n8n form runs the Mac steps with its own token. The route checks that token.
    if method == "POST" and path == "/api/internal/influencer-run":
        return False
    # Invitee submits the landing-page form (no operator cookie).
    if method == "POST" and path == "/api/promoter/pre-influencers/form":
        return False
    # Season invite links are public. GET shows a confirmation page; POST records it.
    if path == "/api/season-invites/respond":
        return False
    # Sugar Dress checks DRESS_API_TOKEN itself. Local hosts need no token.
    if path == "/api/dress-api" or path.startswith("/api/dress-api/"):
        return False
    # MJ Promoter hits these with X-Internal-Token (route checks it).
    if method == "POST" and path in (
        "/api/promoter/pre-influencers/default-landing-page",
        "/api/promoter/pre-influencers/order-landing-page",
        "/api/promoter/pre-influencers/make-package",
        "/api/promoter/pre-influencers/package-workspace",
    ):
        return False
    if path.startswith("/api/jobs"):
        return True
    # API docs expose the whole schema. GET /api/* is otherwise public, so gate them explicitly.
    if path in ("/api/docs", "/api/docs/oauth2-redirect", "/api/redoc", "/api/openapi.json"):
        return True
    # Invite rows include influencer emails. The public reply link is a different path.
    if path.startswith("/api/theme-sessions/") and path.endswith("/invites"):
        return True
    # Player PII — require operator token for every method, including GET.
    if path == "/api/users" or path.startswith("/api/users/"):
        return True
    if method in ("GET", "HEAD"):
        return False
    return True


class OperatorAuthMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if needs_operator(scope):
            headers = _decode_headers(scope)
            if not operator_secret_ok(provided_operator_secret(headers)):
                response = JSONResponse({"detail": "operator-unauthorized"}, status_code=401)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)
