"""Operators choose who is on a season. Accepting joins the make queue."""

from __future__ import annotations

import uuid
from urllib.parse import parse_qs, urlparse

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from backend.db.engine import get_engine
from backend.db.models import Creator, PreInfluencer, ThemeSession
from backend.mail import RecordingMailer, set_mailer_for_tests


class FailingMailer:
    def send(self, *, to: str, subject: str, html: str, text: str) -> None:
        raise RuntimeError("resend unavailable")


def _sessions(client: TestClient) -> list[dict]:
    response = client.get("/api/theme-sessions")
    assert response.status_code == 200, response.text
    return response.json()["sessions"]


def _free_acronym(client: TestClient) -> str:
    used = {(session.get("acronym") or "").upper() for session in _sessions(client)}
    for first in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
        for second in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
            code = f"{first}{second}"
            if code not in used:
                return code
    raise AssertionError("no free two-letter acronym")


def _add_model(name: str) -> str:
    model_id = f"invmodel_{uuid.uuid4().hex[:10]}"
    with Session(get_engine()) as db:
        db.add(Creator(id=model_id, label=name, influencer_name=name, status="published", tags=[]))
        db.commit()
    return model_id


def _add_influencer(
    *,
    name: str,
    email: str,
    status: str = "live",
    with_model: bool = True,
) -> tuple[uuid.UUID, str | None]:
    model_id = _add_model(name) if with_model else None
    with Session(get_engine()) as db:
        row = PreInfluencer(
            email=email,
            full_name=name,
            invite_code=uuid.uuid4().hex,
            status=status,
            survey_step=3 if status == "live" else 0,
            model_id=model_id,
        )
        db.add(row)
        db.commit()
        return row.id, model_id


def _add_to_season(
    client: TestClient,
    headers: dict[str, str],
    season_id: str,
    model_id: str,
    email: str | None = None,
) -> dict:
    body: dict[str, str | None] = {"model_id": model_id}
    if email is not None:
        body["email"] = email
    response = client.post(
        f"/api/theme-sessions/{season_id}/invites",
        headers=headers,
        json=body,
    )
    assert response.status_code == 200, response.text
    return response.json()


def _cleanup(*, people: list[uuid.UUID], seasons: list[str], models: list[str] | None = None) -> None:
    with Session(get_engine()) as db:
        for season_id in seasons:
            row = db.get(ThemeSession, season_id)
            if row is not None and season_id != "default":
                db.delete(row)
        model_ids = set(models or [])
        for person_id in people:
            row = db.get(PreInfluencer, person_id)
            if row is None:
                continue
            if row.model_id and row.model_id.startswith("invmodel_"):
                model_ids.add(row.model_id)
            db.delete(row)
        db.flush()
        for model_id in model_ids:
            creator = db.get(Creator, model_id)
            if creator is not None and model_id.startswith("invmodel_"):
                db.delete(creator)
        db.commit()


def _create_season(client: TestClient, headers: dict[str, str], label: str) -> str:
    suffix = uuid.uuid4().hex[:8]
    season_id = f"inv_{suffix}"
    response = client.post(
        "/api/theme-sessions",
        headers=headers,
        json={"id": season_id, "label": label, "acronym": _free_acronym(client)},
    )
    assert response.status_code == 200, response.text
    assert response.json()["id"] == season_id
    return season_id


def _messages_to(mailer: RecordingMailer, email: str):
    return [message for message in mailer.messages if message.to == email]


def _link(text: str, decision: str) -> str:
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("http") and f"decision={decision}" in stripped:
            return stripped
    raise AssertionError(f"no {decision} link in:\n{text}")


def _open(client: TestClient, link: str):
    parsed = urlparse(link)
    return client.get(f"{parsed.path}?{parsed.query}")


def test_operator_picks_influencers_and_accept_fills_the_queue(
    client: TestClient,
    dashboard_headers: dict[str, str],
):
    suffix = uuid.uuid4().hex[:8]
    yes_email = f"yes-{suffix}@example.com"
    no_email = f"no-{suffix}@example.com"
    pending_email = f"pending-{suffix}@example.com"
    confirmed_email = f"confirmed-{suffix}@example.com"
    yes_id, yes_model = _add_influencer(name="Ava <b>Yes</b>", email=yes_email)
    no_id, no_model = _add_influencer(name="Bea No", email=no_email)
    pending_id, _pending_model = _add_influencer(
        name="Pending Pat", email=pending_email, status="pending", with_model=False
    )
    confirmed_id, confirmed_model = _add_influencer(
        name="Cara Confirmed", email=confirmed_email, status="confirmed"
    )
    assert yes_model and no_model and confirmed_model
    people = [yes_id, no_id, pending_id, confirmed_id]
    catalog_only = _add_model("Catalog Only")
    mailer = RecordingMailer()
    set_mailer_for_tests(mailer)
    seasons: list[str] = []
    try:
        season_id = _create_season(client, dashboard_headers, "Summer & Sun")
        seasons.append(season_id)
        assert mailer.messages == []

        _add_to_season(client, dashboard_headers, season_id, yes_model)
        _add_to_season(client, dashboard_headers, season_id, no_model)
        _add_to_season(client, dashboard_headers, season_id, confirmed_model)

        yes_mail = _messages_to(mailer, yes_email)
        no_mail = _messages_to(mailer, no_email)
        assert len(yes_mail) == 1
        assert len(no_mail) == 1
        assert len(_messages_to(mailer, confirmed_email)) == 1
        assert _messages_to(mailer, pending_email) == []
        assert "Summer & Sun" in yes_mail[0].text
        assert "Ava &lt;b&gt;Yes&lt;/b&gt;" in yes_mail[0].html
        assert "decision=accept" in yes_mail[0].text
        assert "decision=decline" in yes_mail[0].text

        anonymous = client.get(f"/api/theme-sessions/{season_id}/invites")
        assert anonymous.status_code == 401

        waiting = client.get(f"/api/theme-sessions/{season_id}/invites", headers=dashboard_headers)
        assert waiting.status_code == 200, waiting.text
        ours = [
            row
            for row in waiting.json()["invites"]
            if row["email"] in {yes_email, no_email, pending_email, confirmed_email}
        ]
        available_ids = {row["model_id"] for row in waiting.json()["available"]}
        assert catalog_only in available_ids
        assert all(row["model_id"] != catalog_only for row in waiting.json()["invites"])
        assert {row["email"] for row in ours} == {yes_email, no_email, confirmed_email}
        assert all(row["status"] == "invited" and row["email_sent"] for row in ours)

        quiet = _add_to_season(client, dashboard_headers, season_id, catalog_only)
        catalog = next(row for row in quiet["invites"] if row["model_id"] == catalog_only)
        assert catalog["email"] == ""
        assert catalog["email_sent"] is False
        catalog_email = f"catalog-{suffix}@example.com"
        mailed = client.post(
            f"/api/theme-sessions/{season_id}/invites/{catalog['id']}/send",
            headers=dashboard_headers,
            json={"email": catalog_email},
        )
        assert mailed.status_code == 200, mailed.text
        assert len(_messages_to(mailer, catalog_email)) == 1
        sent_catalog = next(row for row in mailed.json()["invites"] if row["model_id"] == catalog_only)
        assert sent_catalog["email"] == catalog_email
        assert sent_catalog["email_sent"] is True

        duplicate = client.post(
            f"/api/theme-sessions/{season_id}/invites",
            headers=dashboard_headers,
            json={"model_id": yes_model},
        )
        assert duplicate.status_code == 409

        declined = _open(client, _link(no_mail[0].text, "decline"))
        assert declined.status_code == 200, declined.text
        assert "You declined" in declined.text
        assert "Summer &amp; Sun" in declined.text

        # The first answer sticks. A later yes does not enter the queue.
        flipped = _open(client, _link(no_mail[0].text, "accept"))
        assert flipped.status_code == 200, flipped.text
        assert "You declined" in flipped.text

        accepted = _open(client, _link(yes_mail[0].text, "accept"))
        assert accepted.status_code == 200, accepted.text
        assert "You&#x27;re in the queue" in accepted.text
        assert "number 1" in accepted.text
        again = _open(client, _link(yes_mail[0].text, "accept"))
        assert again.status_code == 200
        assert "number 1" in again.text

        queued = client.get(f"/api/theme-sessions/{season_id}/invites", headers=dashboard_headers)
        by_email = {row["email"]: row for row in queued.json()["invites"]}
        assert by_email[yes_email]["status"] == "accepted"
        assert by_email[yes_email]["queue_position"] == 1
        assert by_email[no_email]["status"] == "declined"
        assert by_email[no_email]["queue_position"] is None

        before = len(_messages_to(mailer, yes_email))
        resent = client.post(
            f"/api/theme-sessions/{season_id}/invites/{by_email[yes_email]['id']}/send",
            headers=dashboard_headers,
            json={},
        )
        assert resent.status_code == 400, resent.text
        assert len(_messages_to(mailer, yes_email)) == before

        late_email = f"late-{suffix}@example.com"
        late_id, late_model = _add_influencer(name="Late Lane", email=late_email)
        assert late_model
        people.append(late_id)
        caught_up = _add_to_season(client, dashboard_headers, season_id, late_model)
        assert len(_messages_to(mailer, late_email)) == 1
        late = next(row for row in caught_up["invites"] if row["email"] == late_email)
        assert late["status"] == "invited"
        assert late["email_sent"] is True
        late_yes = _open(client, _link(_messages_to(mailer, late_email)[0].text, "accept"))
        assert late_yes.status_code == 200, late_yes.text
        assert "number 2" in late_yes.text

        removed = client.delete(
            f"/api/theme-sessions/{season_id}/invites/{by_email[yes_email]['id']}",
            headers=dashboard_headers,
        )
        assert removed.status_code == 200, removed.text
        left = {row["email"]: row for row in removed.json()["invites"]}
        assert yes_email not in left
        assert left[late_email]["queue_position"] == 1
        assert yes_model in {row["model_id"] for row in removed.json()["available"]}

        renamed_id = f"invren_{suffix}"
        seasons.append(renamed_id)
        renamed = client.put(
            f"/api/theme-sessions/{season_id}",
            headers=dashboard_headers,
            json={
                "id": renamed_id,
                "label": "Summer & Sun",
                "acronym": next(
                    session["acronym"]
                    for session in _sessions(client)
                    if session["id"] == season_id
                ),
            },
        )
        assert renamed.status_code == 200, renamed.text
        moved = client.get(f"/api/theme-sessions/{renamed_id}/invites", headers=dashboard_headers)
        assert moved.status_code == 200, moved.text
        moved_late = next(row for row in moved.json()["invites"] if row["email"] == late_email)
        assert moved_late["queue_position"] == 1
        missing = client.get(f"/api/theme-sessions/{season_id}/invites", headers=dashboard_headers)
        assert missing.status_code == 404
    finally:
        set_mailer_for_tests(None)
        _cleanup(people=people, seasons=seasons, models=[catalog_only])


def test_failed_invite_email_can_be_retried(
    client: TestClient,
    dashboard_headers: dict[str, str],
):
    suffix = uuid.uuid4().hex[:8]
    email = f"retry-{suffix}@example.com"
    person, model_id = _add_influencer(name="Retry Rae", email=email)
    assert model_id
    set_mailer_for_tests(FailingMailer())
    seasons: list[str] = []
    try:
        season_id = _create_season(client, dashboard_headers, "Retry Season")
        seasons.append(season_id)
        added = _add_to_season(client, dashboard_headers, season_id, model_id)
        row = next(item for item in added["invites"] if item["email"] == email)
        assert row["status"] == "invited"
        assert row["email_sent"] is False

        mailer = RecordingMailer()
        set_mailer_for_tests(mailer)
        retried = client.post(
            f"/api/theme-sessions/{season_id}/invites/{row['id']}/send",
            headers=dashboard_headers,
            json={},
        )
        assert retried.status_code == 200, retried.text
        assert len(_messages_to(mailer, email)) == 1
        sent = next(item for item in retried.json()["invites"] if item["email"] == email)
        assert sent["email_sent"] is True

        opened = _open(client, _link(_messages_to(mailer, email)[0].text, "accept"))
        assert opened.status_code == 200, opened.text
        assert "number" in opened.text
    finally:
        set_mailer_for_tests(None)
        _cleanup(people=[person], seasons=seasons)


def test_bad_invite_link_and_default_season(
    client: TestClient,
    dashboard_headers: dict[str, str],
):
    missing = client.get("/api/season-invites/respond?token=not-a-real-token&decision=accept")
    assert missing.status_code == 404
    blocked = client.post(
        "/api/theme-sessions/default/invites",
        headers=dashboard_headers,
        json={"model_id": "default-is-not-a-roster"},
    )
    assert blocked.status_code == 400
