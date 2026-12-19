"""Public gate for Sugar Dress.

The browser calls `/api/dress-api/*`. Local hosts need no dress token.
Any other host, including the public tunnel, must send `X-Dress-Api-Token`.
The handlers still run in the Vite process. This route proxies to them and
adds `X-Dress-Internal`, which is the only credential those handlers accept.
"""

from __future__ import annotations

import os
import secrets
from collections.abc import AsyncIterator, Mapping
from urllib.parse import quote, urlparse

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response, StreamingResponse

router = APIRouter(prefix="/api/dress-api", tags=["dress"])

MAX_DRESS_BODY_BYTES = 48 * 1024 * 1024
PROXY_TIMEOUT_S = 3600.0
DEFAULT_UPSTREAM = "https://127.0.0.1:5080"
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
LOOPBACK_CLIENTS = frozenset({"127.0.0.1", "::1", "localhost"})
PROXY_FORWARD_HEADERS = frozenset(
    {
        "x-forwarded-for",
        "x-real-ip",
        "x-forwarded-host",
        "x-forwarded-proto",
    }
)
BROWSER_TOKEN_HEADER = "x-dress-api-token"
INTERNAL_HEADER = "x-dress-internal"
HOP_BY_HOP = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
        "host",
        "content-length",
    }
)


def _header(headers: Mapping[str, str], name: str) -> str:
    direct = headers.get(name)
    if direct:
        return direct
    folded = name.lower()
    for key, value in headers.items():
        if key.lower() == folded and value:
            return value
    return ""


def host_name(value: str) -> str:
    raw = value.strip().lower()
    if not raw:
        return ""
    if raw.startswith("["):
        end = raw.find("]")
        if end != -1:
            return raw[1:end]
    if raw.count(":") == 1:
        return raw.split(":", 1)[0]
    return raw


def observed_hosts(headers: Mapping[str, str]) -> list[str]:
    hosts: list[str] = []
    for key in ("host", "x-forwarded-host"):
        for part in _header(headers, key).split(","):
            name = host_name(part)
            if name:
                hosts.append(name)
    return hosts


def has_forwarded_proxy_headers(headers: Mapping[str, str]) -> bool:
    for key in headers:
        if key.lower() in PROXY_FORWARD_HEADERS and _header(headers, key).strip():
            return True
    return False


def is_loopback_client(peer_host: str | None) -> bool:
    if not peer_host:
        return False
    return peer_host.strip().lower() in LOOPBACK_CLIENTS


def token_matches(headers: Mapping[str, str]) -> bool:
    expected = os.environ.get("DRESS_API_TOKEN", "").strip()
    if not expected:
        return False
    got = _header(headers, BROWSER_TOKEN_HEADER).strip()
    if not got or len(got) != len(expected):
        return False
    return secrets.compare_digest(got, expected)


def dress_request_authorized(
    headers: Mapping[str, str], *, client_host: str | None
) -> bool:
    """Direct loopback connections may omit DRESS_API_TOKEN; proxied traffic may not."""
    if has_forwarded_proxy_headers(headers):
        return token_matches(headers)
    if is_loopback_client(client_host):
        return True
    return token_matches(headers)


def dress_upstream() -> str:
    raw = os.environ.get("DRESS_API_UPSTREAM", DEFAULT_UPSTREAM).strip().rstrip("/")
    return raw or DEFAULT_UPSTREAM


def tls_verify_for(upstream: str) -> bool:
    """The local Vite origin uses a self-signed cert. Other origins stay verified."""
    parsed = urlparse(upstream)
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "https" and host in LOCAL_HOSTS:
        return False
    return True


def upstream_url(path: str, query: str) -> str:
    quoted = quote(path, safe="/")
    url = f"{dress_upstream()}/dress-api/{quoted}"
    if query:
        return f"{url}?{query}"
    return url


def forward_headers(headers: Mapping[str, str], internal: str) -> dict[str, str]:
    forwarded: dict[str, str] = {}
    for key, value in headers.items():
        folded = key.lower()
        if folded in HOP_BY_HOP or folded in (BROWSER_TOKEN_HEADER, INTERNAL_HEADER):
            continue
        forwarded[key] = value
    forwarded[INTERNAL_HEADER] = internal
    return forwarded


async def _capped_body(request: Request) -> bytes:
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > MAX_DRESS_BODY_BYTES:
            raise HTTPException(status_code=413, detail="Request body too large")
        chunks.append(chunk)
    return b"".join(chunks)


@router.api_route(
    "/{path:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
)
async def proxy_dress(path: str, request: Request) -> Response:
    if request.method == "OPTIONS":
        return Response(status_code=204)
    peer = request.client.host if request.client else None
    if not dress_request_authorized(request.headers, client_host=peer):
        raise HTTPException(status_code=401, detail="Unauthorized")
    internal = os.environ.get("DRESS_INTERNAL_TOKEN", "").strip()
    if not internal:
        raise HTTPException(status_code=503, detail="DRESS_INTERNAL_TOKEN is not set")

    body = await _capped_body(request)
    raw_query = request.scope.get("query_string") or b""
    query = raw_query.decode("latin-1") if isinstance(raw_query, bytes) else str(raw_query)
    url = upstream_url(path, query)
    upstream = dress_upstream()
    timeout = httpx.Timeout(PROXY_TIMEOUT_S, connect=30.0)
    client = httpx.AsyncClient(timeout=timeout, verify=tls_verify_for(upstream))
    try:
        upstream_req = client.build_request(
            request.method,
            url,
            headers=forward_headers(request.headers, internal),
            content=body,
        )
        upstream_resp = await client.send(upstream_req, stream=True)
    except httpx.HTTPError as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail="Dress API unreachable") from exc

    async def stream() -> AsyncIterator[bytes]:
        try:
            async for chunk in upstream_resp.aiter_raw():
                yield chunk
        finally:
            await upstream_resp.aclose()
            await client.aclose()

    response_headers = {
        key: value
        for key, value in upstream_resp.headers.items()
        if key.lower() not in HOP_BY_HOP and key.lower() != "content-type"
    }
    return StreamingResponse(
        stream(),
        status_code=upstream_resp.status_code,
        media_type=upstream_resp.headers.get("content-type"),
        headers=response_headers,
    )
