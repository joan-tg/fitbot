"""Single authorized Nova booking; no generic multi-centre routing."""

import os

import requests

from exceptions import AimHarderUnavailable, IncorrectCredentials

NOVA_REQUEST = {
    "person_id": "person_1",
    "date": "2026-12-05",
    "time": "12:00",
    "name": "Strength Conditioning",
}
NOVA_ID = 10419
SESSION_ID = 1464011
BASE = "https://aimharder.com/aplic/apiExternal"


def is_nova(booking):
    return booking.get("nova_one_off") is True


def valid_nova(booking):
    return (
        is_nova(booking)
        and all(booking.get(key) == value for key, value in NOVA_REQUEST.items())
        and booking.get("opens_at") == "2026-12-02T12:00:00+01:00"
    )


def _get(session, path, params):
    try:
        response = session.get(
            BASE + path, params=params, timeout=10, allow_redirects=False
        )
        if response.status_code != 200:
            raise AimHarderUnavailable("Nova read unavailable")
        data = response.json()
        if not isinstance(data, dict):
            raise ValueError()
        return data
    except (requests.RequestException, ValueError):
        raise AimHarderUnavailable("Nova read unavailable") from None


def _login(session, config):
    credentials = config["members"]["person_1"]["aimharder_credentials"]
    email = os.environ.get(credentials["email_env"])
    password = os.environ.get(credentials["password_env"])
    if not email or not password:
        raise IncorrectCredentials()
    payload = _get(
        session,
        "/login",
        {
            "platform": "iOS",
            "version": "27.0.1",
            "versionApp": "20.10.9",
            "currlang": "1",
            "mail": email,
            "pw": password,
        },
    )
    token = payload.get("cookie")
    if payload.get("error"):
        raise IncorrectCredentials()
    if not isinstance(token, str) or not token:
        raise AimHarderUnavailable("Nova session unavailable")
    boxes = payload.get("clientBoxes")
    if not isinstance(boxes, list) or not any(
        isinstance(box, dict)
        and str(box.get("id")) == str(NOVA_ID)
        and box.get("url") == "studionovacrossfit"
        for box in boxes
    ):
        raise AimHarderUnavailable("Nova membership unavailable")
    return token


def _class(session, token):
    data = _get(
        session,
        "/bookings",
        {
            "box": NOVA_ID,
            "day": "20261205",
            "familyId": "",
            "showClasesDisp": "0",
            "appVer": "20.10.9",
            "token": token,
        },
    )
    rows = data.get("bookings")
    if not isinstance(rows, list):
        raise AimHarderUnavailable("Nova schedule unavailable")
    matches = [
        row
        for row in rows
        if isinstance(row, dict)
        and str(row.get("id")) == str(SESSION_ID)
        and row.get("className") == NOVA_REQUEST["name"]
        and row.get("time") == "12:00 - 13:00"
    ]
    if len(matches) != 1 or "bookState" not in matches[0]:
        raise AimHarderUnavailable("Nova exact class not verified")
    return matches[0]


def run_nova(config, booking, dry_run):
    if not valid_nova(booking):
        return {"status": "booking_failed"}
    with requests.Session() as session:
        session.trust_env = False
        session.headers["Accept"] = "application/json, text/plain, */*"
        token = _login(session, config)
        row = _class(session, token)
        if row["bookState"] == 1:
            return {"status": "already_booked"}
        if row["bookState"] is not None or row.get("enabled") != 1:
            return {"status": "booking_failed"}
        if dry_run:
            return {"status": "dry_run"}
        # Exactly one POST; ambiguity is resolved by a read, never another POST.
        try:
            response = session.post(
                BASE + "/book",
                data={
                    "token": token,
                    "day": "20261205",
                    "id": SESSION_ID,
                    "insist": "0",
                    "showClasesDisp": "0",
                },
                timeout=10,
                allow_redirects=False,
            )
            result = response.json() if response.status_code == 200 else {}
        except (requests.RequestException, ValueError):
            result = {}
        try:
            if _class(session, token)["bookState"] == 1:
                return {"status": "booking_confirmed"}
        except AimHarderUnavailable:
            pass
        if (
            isinstance(result, dict)
            and type(result.get("bookState")) is int
            and result["bookState"] < 0
        ):
            return {"status": "booking_failed"}
        return {"status": "booking_unconfirmed"}
