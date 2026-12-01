"""Only persistent booking incidents generate idempotent email notifications."""

import io
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from incident_alerts import (  # noqa: E402
    _send_email,
    monitor_heartbeat,
    send_booking_incidents,
)
from api import reconcile  # noqa: E402

NOW = datetime(2026, 11, 29, 9, 0, tzinfo=timezone.utc)


class FakeRedis:
    def __init__(self, heartbeat=None):
        self.alerts = set()
        self.heartbeat = heartbeat

    def claim_alert(self, key):
        if key in self.alerts:
            return False
        self.alerts.add(key)
        return True

    def mark_alert_sent(self, key):
        pass

    def release_alert(self, key):
        self.alerts.discard(key)

    def last_reconciliation(self):
        return self.heartbeat


def setup_email(monkeypatch):
    monkeypatch.setenv("VERCEL_ENV", "production")
    monkeypatch.setenv("BREVO_API_KEY", "test-api-key")
    monkeypatch.setenv("FITBOT_ALERT_FROM", "alerts@example.com")
    monkeypatch.setenv("FITBOT_ALERT_TO", "owner@example.com")


def test_brevo_transactional_email_payload(monkeypatch):
    setup_email(monkeypatch)
    calls = []

    class Response:
        def raise_for_status(self):
            pass

    def fake_post(url, **kwargs):
        calls.append((url, kwargs))
        return Response()

    monkeypatch.setattr("incident_alerts.requests.post", fake_post)
    _send_email("booking:example:booking_failed", "[FitBot] Prueba", "Solo incidencia")

    assert len(calls) == 1
    url, kwargs = calls[0]
    assert url == "https://api.brevo.com/v3/smtp/email"
    assert kwargs["headers"]["api-key"] == "test-api-key"
    assert "Authorization" not in kwargs["headers"]
    assert kwargs["json"] == {
        "sender": {"name": "FitBot", "email": "alerts@example.com"},
        "to": [{"email": "owner@example.com"}],
        "subject": "[FitBot] Prueba",
        "textContent": "Solo incidencia",
    }
    assert kwargs["timeout"] == 8


def record(status, booking_id="a" * 32, opening=None):
    return {
        "id": booking_id,
        "status": status,
        "person_id": "person_1",
        "date": "2026-12-02",
        "time": "10:00",
        "name": "CrossFit",
        "opens_at": (opening or NOW - timedelta(minutes=30)).isoformat(),
        "updated_at": NOW.isoformat(),
    }


def test_only_incidents_send_once(monkeypatch):
    setup_email(monkeypatch)
    messages = []
    monkeypatch.setattr(
        "incident_alerts._send_email",
        lambda key, subject, body: messages.append((key, subject, body)),
    )
    redis = FakeRedis()
    bookings = [record("booking_confirmed"), record("booking_failed", "b" * 32)]
    assert send_booking_incidents(redis, bookings, NOW) == 1
    assert send_booking_incidents(redis, bookings, NOW) == 0
    assert len(messages) == 1
    assert "Joan" in messages[0][1]
    assert "CrossFit" in messages[0][2]


def test_dry_run_preview_and_missing_email_never_send(monkeypatch):
    setup_email(monkeypatch)
    monkeypatch.setattr(
        "incident_alerts._send_email", lambda *args: pytest.fail("must not send")
    )
    assert (
        send_booking_incidents(
            FakeRedis(), [record("booking_failed")], NOW, dry_run=True
        )
        == 0
    )
    monkeypatch.setenv("VERCEL_ENV", "preview")
    assert send_booking_incidents(FakeRedis(), [record("booking_failed")], NOW) == 0
    monkeypatch.setenv("VERCEL_ENV", "production")
    monkeypatch.delenv("BREVO_API_KEY")
    assert send_booking_incidents(FakeRedis(), [record("booking_failed")], NOW) == 0


def test_temporary_schedule_failure_waits_before_alert(monkeypatch):
    setup_email(monkeypatch)
    sent = []
    monkeypatch.setattr("incident_alerts._send_email", lambda *args: sent.append(args))
    redis = FakeRedis()
    bookings = [record("schedule_failed", opening=NOW + timedelta(days=8))]
    assert send_booking_incidents(redis, bookings, NOW) == 0
    assert sent == []


@pytest.mark.parametrize(
    "status", ["pending_schedule", "scheduling", "schedule_failed"]
)
def test_imminent_unpublished_booking_alerts_once_without_aimharder(
    monkeypatch, status
):
    setup_email(monkeypatch)
    sent = []
    monkeypatch.setattr("incident_alerts._send_email", lambda *args: sent.append(args))
    redis = FakeRedis()
    pending = record(status, opening=NOW + timedelta(minutes=9))
    pending["updated_at"] = (NOW - timedelta(minutes=4)).isoformat()

    assert send_booking_incidents(redis, [pending], NOW) == 1
    assert send_booking_incidents(redis, [pending], NOW) == 0
    assert len(sent) == 1
    assert sent[0][0].endswith(":preopening_risk")
    assert "Riesgo antes de la apertura" in sent[0][1]
    assert "QStash" in sent[0][2]


def test_preopening_warning_avoids_false_alarms_and_old_records(monkeypatch):
    setup_email(monkeypatch)
    monkeypatch.setattr(
        "incident_alerts._send_email",
        lambda *args: pytest.fail("No imminent unresolved publication"),
    )
    redis = FakeRedis()
    far = record("schedule_failed", opening=NOW + timedelta(hours=2))
    far["updated_at"] = (NOW - timedelta(minutes=5)).isoformat()
    recent = record("scheduling", opening=NOW + timedelta(minutes=5))
    recent["updated_at"] = (NOW - timedelta(seconds=30)).isoformat()
    already_open = record("pending_schedule", opening=NOW - timedelta(minutes=1))
    already_open["updated_at"] = (NOW - timedelta(minutes=5)).isoformat()
    confirmed = record("scheduled", opening=NOW + timedelta(minutes=5))
    confirmed["updated_at"] = (NOW - timedelta(minutes=5)).isoformat()
    assert (
        send_booking_incidents(redis, [far, recent, already_open, confirmed], NOW) == 0
    )


def test_historical_incident_never_triggers_old_email(monkeypatch):
    setup_email(monkeypatch)
    monkeypatch.setattr(
        "incident_alerts._send_email", lambda *args: pytest.fail("historical incident")
    )
    old = record("booking_failed")
    old["updated_at"] = (NOW - timedelta(days=5)).isoformat()
    assert send_booking_incidents(FakeRedis(), [old], NOW) == 0


def test_uncertain_incident_waits_for_one_time_status_check(monkeypatch):
    setup_email(monkeypatch)
    monkeypatch.setattr(
        "incident_alerts._send_email", lambda *args: pytest.fail("alert too early")
    )
    recent = record("outcome_unconfirmed")
    recent["updated_at"] = (NOW - timedelta(minutes=1)).isoformat()
    assert send_booking_incidents(FakeRedis(), [recent], NOW) == 0


def test_failed_delivery_releases_alert_for_retry(monkeypatch):
    setup_email(monkeypatch)
    redis = FakeRedis()

    def fail(*args):
        raise requests.Timeout("test")

    monkeypatch.setattr("incident_alerts._send_email", fail)
    assert send_booking_incidents(redis, [record("booking_missed")], NOW) == 0
    assert not redis.alerts


def test_stopped_reconciliation_alerted_once_per_outage(monkeypatch):
    setup_email(monkeypatch)
    sent = []
    monkeypatch.setattr("incident_alerts._send_email", lambda *args: sent.append(args))
    redis = FakeRedis(NOW - timedelta(hours=1))
    assert monitor_heartbeat(redis, NOW) == "notified"
    assert monitor_heartbeat(redis, NOW + timedelta(minutes=5)) == "already_notified"
    assert len(sent) == 1
    redis.heartbeat = NOW + timedelta(minutes=10)
    assert monitor_heartbeat(redis, NOW + timedelta(minutes=11)) == "healthy"
    assert monitor_heartbeat(redis, NOW + timedelta(hours=1)) == "notified"
    assert len(sent) == 2


def test_missing_reconciliation_heartbeat_is_an_incident(monkeypatch):
    setup_email(monkeypatch)
    sent = []
    monkeypatch.setattr("incident_alerts._send_email", lambda *args: sent.append(args))
    redis = FakeRedis()
    assert monitor_heartbeat(redis, NOW) == "notified"
    assert monitor_heartbeat(redis, NOW + timedelta(hours=1)) == "already_notified"
    assert len(sent) == 1


class FakeHandler:
    def __init__(self, token):
        self.headers = {"Authorization": "Bearer " + token}
        self.wfile = io.BytesIO()
        self.code = None

    def send_response(self, code):
        self.code = code

    def send_header(self, *_):
        pass

    def end_headers(self):
        pass


def test_watchdog_requires_cron_secret_and_production(monkeypatch):
    monkeypatch.setenv("CRON_SECRET", "cron-secret")
    monkeypatch.setenv("VERCEL_ENV", "production")
    request = FakeHandler("wrong")
    reconcile.handler.do_GET(request)
    assert request.code == 401
    monkeypatch.setenv("VERCEL_ENV", "preview")
    request = FakeHandler("cron-secret")
    reconcile.handler.do_GET(request)
    assert request.code == 403
