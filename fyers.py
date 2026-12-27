"""Read-only FYERS History API client."""

import re
from datetime import datetime
from decimal import Decimal, InvalidOperation

import certifi
import requests

from breeze import BrokerError
from history import IST


HISTORY_URL = "https://api-t1.fyers.in/data/history"
RESOLUTIONS = {"1minute": "1", "5minute": "5", "30minute": "30", "1day": "D"}
AUTH_ERRORS = {
    "-8": "FYERS says your access token expired (-8). Generate a fresh token.",
    "-15": "FYERS rejected the access token (-15). Paste the access_token from the token exchange.",
    "-16": "FYERS could not authenticate the token (-16). Use the full App ID from the app that generated it.",
    "-17": "FYERS says the access token is invalid or expired (-17). Sign in again and generate a new token.",
    "-352": "FYERS rejected the App ID (-352). Copy the full App ID from your FYERS non-trading app.",
}


def credential(payload, name, label, limit):
    value = payload.get(name)
    if not isinstance(value, str) or not re.fullmatch(r"[!-~]+", value.strip()) or len(value.strip()) > limit:
        raise ValueError(f"Enter a valid {label}.")
    return value.strip()


def fyers_credentials(payload):
    app_id = credential(payload, "fyersAppId", "FYERS App ID", 128)
    token = credential(payload, "fyersAccessToken", "FYERS access token", 4096)
    if ":" in app_id or ":" in token:
        raise ValueError("Enter the FYERS App ID and access token in their separate fields.")
    return app_id, token


def historical_candles(session, app_id, token, symbol, resolution, start, end):
    try:
        response = session.get(
            HISTORY_URL,
            headers={"Authorization": f"{app_id}:{token}"},
            params={
                "symbol": symbol, "resolution": resolution, "date_format": 0,
                "range_from": int(start.replace(tzinfo=IST).timestamp()),
                "range_to": int(end.replace(tzinfo=IST).timestamp()) - 1,
                "cont_flag": 0,
            },
            timeout=(8, 25), verify=certifi.where(), allow_redirects=False,
        )
    except requests.Timeout:
        raise BrokerError("FYERS timed out. Try the comparison again.") from None
    except requests.RequestException:
        raise BrokerError("Could not connect to FYERS over HTTPS.") from None
    status = response.status_code
    try:
        result = response.json(parse_float=Decimal)
    except ValueError:
        result = None
    code = str(result.get("code")) if isinstance(result, dict) else ""
    if status == 429 or code in {"-360", "-429"}:
        raise BrokerError("FYERS rate limit reached. Wait before retrying.")
    if code in AUTH_ERRORS:
        raise BrokerError(AUTH_ERRORS[code])
    if status == 401:
        raise BrokerError("FYERS returned HTTP 401. Check the full App ID and generate a fresh access token.")
    if status == 403:
        raise BrokerError("FYERS returned HTTP 403. Verify that Historical data is granted for this app.")
    if status != 200:
        raise BrokerError(f"FYERS returned HTTP status {status}.")
    try:
        if not isinstance(result, dict):
            raise ValueError
        if result.get("s") == "no_data":
            return []
        if result.get("s") != "ok":
            raise BrokerError("FYERS rejected the request. Check access to historical data and the instrument.")
        rows = []
        for stamp, *values in result["candles"]:
            if type(stamp) is not int or len(values) != 5:
                raise ValueError
            timestamp = datetime.fromtimestamp(stamp, IST).replace(tzinfo=None)
            fields = [Decimal(str(value)) if value is not None else None for value in values]
            if any(value is not None and not value.is_finite() for value in fields):
                raise ValueError
            rows.append((timestamp, fields))
        return rows
    except (ValueError, TypeError, KeyError, OverflowError, OSError, InvalidOperation):
        raise BrokerError("FYERS returned unreadable historical candles.") from None
