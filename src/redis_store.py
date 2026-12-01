"""Atomic idempotency locks and compact booking history in Upstash Redis."""

import hashlib
import json
import os
import re
import uuid
from datetime import datetime, timezone

import requests


class RedisUnavailable(RuntimeError):
    pass


class BookingSlotConflict(ValueError):
    """A person already has an active booking in the same timeslot."""


class UpstashRedis:
    MONITOR_HEARTBEAT_KEY = "fitbot:monitor:reconcile_heartbeat"
    INCIDENT_EVENTS_KEY = "fitbot:monitor:incident_events"
    INCIDENT_EVENTS_MAX_ITEMS = 100
    UNCERTAIN_VERIFICATION_PREFIX = "fitbot:verify:uncertain:"
    ALERT_PREFIX = "fitbot:monitor:alert:"
    ALERT_TTL_SECONDS = 90 * 24 * 60 * 60
    RESULTS_KEY = "fitbot:booking_results"
    RESULTS_TTL_SECONDS = 90 * 24 * 60 * 60
    RESULTS_MAX_ITEMS = 100

    BOOKINGS_INDEX_KEY = "fitbot:bookings:index"
    BOOKINGS_TTL_SECONDS = 90 * 24 * 60 * 60
    BOOKINGS_MAX_ITEMS = 500
    BOOKING_ID_PATTERN = re.compile(r"^[a-f0-9]{32}$")
    BOOKING_REQUIRED_FIELDS = (
        "id",
        "person_id",
        "date",
        "time",
        "name",
        "activity_type",
        "opens_at",
        "status",
        "created_at",
    )
    BOOKING_METADATA_FIELDS = {
        "message_id",
        "scheduled_at",
        "cancelled_at",
        "replaced_at",
        "missed_at",
        "replacement_key_hash",
        "error_code",
    }

    def mark_reconciliation_alive(self, now):
        """Heartbeat for an independent daily watchdog, never a booking state."""
        self._command(
            ["SET", self.MONITOR_HEARTBEAT_KEY, now.isoformat(), "EX", 48 * 3600]
        )

    def last_reconciliation(self):
        raw = self._command(["GET", self.MONITOR_HEARTBEAT_KEY])
        if not isinstance(raw, str):
            return None
        try:
            value = datetime.fromisoformat(raw)
        except ValueError:
            return None
        return value if value.tzinfo else None

    def record_incident_event(self, kind, status, **details):
        """Keep a bounded, non-sensitive history of delivered incident alerts."""
        if kind not in ("booking", "watchdog"):
            raise ValueError("Unknown incident kind")
        event = {
            "kind": kind,
            "status": str(status)[:80],
            "recorded_at": datetime.now(timezone.utc).isoformat(),
        }
        for field in ("booking_id", "person_id", "date", "time", "name", "error_code"):
            if field in details and details[field] is not None:
                event[field] = str(details[field])[:120]
        return self._command(
            [
                "EVAL",
                "redis.call('LPUSH',KEYS[1],ARGV[1]); "
                "redis.call('LTRIM',KEYS[1],0,ARGV[2]); "
                "redis.call('EXPIRE',KEYS[1],ARGV[3]); return 1",
                1,
                self.INCIDENT_EVENTS_KEY,
                json.dumps(event, ensure_ascii=False, separators=(",", ":")),
                self.INCIDENT_EVENTS_MAX_ITEMS - 1,
                self.RESULTS_TTL_SECONDS,
            ]
        )

    def list_incident_events(self, limit=50):
        count = max(1, min(int(limit), self.INCIDENT_EVENTS_MAX_ITEMS))
        values = self._command(["LRANGE", self.INCIDENT_EVENTS_KEY, 0, count - 1]) or []
        try:
            return [json.loads(value) for value in values]
        except (TypeError, json.JSONDecodeError) as error:
            raise RedisUnavailable("Stored incident history is invalid") from error

    def claim_uncertain_verification(self, booking_id):
        """Allow just one remote status check per booking, even across cron runs."""
        key = (
            self.UNCERTAIN_VERIFICATION_PREFIX
            + self.booking_record_key(booking_id).rsplit(":", 1)[-1]
        )
        return (
            self._command(
                ["SET", key, "checked", "EX", self.BOOKINGS_TTL_SECONDS, "NX"]
            )
            == "OK"
        )

    def claim_alert(self, alert_id):
        """Acquire an at-most-one-active-sender lease for one incident."""
        key = self.ALERT_PREFIX + hashlib.sha256(alert_id.encode()).hexdigest()
        return self._command(["SET", key, "sending", "EX", 600, "NX"]) == "OK"

    def mark_alert_sent(self, alert_id):
        key = self.ALERT_PREFIX + hashlib.sha256(alert_id.encode()).hexdigest()
        self._command(["SET", key, "sent", "EX", self.ALERT_TTL_SECONDS])

    def release_alert(self, alert_id):
        key = self.ALERT_PREFIX + hashlib.sha256(alert_id.encode()).hexdigest()
        self._command(
            [
                "EVAL",
                "if redis.call('GET',KEYS[1]) == 'sending' then "
                "return redis.call('DEL',KEYS[1]) end return 0",
                1,
                key,
            ]
        )

    @classmethod
    def booking_record_key(cls, booking_id):
        """Return the Redis key for a generated booking ID."""
        if not isinstance(booking_id, str) or not cls.BOOKING_ID_PATTERN.fullmatch(
            booking_id
        ):
            raise ValueError("Invalid booking ID")
        return f"fitbot:bookings:{booking_id}"

    def create_booking(self, record):
        """Atomically persist a booking and add its ID to the bounded index."""
        if not isinstance(record, dict):
            raise ValueError("Booking record must be an object")
        missing = [
            field for field in self.BOOKING_REQUIRED_FIELDS if not record.get(field)
        ]
        if missing:
            raise ValueError(f"Booking record is missing: {', '.join(missing)}")
        if record["person_id"] not in ("person_1", "person_2"):
            raise ValueError("Invalid person_id")
        if record["activity_type"] not in ("class", "open_box"):
            raise ValueError("Invalid activity_type")
        key = self.booking_record_key(record["id"])
        try:
            created_at = datetime.fromisoformat(record["created_at"])
            if created_at.tzinfo is None:
                raise ValueError("created_at must include a timezone")
            score = created_at.timestamp()
            datetime.fromisoformat(record["date"] + "T" + record["time"])
        except (TypeError, ValueError) as error:
            raise ValueError("Booking record has an invalid date/time") from error

        script = (
            "if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end; "
            "redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3]); "
            "redis.call('ZADD', KEYS[2], ARGV[2], ARGV[4]); "
            "redis.call('ZREMRANGEBYRANK', KEYS[2], 0, -"
            + str(self.BOOKINGS_MAX_ITEMS + 1)
            + "); "
            "redis.call('EXPIRE', KEYS[2], ARGV[3]); "
            "return 1"
        )
        result = self._command(
            [
                "EVAL",
                script,
                2,
                key,
                self.BOOKINGS_INDEX_KEY,
                json.dumps(record, ensure_ascii=False, separators=(",", ":")),
                score,
                self.BOOKINGS_TTL_SECONDS,
                record["id"],
            ]
        )
        return result == 1

    def create_booking_idempotent(self, record, idempotency_key):
        """Create once per client key; reject reuse with a different booking."""
        if not isinstance(idempotency_key, str) or not re.fullmatch(
            r"[A-Za-z0-9._:-]{16,128}", idempotency_key
        ):
            raise ValueError("Invalid Idempotency-Key")

        fingerprint_source = {
            "person_id": record.get("person_id"),
            "date": record.get("date"),
            "time": record.get("time"),
            "name": record.get("name"),
        }
        fingerprint = hashlib.sha256(
            json.dumps(fingerprint_source, sort_keys=True).encode("utf-8")
        ).hexdigest()
        request_key = (
            "fitbot:booking_requests:"
            + hashlib.sha256(idempotency_key.encode("utf-8")).hexdigest()
        )
        booking_key = self.booking_record_key(record.get("id"))
        created_at = datetime.fromisoformat(record["created_at"])
        if created_at.tzinfo is None:
            raise ValueError("created_at must include a timezone")

        request_record = json.dumps(
            {"booking_id": record["id"], "fingerprint": fingerprint},
            separators=(",", ":"),
        )
        script = (
            "local existing = redis.call('GET', KEYS[3]); "
            "if existing then return {0, existing} end; "
            "local ids = redis.call('ZRANGE', KEYS[2], 0, -1); "
            "for _, id in ipairs(ids) do "
            "local raw = redis.call('GET', 'fitbot:bookings:' .. id); "
            "if raw then "
            "local b = cjson.decode(raw); "
            "if b.person_id == ARGV[6] and b.date == ARGV[7] "
            "and b.time == ARGV[8] "
            "and b.status ~= 'cancelled' and b.status ~= 'replaced' "
            "and b.status ~= 'booking_missed' and b.status ~= 'booking_failed' "
            "and b.status ~= 'class_not_found' and b.status ~= 'incorrect_credentials' "
            "then return {-2, id} end end end; "
            "if redis.call('EXISTS', KEYS[1]) == 1 then return {-1, ''} end; "
            "redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[4]); "
            "redis.call('ZADD', KEYS[2], ARGV[2], ARGV[5]); "
            "redis.call('ZREMRANGEBYRANK', KEYS[2], 0, -"
            + str(self.BOOKINGS_MAX_ITEMS + 1)
            + "); "
            "redis.call('EXPIRE', KEYS[2], ARGV[4]); "
            "redis.call('SET', KEYS[3], ARGV[3], 'EX', ARGV[4]); "
            "return {1, ARGV[3]}"
        )
        result = self._command(
            [
                "EVAL",
                script,
                3,
                booking_key,
                self.BOOKINGS_INDEX_KEY,
                request_key,
                json.dumps(record, ensure_ascii=False, separators=(",", ":")),
                created_at.timestamp(),
                request_record,
                self.BOOKINGS_TTL_SECONDS,
                record["id"],
                record["person_id"],
                record["date"],
                record["time"],
            ]
        )
        if not isinstance(result, list) or len(result) != 2:
            raise RedisUnavailable("Unexpected idempotent booking response")
        if result[0] == -2:
            raise BookingSlotConflict(
                "Ya existe una reserva para esta persona en la misma fecha y hora. "
                "Cancela o edita primero la programación existente."
            )
        if result[0] == -1:
            raise RedisUnavailable("Booking ID collision")
        try:
            stored_request = json.loads(result[1])
        except (TypeError, json.JSONDecodeError) as error:
            raise RedisUnavailable("Stored idempotency record is invalid") from error
        if stored_request.get("fingerprint") != fingerprint:
            raise ValueError("Idempotency-Key was already used for a different booking")
        return result[0] == 1, stored_request["booking_id"]

    def get_booking(self, booking_id):
        """Fetch one booking record by its opaque ID."""
        value = self._command(["GET", self.booking_record_key(booking_id)])
        if value is None:
            return None
        try:
            record = json.loads(value)
        except (TypeError, json.JSONDecodeError) as error:
            raise RedisUnavailable("Stored booking record is invalid") from error
        if not isinstance(record, dict):
            raise RedisUnavailable("Stored booking record is invalid")
        return record

    def update_booking_status(
        self, booking_id, status, expected_statuses=None, metadata=None
    ):
        """Atomically change status, optionally requiring an allowed prior state."""
        if not isinstance(status, str) or not status:
            raise ValueError("Booking status must be a non-empty string")
        metadata = metadata or {}
        if not isinstance(metadata, dict) or not set(metadata).issubset(
            self.BOOKING_METADATA_FIELDS
        ):
            raise ValueError("Invalid booking metadata")
        expected_statuses = expected_statuses or []
        if not isinstance(expected_statuses, (list, tuple)) or any(
            not isinstance(item, str) for item in expected_statuses
        ):
            raise ValueError("expected_statuses must be a list of strings")
        script = (
            "local raw = redis.call('GET', KEYS[1]); "
            "if not raw then return {0, 'not_found'} end; "
            "local booking = cjson.decode(raw); "
            "local expected = cjson.decode(ARGV[3]); "
            "if #expected > 0 then local matched = false; "
            "for _, value in ipairs(expected) do "
            "if booking.status == value then matched = true end end; "
            "if not matched then return {0, 'status_conflict'} end end; "
            "booking.status = ARGV[1]; booking.updated_at = ARGV[2]; "
            "local metadata = cjson.decode(ARGV[4]); "
            "for key, value in pairs(metadata) do if value == cjson.null then booking[key] = nil else booking[key] = value end end; "
            "local ttl = redis.call('TTL', KEYS[1]); "
            "if ttl > 0 then "
            "redis.call('SET', KEYS[1], cjson.encode(booking), 'EX', ttl) "
            "else redis.call('SET', KEYS[1], cjson.encode(booking), 'KEEPTTL') end; "
            "return {1, cjson.encode(booking)}"
        )
        result = self._command(
            [
                "EVAL",
                script,
                1,
                self.booking_record_key(booking_id),
                status,
                datetime.now(timezone.utc).isoformat(),
                json.dumps(list(expected_statuses)),
                json.dumps(metadata, ensure_ascii=False, separators=(",", ":")),
            ]
        )
        if not isinstance(result, list) or len(result) != 2:
            raise RedisUnavailable("Unexpected booking update response")
        if result[0] == 0:
            if result[1] == "not_found":
                raise KeyError("Booking not found")
            return None
        try:
            return json.loads(result[1])
        except (TypeError, json.JSONDecodeError) as error:
            raise RedisUnavailable("Updated booking record is invalid") from error

    def list_bookings(self, limit=100):
        """Return recent booking records, newest created first."""
        count = max(1, min(int(limit), self.BOOKINGS_MAX_ITEMS))
        booking_ids = (
            self._command(["ZREVRANGE", self.BOOKINGS_INDEX_KEY, 0, count - 1]) or []
        )
        if not booking_ids:
            return []
        keys = [self.booking_record_key(booking_id) for booking_id in booking_ids]
        values = self._command(["MGET", *keys]) or []
        records = []
        for value in values:
            if value is None:
                continue
            try:
                record = json.loads(value)
            except (TypeError, json.JSONDecodeError) as error:
                raise RedisUnavailable("Stored booking record is invalid") from error
            if not isinstance(record, dict):
                raise RedisUnavailable("Stored booking record is invalid")
            records.append(record)
        return records

    def __init__(self, url=None, token=None, session=None):
        self.url = (url or os.environ.get("UPSTASH_REDIS_REST_URL", "")).rstrip("/")
        self.token = token or os.environ.get("UPSTASH_REDIS_REST_TOKEN")
        self.session = session or requests
        if not self.url or not self.token:
            raise RedisUnavailable("Upstash Redis credentials are not configured")

    def _command(self, command):
        try:
            response = self.session.post(
                self.url,
                json=command,
                headers={"Authorization": f"Bearer {self.token}"},
                timeout=8,
            )
            response.raise_for_status()
            payload = response.json()
            if "error" in payload:
                raise RedisUnavailable("Upstash Redis command failed")
            return payload.get("result")
        except (requests.RequestException, ValueError, TypeError) as error:
            raise RedisUnavailable("Could not execute Redis command") from error

    @staticmethod
    def booking_key(booking, dry_run=False):
        identity_fields = ("date", "time", "name")
        identity = "|".join(
            ([str(booking["person_id"])] if booking.get("person_id") else [])
            + [str(booking[field]) for field in identity_fields]
        ).casefold()
        digest = hashlib.sha256(identity.encode("utf-8")).hexdigest()
        namespace = "fitbot:dryrun" if dry_run else "fitbot:booking"
        return f"{namespace}:{digest}"

    def acquire(self, booking, dry_run=False, ttl_seconds=300):
        """Acquire a booking lock and return its unique owner token, or None."""
        token = uuid.uuid4().hex
        key = self.booking_key(booking, dry_run=dry_run)
        result = self._command(["SET", key, token, "NX", "EX", int(ttl_seconds)])
        return token if result == "OK" else None

    def complete(self, booking, token, status, dry_run=False, ttl_seconds=60):
        """Replace an owned processing lock with a terminal state atomically."""
        script = (
            "if redis.call('GET', KEYS[1]) == ARGV[1] then "
            "redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]); "
            "return 1 else return 0 end"
        )
        result = self._command(
            [
                "EVAL",
                script,
                1,
                self.booking_key(booking, dry_run),
                token,
                str(status),
                int(ttl_seconds),
            ]
        )
        return result == 1

    def release(self, booking, token, dry_run=False):
        """Delete a lock only if it is still owned by this invocation."""
        script = (
            "if redis.call('GET', KEYS[1]) == ARGV[1] then "
            "return redis.call('DEL', KEYS[1]) else return 0 end"
        )
        result = self._command(
            ["EVAL", script, 1, self.booking_key(booking, dry_run), token]
        )
        return result == 1

    def record_booking_result(self, record):
        """Store a bounded, non-sensitive history record for later inspection."""
        item = dict(record)
        item["recorded_at"] = datetime.now(timezone.utc).isoformat()
        script = (
            "redis.call('LPUSH', KEYS[1], ARGV[1]); "
            "redis.call('LTRIM', KEYS[1], 0, ARGV[2]); "
            "redis.call('EXPIRE', KEYS[1], ARGV[3]); "
            "return redis.call('LLEN', KEYS[1])"
        )
        return self._command(
            [
                "EVAL",
                script,
                1,
                self.RESULTS_KEY,
                json.dumps(item, ensure_ascii=False, separators=(",", ":")),
                self.RESULTS_MAX_ITEMS - 1,
                self.RESULTS_TTL_SECONDS,
            ]
        )

    def delete_confirmed_booking_results(self, recorded_at):
        """Delete only exact, live-confirmed history entries selected by timestamp."""
        if (
            not isinstance(recorded_at, (list, tuple))
            or not 1 <= len(recorded_at) <= 10
            or any(not isinstance(value, str) or not value for value in recorded_at)
        ):
            raise ValueError("recorded_at must contain between 1 and 10 timestamps")

        script = (
            "local targets = cjson.decode(ARGV[1]); "
            "local items = redis.call('LRANGE', KEYS[1], 0, -1); "
            "local removed = 0; "
            "for _, raw in ipairs(items) do "
            "local ok, item = pcall(cjson.decode, raw); "
            "if ok and item.status == 'booking_confirmed' "
            "and item.dry_run == false then "
            "for _, timestamp in ipairs(targets) do "
            "if item.recorded_at == timestamp then "
            "removed = removed + redis.call('LREM', KEYS[1], 1, raw); "
            "break; end; end; end; end; "
            "return removed"
        )
        return self._command(
            [
                "EVAL",
                script,
                1,
                self.RESULTS_KEY,
                json.dumps(list(recorded_at), separators=(",", ":")),
            ]
        )

    def list_booking_results(self, limit=50):
        """Return the newest stored booking results, newest first."""
        count = max(1, min(int(limit), self.RESULTS_MAX_ITEMS))
        values = self._command(["LRANGE", self.RESULTS_KEY, 0, count - 1]) or []
        try:
            return [json.loads(value) for value in values]
        except (TypeError, json.JSONDecodeError) as error:
            raise RedisUnavailable("Stored booking history is invalid") from error

    @staticmethod
    def integration_result_key(probe_id, step):
        safe_id = re.sub(r"[^\w-]", "", str(probe_id))
        if not safe_id or step not in ("first", "second"):
            raise ValueError("Invalid integration probe identifier")
        return f"fitbot:integration:{safe_id}:{step}"

    def record_integration_result(self, probe_id, step, result, ttl_seconds=3600):
        key = self.integration_result_key(probe_id, step)
        self._command(["SET", key, str(result), "EX", int(ttl_seconds)])
