"""AimHarder GET sync may reuse lookups only inside one HTTP request."""

from datetime import datetime
from zoneinfo import ZoneInfo

from api.sync import _request_cached_client_factory


def test_one_login_and_one_day_lookup_per_user_inside_request():
    created = []

    class Client:
        def __init__(self, **kwargs):
            self.calls = []
            created.append(self)

        def get_classes(self, day, family_id=None):
            self.calls.append((day, family_id))
            return [{"bookState": 1, "className": "CrossFit"}]

    factory = _request_cached_client_factory(Client)
    args = dict(
        email="joan@example.invalid",
        password="test",
        box_id=1,
        box_name="box",
        proxy=None,
    )
    first = factory(**args)
    second = factory(**args)
    day = datetime(2026, 12, 1, tzinfo=ZoneInfo("Europe/Madrid"))
    assert first is second
    assert first.get_classes(day) == second.get_classes(day)
    assert len(created) == 1
    assert len(created[0].calls) == 1

    factory(**{**args, "email": "paula@example.invalid"}).get_classes(day)
    assert len(created) == 2
    assert len(created[1].calls) == 1

    # A second request starts fresh, preventing stale data across sign-ins.
    other_request = _request_cached_client_factory(Client)
    other_request(**args).get_classes(day)
    assert len(created) == 3


def test_failed_lookup_is_not_cached():
    calls = []

    class Flaky:
        def __init__(self, **kwargs):
            pass

        def get_classes(self, day, family_id=None):
            calls.append(day)
            if len(calls) == 1:
                raise RuntimeError("temporary failure")
            return []

    factory = _request_cached_client_factory(Flaky)
    client = factory(email="x", password="y", box_id=1, box_name="z", proxy=None)
    day = datetime(2026, 12, 1, tzinfo=ZoneInfo("Europe/Madrid"))
    try:
        client.get_classes(day)
    except RuntimeError:
        pass
    assert client.get_classes(day) == []
    assert len(calls) == 2
