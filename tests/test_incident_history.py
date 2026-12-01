"""Incident timeline persists only bounded, non-sensitive data in Redis."""

import json

from redis_store import UpstashRedis


class FakeRedis(UpstashRedis):
    def __init__(self):
        self.commands = []

    def _command(self, command):
        self.commands.append(command)
        if command[0] == "LRANGE":
            return [
                json.dumps(
                    {"kind": "watchdog", "status": "qstash_reconciliation_stopped"}
                )
            ]
        return 1


def test_incident_history_is_bounded_and_does_not_store_credentials():
    store = FakeRedis()
    store.record_incident_event(
        "booking",
        "booking_failed",
        booking_id="a" * 32,
        person_id="person_1",
        name="Metcon",
        password="must-not-be-saved",
    )
    command = store.commands[0]
    assert command[0] == "EVAL"
    assert command[5] == store.INCIDENT_EVENTS_MAX_ITEMS - 1
    assert command[6] == store.RESULTS_TTL_SECONDS
    event = json.loads(command[4])
    assert event["name"] == "Metcon"
    assert "password" not in event
    assert store.list_incident_events(50)[0]["kind"] == "watchdog"


def test_reject_unknown_incident_type():
    store = FakeRedis()
    try:
        store.record_incident_event("unknown", "failed")
    except ValueError:
        pass
    else:
        raise AssertionError("Unsupported incident kind accepted")
