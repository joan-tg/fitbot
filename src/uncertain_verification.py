"""Bounded, read-only AimHarder check for recently uncertain bookings."""

import logging
import os
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from client import AimHarderClient
from api.sync import _resolve_exact_class

logger = logging.getLogger("fitbot.uncertain_verification")
MAX_CHECKS_PER_RUN = 1
CHECK_DELAY = timedelta(minutes=2)
MAX_INCIDENT_AGE = timedelta(hours=24)


def verify_uncertain_bookings(
    redis, records, config, now, dry_run=False, client_factory=None
):
    """Never sends bookings or retries ambiguous outcomes; checks at most once."""
    counts = {"checked": 0, "confirmed": 0, "inconclusive": 0}
    if dry_run or os.environ.get("VERCEL_ENV") != "production":
        return counts
    client_factory = client_factory or AimHarderClient
    tz = ZoneInfo(config.get("timezone", "Europe/Madrid"))
    candidates = []
    for record in records:
        if record.get("nova_one_off") is True:
            continue
        if record.get("status") != "outcome_unconfirmed":
            continue
        if record.get("person_id") not in config.get("members", {}):
            continue
        try:
            updated = datetime.fromisoformat(record["updated_at"])
            class_day = date.fromisoformat(record["date"])
            if updated.tzinfo is None or not (
                CHECK_DELAY <= now - updated <= MAX_INCIDENT_AGE
            ):
                continue
            if class_day < now.astimezone(tz).date():
                continue
        except (KeyError, TypeError, ValueError):
            continue
        candidates.append((updated, record))

    for _, record in sorted(candidates, key=lambda item: item[0]):
        if counts["checked"] >= MAX_CHECKS_PER_RUN:
            break
        member = config["members"][record["person_id"]]
        credentials = member.get("aimharder_credentials", {})
        email = os.environ.get(credentials.get("email_env") or "")
        password = os.environ.get(credentials.get("password_env") or "")
        if not email or not password:
            continue
        # An atomic one-time claim protects the free tiers against repeat queries.
        if not redis.claim_uncertain_verification(record["id"]):
            continue
        counts["checked"] += 1
        try:
            client = client_factory(
                email=email,
                password=password,
                box_id=int(config["box_id"]),
                box_name=config["box_name"],
                proxy=os.environ.get("PROXY") or None,
            )
            day = datetime.combine(
                date.fromisoformat(record["date"]), datetime.min.time(), tzinfo=tz
            )
            classes = client.get_classes(day, config.get("family_id"))
            selected = _resolve_exact_class(classes, record["time"], record["name"])
            if selected.get("bookState") == 1:
                updated = redis.update_booking_status(
                    record["id"],
                    "already_booked",
                    expected_statuses=["outcome_unconfirmed"],
                    metadata={"error_code": None},
                )
                if updated is not None:
                    counts["confirmed"] += 1
                    continue
        except Exception:
            logger.exception(
                "Uncertain booking verification was inconclusive: %s", record.get("id")
            )
        counts["inconclusive"] += 1
    return counts
