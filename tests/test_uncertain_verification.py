"""Uncertain reservations get at most one guarded AimHarder lookup."""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from uncertain_verification import verify_uncertain_bookings

TZ = ZoneInfo("Europe/Madrid")
NOW = datetime(2026, 11, 29, 20, 0, tzinfo=TZ)


def config():
    return {
        "timezone": "Europe/Madrid",
        "box_id": 9507,
        "box_name": "studiocrossfit",
        "members": {
            "person_1": {
                "aimharder_credentials": {
                    "email_env": "AIMHARDER_PERSON_1_EMAIL",
                    "password_env": "AIMHARDER_PERSON_1_PASSWORD",
                }
            }
        },
    }


def record(booking_id="a" * 32, age_minutes=5):
    return {
        "id": booking_id,
        "person_id": "person_1",
        "status": "outcome_unconfirmed",
        "date": "2026-12-01",
        "time": "10:00",
        "name": "CrossFit",
        "updated_at": (NOW - timedelta(minutes=age_minutes)).isoformat(),
    }


class Store:
    def __init__(self):
        self.claimed = set()
        self.updates = []

    def claim_uncertain_verification(self, booking_id):
        if booking_id in self.claimed:
            return False
        self.claimed.add(booking_id)
        return True

    def update_booking_status(self, booking_id, status, **kwargs):
        self.updates.append((booking_id, status, kwargs))
        return {"id": booking_id, "status": status}


def setup(monkeypatch):
    monkeypatch.setenv("VERCEL_ENV", "production")
    monkeypatch.setenv("AIMHARDER_PERSON_1_EMAIL", "test@example.invalid")
    monkeypatch.setenv("AIMHARDER_PERSON_1_PASSWORD", "test-only")


def test_confirmed_once_and_never_books(monkeypatch):
    setup(monkeypatch)
    clients = []

    class Client:
        def __init__(self, **kwargs):
            clients.append(self)

        def get_classes(self, day, family_id):
            return [{"timeid": "1000_60", "className": "CrossFit", "bookState": 1}]

    store = Store()
    records = [record(), record("b" * 32)]
    assert verify_uncertain_bookings(
        store, records, config(), NOW, client_factory=Client
    ) == {
        "checked": 1,
        "confirmed": 1,
        "inconclusive": 0,
    }
    assert len(clients) == 1
    assert len(store.updates) == 1
    assert store.updates[0][1] == "already_booked"
    # One previously checked record is never queried again; the second can be checked.
    assert (
        verify_uncertain_bookings(store, records, config(), NOW, client_factory=Client)[
            "checked"
        ]
        == 1
    )


def test_inconclusive_is_not_retried_or_changed(monkeypatch):
    setup(monkeypatch)
    calls = []

    class Client:
        def __init__(self, **kwargs):
            pass

        def get_classes(self, day, family_id):
            calls.append(day)
            return [{"timeid": "1000_60", "className": "CrossFit", "bookState": 0}]

    store = Store()
    assert (
        verify_uncertain_bookings(
            store, [record()], config(), NOW, client_factory=Client
        )["inconclusive"]
        == 1
    )
    assert (
        verify_uncertain_bookings(
            store, [record()], config(), NOW, client_factory=Client
        )["checked"]
        == 0
    )
    assert len(calls) == 1
    assert store.updates == []


def test_skips_preview_dry_run_and_too_recent(monkeypatch):
    setup(monkeypatch)

    class NeverClient:
        def __init__(self, **kwargs):
            raise AssertionError("No calls permitted")

    store = Store()
    assert (
        verify_uncertain_bookings(
            store, [record()], config(), NOW, dry_run=True, client_factory=NeverClient
        )["checked"]
        == 0
    )
    monkeypatch.setenv("VERCEL_ENV", "preview")
    assert (
        verify_uncertain_bookings(
            store, [record()], config(), NOW, client_factory=NeverClient
        )["checked"]
        == 0
    )
    monkeypatch.setenv("VERCEL_ENV", "production")
    assert (
        verify_uncertain_bookings(
            store, [record(age_minutes=1)], config(), NOW, client_factory=NeverClient
        )["checked"]
        == 0
    )
