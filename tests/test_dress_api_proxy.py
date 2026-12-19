"""Dress API token gate. The upstream is a local stub, not the Vite handlers."""

from __future__ import annotations

import threading
from collections.abc import Generator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from backend.routers import dress_api

PUBLIC_HOST = "sugarbackend.mxjprod.work"
PUBLIC_TOKEN = "public-test-token"
INTERNAL_TOKEN = "internal-test-token"


class _StubHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        seen = getattr(self.server, "seen")
        seen.append(
            {
                "path": self.path,
                "internal": self.headers.get("X-Dress-Internal"),
                "browser": self.headers.get("X-Dress-Api-Token"),
                "body": body,
            }
        )
        payload = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format: str, *args: object) -> None:
        return


@pytest.fixture
def loopback_client() -> Generator[TestClient, None, None]:
    from backend.app import app

    with TestClient(app, client=("127.0.0.1", 8090)) as test_client:
        yield test_client


@pytest.fixture
def dress_seen(monkeypatch: pytest.MonkeyPatch) -> list[dict]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _StubHandler)
    seen: list[dict] = []
    server.seen = seen  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    monkeypatch.setenv("DRESS_API_UPSTREAM", f"http://{host}:{port}")
    monkeypatch.setenv("DRESS_INTERNAL_TOKEN", INTERNAL_TOKEN)
    monkeypatch.setenv("DRESS_API_TOKEN", PUBLIC_TOKEN)
    try:
        yield seen
    finally:
        server.shutdown()
        server.server_close()


def test_direct_loopback_reaches_upstream_without_a_token(
    loopback_client: TestClient, dress_seen: list[dict]
) -> None:
    response = loopback_client.post(
        "/api/dress-api/generate-image",
        json={"prompt": "red dress"},
    )

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    assert dress_seen[0]["path"] == "/dress-api/generate-image"
    assert dress_seen[0]["internal"] == INTERNAL_TOKEN
    assert dress_seen[0]["browser"] is None


def test_public_host_without_a_token_is_rejected(client: TestClient, dress_seen: list[dict]) -> None:
    response = client.post(
        "/api/dress-api/generate-image",
        headers={"Host": PUBLIC_HOST},
        json={"prompt": "red dress"},
    )

    assert response.status_code == 401
    assert dress_seen == []


def test_public_host_with_the_token_reaches_upstream(client: TestClient, dress_seen: list[dict]) -> None:
    response = client.post(
        "/api/dress-api/generate-image",
        headers={"Host": PUBLIC_HOST, "X-Dress-Api-Token": PUBLIC_TOKEN},
        json={"prompt": "red dress"},
    )

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    assert dress_seen[0]["internal"] == INTERNAL_TOKEN
    assert dress_seen[0]["browser"] is None
    assert dress_seen[0]["internal"] != PUBLIC_TOKEN


def test_public_host_with_a_forwarded_host_still_requires_the_token(
    client: TestClient, dress_seen: list[dict]
) -> None:
    response = client.post(
        "/api/dress-api/generate-image",
        headers={"Host": "localhost", "X-Forwarded-Host": PUBLIC_HOST},
        json={"prompt": "red dress"},
    )

    assert response.status_code == 401
    assert dress_seen == []


def test_public_host_rejects_when_the_token_is_unset(
    client: TestClient, dress_seen: list[dict], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("DRESS_API_TOKEN", raising=False)

    response = client.post(
        "/api/dress-api/generate-image",
        headers={"Host": PUBLIC_HOST, "X-Dress-Api-Token": PUBLIC_TOKEN},
        json={"prompt": "red dress"},
    )

    assert response.status_code == 401
    assert dress_seen == []


def test_spoofed_localhost_host_behind_proxy_requires_token(
    client: TestClient, dress_seen: list[dict]
) -> None:
    response = client.post(
        "/api/dress-api/generate-image",
        headers={
            "Host": "localhost",
            "X-Real-IP": "203.0.113.50",
            "X-Forwarded-For": "203.0.113.50",
            "X-Forwarded-Proto": "https",
        },
        json={"prompt": "red dress"},
    )

    assert response.status_code == 401
    assert dress_seen == []


def test_spoofed_forwarded_host_localhost_behind_proxy_requires_token(
    client: TestClient, dress_seen: list[dict]
) -> None:
    response = client.post(
        "/api/dress-api/generate-image",
        headers={
            "Host": PUBLIC_HOST,
            "X-Forwarded-Host": "localhost",
            "X-Real-IP": "203.0.113.50",
            "X-Forwarded-For": "203.0.113.50",
        },
        json={"prompt": "red dress"},
    )

    assert response.status_code == 401
    assert dress_seen == []


def test_dress_request_authorized_direct_loopback_without_proxy_headers() -> None:
    assert dress_api.dress_request_authorized(
        {"host": "localhost"},
        client_host="127.0.0.1",
    )


def test_dress_request_authorized_rejects_localhost_host_when_proxied(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DRESS_API_TOKEN", PUBLIC_TOKEN)
    headers = {
        "host": "localhost",
        "x-forwarded-for": "203.0.113.50",
        "x-dress-api-token": PUBLIC_TOKEN,
    }
    assert dress_api.dress_request_authorized(headers, client_host="127.0.0.1")
    headers_bad = dict(headers)
    headers_bad.pop("x-dress-api-token")
    assert not dress_api.dress_request_authorized(headers_bad, client_host="127.0.0.1")
