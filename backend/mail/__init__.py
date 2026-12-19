from __future__ import annotations

import logging

from backend.mail.mailer import (
    ConsoleMailer,
    Mailer,
    OutboundMessage,
    RecordingMailer,
    ResendMailer,
    SesMailer,
    api_public_url,
    app_public_url,
    get_mailer,
    set_mailer_for_tests,
)
from backend.mail.messages import reset_password_content, season_invite_content, verify_email_content

logger = logging.getLogger("sugar.mail")


class MailNotDelivered(Exception):
    """The invite was not delivered, with a reason safe to show the operator."""

    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)

__all__ = [
    "ConsoleMailer",
    "MailNotDelivered",
    "Mailer",
    "OutboundMessage",
    "RecordingMailer",
    "ResendMailer",
    "SesMailer",
    "api_public_url",
    "app_public_url",
    "get_mailer",
    "send_reset_email",
    "send_season_invite_email",
    "send_verify_email",
    "set_mailer_for_tests",
]


def send_verify_email(*, to: str, code: str, mailer: Mailer | None = None) -> bool:
    content = verify_email_content(code=code)
    try:
        (mailer or get_mailer()).send(
            to=to,
            subject=content.subject,
            html=content.html,
            text=content.text,
        )
    except Exception:
        # Auth must still succeed when delivery is down (no 500 / DB rollback).
        logger.exception("Failed to send verify email to %s", to)
        return False
    return True


def send_season_invite_email(
    *,
    to: str,
    name: str,
    season_label: str,
    token: str,
    mailer: Mailer | None = None,
) -> bool:
    content = season_invite_content(
        api_url=api_public_url(),
        name=name,
        season_label=season_label,
        token=token,
    )
    active = mailer or get_mailer()
    # ConsoleMailer only prints the invite. That is not delivery.
    if isinstance(active, ConsoleMailer):
        active.send(
            to=to,
            subject=content.subject,
            html=content.html,
            text=content.text,
        )
        logger.warning("season invite logged only; no mail provider is configured to=%s", to)
        return False
    try:
        active.send(
            to=to,
            subject=content.subject,
            html=content.html,
            text=content.text,
        )
    except Exception as exc:
        logger.exception("Failed to send season invite to %s", to)
        if type(exc).__name__ == "NoCredentialsError":
            raise MailNotDelivered(
                "AWS credentials are missing, so SES could not send the invite."
            ) from exc
        return False
    return True


def send_reset_email(*, to: str, token: str, mailer: Mailer | None = None) -> None:
    content = reset_password_content(app_url=app_public_url(), token=token)
    try:
        (mailer or get_mailer()).send(
            to=to,
            subject=content.subject,
            html=content.html,
            text=content.text,
        )
    except Exception:
        # Always return success from forgot-password; never leak account existence.
        logger.exception("Failed to send reset email to %s", to)
