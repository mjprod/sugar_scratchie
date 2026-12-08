from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Protocol

logger = logging.getLogger("sugar.mail")

DEFAULT_FROM = "Sugar Scratchie <onboarding@resend.dev>"
DEFAULT_APP_PUBLIC_URL = "https://localhost:5173"


class Mailer(Protocol):
    def send(self, *, to: str, subject: str, html: str, text: str) -> None: ...


@dataclass
class OutboundMessage:
    to: str
    subject: str
    html: str
    text: str


class ConsoleMailer:
    """Local/dev mailer: log the message instead of delivering."""

    def send(self, *, to: str, subject: str, html: str, text: str) -> None:
        import re

        redacted = re.sub(r"(token=)[^&\s]+", r"\1<redacted>", text)
        redacted = re.sub(
            r"(verification code is:\s*)(\d{6})",
            r"\1<redacted>",
            redacted,
            flags=re.IGNORECASE,
        )
        logger.info("[mail] to=%s subject=%s\n%s", to, subject, redacted)


class RecordingMailer:
    """In-memory mailer for tests."""

    def __init__(self) -> None:
        self.messages: list[OutboundMessage] = []

    def send(self, *, to: str, subject: str, html: str, text: str) -> None:
        self.messages.append(OutboundMessage(to=to, subject=subject, html=html, text=text))


class SesMailer:
    """Amazon SES. Uses the default AWS credential chain and a verified from address."""

    def __init__(self, from_address: str, region: str) -> None:
        self.from_address = from_address
        self.region = region

    def send(self, *, to: str, subject: str, html: str, text: str) -> None:
        import boto3

        client = boto3.client("ses", region_name=self.region)
        try:
            client.send_email(
                Source=self.from_address,
                Destination={"ToAddresses": [to]},
                Message={
                    "Subject": {"Data": subject, "Charset": "UTF-8"},
                    "Body": {
                        "Text": {"Data": text, "Charset": "UTF-8"},
                        "Html": {"Data": html, "Charset": "UTF-8"},
                    },
                },
            )
        except Exception:
            logger.exception("SES send failed to=%s", to)
            raise


class ResendMailer:
    def __init__(self, api_key: str, from_address: str) -> None:
        self.api_key = api_key
        self.from_address = from_address

    def send(self, *, to: str, subject: str, html: str, text: str) -> None:
        import httpx

        response = httpx.post(
            "https://api.resend.com/emails",
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
            },
            json={
                "from": self.from_address,
                "to": [to],
                "subject": subject,
                "html": html,
                "text": text,
            },
            timeout=30.0,
        )
        if response.status_code >= 400:
            logger.error(
                "Resend send failed status=%s body=%s",
                response.status_code,
                response.text,
            )
            response.raise_for_status()


_mailer_override: Mailer | None = None


def email_from() -> str:
    return os.environ.get("EMAIL_FROM", "").strip() or DEFAULT_FROM


def app_public_url() -> str:
    return os.environ.get("APP_PUBLIC_URL", "").strip().rstrip("/") or DEFAULT_APP_PUBLIC_URL


def api_public_url() -> str:
    """Origin for links that hit this API, such as season invite replies."""
    configured = os.environ.get("API_PUBLIC_URL", "").strip().rstrip("/")
    if configured:
        return configured
    port = os.environ.get("PORT", "").strip() or "8090"
    return f"http://127.0.0.1:{port}"


def ses_from() -> str:
    return os.environ.get("SES_FROM", "").strip()


def ses_region() -> str:
    return (
        os.environ.get("AWS_DEFAULT_REGION", "").strip()
        or os.environ.get("AWS_REGION", "").strip()
        or "ap-southeast-2"
    )


def get_mailer() -> Mailer:
    if _mailer_override is not None:
        return _mailer_override
    sender = ses_from()
    if sender:
        return SesMailer(from_address=sender, region=ses_region())
    api_key = os.environ.get("RESEND_API_KEY", "").strip()
    if api_key:
        return ResendMailer(api_key=api_key, from_address=email_from())
    return ConsoleMailer()


def set_mailer_for_tests(mailer: Mailer | None) -> None:
    global _mailer_override
    _mailer_override = mailer
