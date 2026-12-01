"""Regression tests for the narrowly scoped Nova booking."""

from unittest.mock import MagicMock, patch

import nova_one_off as nova


def booking():
    return {
        **nova.NOVA_REQUEST,
        "nova_one_off": True,
        "opens_at": "2026-12-02T12:00:00+01:00",
    }


def test_scope_rejects_other_person():
    value = booking()
    value["person_id"] = "person_2"
    assert nova.run_nova({}, value, False) == {"status": "booking_failed"}


@patch.object(nova, "_login", return_value="token")
@patch.object(nova, "_class")
@patch.object(nova.requests, "Session")
def test_already_booked_never_posts(session_factory, read_class, login):
    session = session_factory.return_value.__enter__.return_value
    read_class.return_value = {"bookState": 1}
    assert nova.run_nova({}, booking(), False)["status"] == "already_booked"
    session.post.assert_not_called()


@patch.object(nova, "_login", return_value="token")
@patch.object(nova, "_class")
@patch.object(nova.requests, "Session")
def test_posts_once_and_verifies(session_factory, read_class, login):
    session = session_factory.return_value.__enter__.return_value
    read_class.side_effect = [
        {"bookState": None, "enabled": 1},
        {"bookState": 1},
    ]
    session.post.return_value = MagicMock(status_code=200)
    assert nova.run_nova({}, booking(), False)["status"] == "booking_confirmed"
    session.post.assert_called_once()
    assert session.post.call_args.kwargs["data"]["id"] == 1464011


@patch.object(nova, "_login", return_value="token")
@patch.object(nova, "_class")
@patch.object(nova.requests, "Session")
def test_dry_run_never_posts(session_factory, read_class, login):
    session = session_factory.return_value.__enter__.return_value
    read_class.return_value = {"bookState": None, "enabled": 1}
    assert nova.run_nova({}, booking(), True)["status"] == "dry_run"
    session.post.assert_not_called()
