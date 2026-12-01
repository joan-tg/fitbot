"""Read-only reconciliation health used by the compact dashboard."""

from datetime import datetime, timedelta, timezone

from api.bookings import _monitor_health


NOW = datetime(2026, 11, 29, 19, 30, tzinfo=timezone.utc)


class FakeRedis:
    def __init__(self, heartbeat):
        self.heartbeat = heartbeat

    def last_reconciliation(self):
        return self.heartbeat


def test_recent_heartbeat_is_healthy():
    result = _monitor_health(FakeRedis(NOW - timedelta(minutes=5)), NOW)
    assert result["state"] == "healthy"
    assert result["last_reconciliation"]


def test_missing_and_stale_heartbeats_never_show_healthy():
    assert _monitor_health(FakeRedis(None), NOW) == {
        "state": "unknown",
        "last_reconciliation": None,
    }
    assert (
        _monitor_health(FakeRedis(NOW - timedelta(minutes=21)), NOW)["state"]
        == "delayed"
    )
    assert (
        _monitor_health(FakeRedis(NOW + timedelta(minutes=3)), NOW)["state"]
        == "delayed"
    )
