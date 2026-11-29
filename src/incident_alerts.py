"""Incident-only email delivery, deduplicated in Redis."""

import logging
import os
from datetime import datetime, timedelta, timezone

import requests

logger = logging.getLogger("fitbot.incident_alerts")
EMAIL_URL = "https://api.brevo.com/v3/smtp/email"
MAX_ALERTS_PER_RUN = 5
ALERTABLE = {
    "booking_failed": "La reserva ha fallado",
    "outcome_unconfirmed": "Resultado sin confirmar: revisar AimHarder",
    "booking_missed": "Se ha perdido la ventana de reserva",
    "schedule_failed": "La programación sigue fallando en QStash",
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


def send_activation_test_once(redis, dry_run=False):
    """Explicit, one-time delivery smoke test, never a booking operation."""
    if (
        dry_run
        or os.environ.get("VERCEL_ENV") != "production"
        or os.environ.get("FITBOT_ACTIVATION_TEST") != "1"
        or not email_configured()
    ):
        return "disabled"
    alert_id = "activation_test:brevo:v1"
    if not redis.claim_alert(alert_id):
        return "already_sent"
    try:
        _send_email(
            alert_id,
            "[FitBot] Prueba de envío de incidencias",
            "Este es un único correo de prueba para verificar la integración "
            "de FitBot con Brevo. No representa una incidencia real y no "
            "se ha realizado ninguna reserva.",
        )
        redis.mark_alert_sent(alert_id)
        logger.info("FitBot Brevo activation test accepted by provider")
        return "accepted"
    except (requests.RequestException, KeyError, ValueError):
        logger.exception("FitBot Brevo activation test failed")
        redis.release_alert(alert_id)
        return "delivery_failed"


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
    if status != "schedule_failed" and not timedelta(0) <= now - updated <= timedelta(
        hours=24
    ):
        return False
    if status == "schedule_failed":
        # Do not alert on transient QStash failures while automatic recovery
        # continues. Check one hour after the latest publication opportunity.
        opening = _opening(record)
        if opening is None or now < opening - timedelta(days=7) + timedelta(hours=2):
            return False
    return True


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
        if not _eligible(record, now):
            continue
        booking_id = record.get("id")
        if not isinstance(booking_id, str):
            continue
        status = record["status"]
        alert_id = f"booking:{booking_id}:{status}"
        if not redis.claim_alert(alert_id):
            continue
        person = {"person_1": "Joan", "person_2": "Paula"}.get(
            record.get("person_id"), "Persona no identificada"
        )
        subject = f"[FitBot] Incidencia: {person} · {record.get('date', '?')}"
        body = (
            f"{ALERTABLE[status]}\n\n"
            f"Persona: {person}\n"
            f"Clase: {record.get('name', 'Sin nombre')}\n"
            f"Fecha y hora: {record.get('date', '?')} {record.get('time', '?')}\n"
            f"Estado: {status}\n"
            f"Código: {record.get('error_code') or 'no disponible'}\n\n"
            "Comprueba AimHarder antes de volver a intentar una reserva.\n"
            "https://fitbot-theta.vercel.app\n"
        )
        try:
            _send_email(alert_id, subject, body)
            redis.mark_alert_sent(alert_id)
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
    except (requests.RequestException, KeyError, ValueError):
        logger.exception("FitBot watchdog email could not be sent")
        redis.release_alert(alert_id)
        return "delivery_failed"
    return "notified"
