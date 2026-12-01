"""Incident-only email delivery, deduplicated in Redis."""

import logging
import os
from datetime import datetime, timedelta, timezone

import requests

logger = logging.getLogger("fitbot.incident_alerts")
EMAIL_URL = "https://api.brevo.com/v3/smtp/email"
MAX_ALERTS_PER_RUN = 5
PREOPEN_WARNING_MINUTES = 15
PREOPEN_STALE_MINUTES = 2
PREOPEN_STATUSES = {"pending_schedule", "scheduling", "schedule_failed"}
ALERTABLE = {
    "booking_failed": "La reserva ha fallado",
    "outcome_unconfirmed": "Resultado sin confirmar: revisar AimHarder",
    "booking_missed": "Se ha perdido la ventana de reserva",
}


def email_configured():
    return all(
        os.environ.get(name)
        for name in ("BREVO_API_KEY", "FITBOT_ALERT_FROM", "FITBOT_ALERT_TO")
    )


def _send_email(alert_id, subject, body):
    """Send through Brevo using a verified individual sender (no domain needed)."""
    response = requests.post(
        EMAIL_URL,
        headers={
            "api-key": os.environ["BREVO_API_KEY"],
            "accept": "application/json",
            "Content-Type": "application/json",
        },
        json={
            "sender": {"name": "FitBot", "email": os.environ["FITBOT_ALERT_FROM"]},
            "to": [{"email": os.environ["FITBOT_ALERT_TO"]}],
            "subject": subject,
            "textContent": body,
        },
        timeout=8,
    )
    response.raise_for_status()


def _remember_alert(redis, kind, status, **details):
    """History is best-effort and cannot turn a sent email into a retry."""
    try:
        redis.record_incident_event(kind, status, **details)
    except Exception:
        logger.exception("Could not store incident alert history")


def _opening(record):
    try:
        value = datetime.fromisoformat(record["opens_at"])
        return value if value.tzinfo else None
    except (KeyError, TypeError, ValueError):
        return None


def _eligible(record, now):
    status = record.get("status")
    if status not in ALERTABLE:
        return False
    # Never flood the mailbox with old historical incidents on first rollout.
    raw_updated = record.get("updated_at") or record.get("created_at")
    try:
        updated = datetime.fromisoformat(raw_updated)
        if updated.tzinfo is None:
            return False
    except (TypeError, ValueError):
        return False
    if not timedelta(0) <= now - updated <= timedelta(hours=24):
        return False
    # Allow the next bounded reconciliation to clarify recent uncertain outcomes
    # before warning the owner. Never delay other terminal failures.
    if status == "outcome_unconfirmed" and now - updated < timedelta(minutes=2):
        return False
    return True


def _preopening_risk(record, now):
    """Warn only for an unresolved, imminent QStash publication problem."""
    if record.get("status") not in PREOPEN_STATUSES:
        return False
    opening = _opening(record)
    if opening is None:
        return False
    remaining = opening - now
    if not timedelta(0) < remaining <= timedelta(minutes=PREOPEN_WARNING_MINUTES):
        return False
    raw_updated = record.get("updated_at") or record.get("created_at")
    try:
        updated = datetime.fromisoformat(raw_updated)
        return updated.tzinfo is not None and now - updated >= timedelta(
            minutes=PREOPEN_STALE_MINUTES
        )
    except (TypeError, ValueError):
        return False


def send_booking_incidents(redis, records, now, dry_run=False):
    """Scan terminal and persistent incidents without changing booking outcomes."""
    if (
        dry_run
        or os.environ.get("VERCEL_ENV") != "production"
        or not email_configured()
    ):
        return 0
    sent = 0
    for record in records:
        if sent >= MAX_ALERTS_PER_RUN:
            break
        risk = _preopening_risk(record, now)
        if not risk and not _eligible(record, now):
            continue
        booking_id = record.get("id")
        if not isinstance(booking_id, str):
            continue
        status = "preopening_risk" if risk else record["status"]
        alert_id = f"booking:{booking_id}:{status}"
        if not redis.claim_alert(alert_id):
            continue
        person = {"person_1": "Joan", "person_2": "Paula"}.get(
            record.get("person_id"), "Persona no identificada"
        )
        subject = (
            f"[FitBot] Riesgo antes de la apertura: {person} · {record.get('date', '?')}"
            if risk
            else f"[FitBot] Incidencia: {person} · {record.get('date', '?')}"
        )
        description = (
            "La apertura está a menos de 15 minutos y la publicación en QStash "
            "aún no consta como completada. FitBot seguirá intentando recuperarla "
            "automáticamente; revisa la programación en la app."
            if risk
            else ALERTABLE[status]
        )
        advice = (
            "No reprogrames a ciegas: comprueba el estado antes de actuar."
            if risk
            else "Comprueba AimHarder antes de volver a intentar una reserva."
        )
        body = (
            f"{description}\n\n"
            f"Persona: {person}\n"
            f"Clase: {record.get('name', 'Sin nombre')}\n"
            f"Fecha y hora: {record.get('date', '?')} {record.get('time', '?')}\n"
            f"Estado: {record['status']}\n"
            f"Código: {record.get('error_code') or 'no disponible'}\n\n"
            f"{advice}\n"
            "https://fitbot-theta.vercel.app\n"
        )
        try:
            _send_email(alert_id, subject, body)
            redis.mark_alert_sent(alert_id)
            _remember_alert(
                redis,
                "booking",
                status,
                booking_id=booking_id,
                person_id=record.get("person_id"),
                date=record.get("date"),
                time=record.get("time"),
                name=record.get("name"),
                error_code=record.get("error_code"),
            )
            sent += 1
        except (requests.RequestException, KeyError, ValueError):
            logger.exception("FitBot incident email could not be sent")
            try:
                redis.release_alert(alert_id)
            except Exception:
                logger.exception("Could not release failed incident email lease")
    return sent


def monitor_heartbeat(redis, now):
    """Independent Vercel Cron check; never runs through QStash itself."""
    if os.environ.get("VERCEL_ENV") != "production" or not email_configured():
        return "not_configured"
    last = redis.last_reconciliation()
    if last is None:
        # A fresh deployment should have received QStash's five-minute cron
        # before the next daily independent watchdog run.
        alert_id = "qstash_reconciliation_never_seen"
        if not redis.claim_alert(alert_id):
            return "already_notified"
        try:
            _send_email(
                alert_id,
                "[FitBot] Incidencia: no hay vigilancia automática de QStash",
                "FitBot no encuentra ninguna ejecución reciente de /api/reconcile. "
                "Comprueba la tarea recurrente de QStash.",
            )
            redis.mark_alert_sent(alert_id)
            _remember_alert(redis, "watchdog", "qstash_reconciliation_never_seen")
        except (requests.RequestException, KeyError, ValueError):
            logger.exception("FitBot missing heartbeat email could not be sent")
            redis.release_alert(alert_id)
            return "delivery_failed"
        return "notified"
    if now - last.astimezone(timezone.utc) <= timedelta(minutes=20):
        return "healthy"
    # The last successful heartbeat identifies the outage episode. A new
    # outage after recovery gets a new key without noisy reminder emails.
    alert_id = f"qstash_reconciliation_stopped:{last.isoformat()}"
    if not redis.claim_alert(alert_id):
        return "already_notified"
    try:
        _send_email(
            alert_id,
            "[FitBot] Incidencia: la vigilancia de QStash se ha detenido",
            "La reconciliación automática de FitBot no registra actividad "
            f"desde {last.isoformat()}. Comprueba la tarea recurrente de QStash "
            "y las reservas pendientes en https://fitbot-theta.vercel.app .",
        )
        redis.mark_alert_sent(alert_id)
        _remember_alert(redis, "watchdog", "qstash_reconciliation_stopped")
    except (requests.RequestException, KeyError, ValueError):
        logger.exception("FitBot watchdog email could not be sent")
        redis.release_alert(alert_id)
        return "delivery_failed"
    return "notified"
