"""Independent Vercel Cron watchdog for the five-minute QStash reconciler."""

import hmac
import json
import logging
import os
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from redis_store import RedisUnavailable, UpstashRedis  # noqa: E402
from incident_alerts import monitor_heartbeat  # noqa: E402

logger = logging.getLogger("fitbot.monitor")


def _respond(handler, code, data):
    body = json.dumps(data).encode("utf-8")
    handler.send_response(code)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(body)


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        expected = os.environ.get("CRON_SECRET")
        provided = self.headers.get("Authorization", "")
        if not expected or not hmac.compare_digest(provided, f"Bearer {expected}"):
            return _respond(self, 401, {"error": "Unauthorized"})
        if os.environ.get("VERCEL_ENV") != "production":
            return _respond(self, 403, {"error": "Production only"})
        try:
            state = monitor_heartbeat(UpstashRedis(), datetime.now(timezone.utc))
            return _respond(self, 200, {"status": state})
        except RedisUnavailable:
            logger.exception("Independent incident watchdog could not reach Redis")
            return _respond(self, 503, {"error": "Monitor unavailable"})
