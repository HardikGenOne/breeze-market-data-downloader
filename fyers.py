"""Read-only FYERS History API client."""

import re
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from zoneinfo import ZoneInfo

import certifi
import requests

IST = ZoneInfo("Asia/Kolkata")
HISTORY_URL = "https://api-t1.fyers.in/data/history"
EXPIRED_HISTORY_URL = "https://api-t1.fyers.in/data/history/fno/expired/historical-data"
PROFILE_URL = "https://api-t1.fyers.in/api/v3/profile"
TOKEN_URL = "https://api-t1.fyers.in/api/v3/validate-authcode"
RESOLUTIONS = {"1minute": "1", "5minute": "5", "30minute": "30", "1day": "D"}
AUTH_ERRORS = {
    "-8": "FYERS says your access token expired (-8). Generate a fresh token.",
    "-15": "FYERS rejected the access token (-15). Paste the access_token from the token exchange.",
    "-16": "FYERS could not authenticate the token (-16). Use the full App ID from the app that generated it.",
    "-17": "FYERS says the access token is invalid or expired (-17). Sign in again and generate a new token.",
    "-352": "FYERS rejected the App ID (-352). Copy the full App ID from your FYERS non-trading app.",
}


class BrokerError(RuntimeError):
    pass


class FyersUnavailable(BrokerError):
    pass


class FyersRateLimited(BrokerError):
    def __init__(self, headers):
        seconds = headers.get("Retry-After", "")
        millis = headers.get("X-Retry-After-Ms", "")
        self.retry_after = max(
            60,
            int(seconds) if re.fullmatch(r"[0-9]{1,8}", seconds) else 0,
            (int(millis) + 999) // 1000 if re.fullmatch(r"[0-9]{1,11}", millis) else 0,
        )
        super().__init__("FYERS rate limit reached. Saved progress is available after the cooldown.")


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


def rejection_message(status, result, app_id, token):
    detail = ""
    code = ""
    if isinstance(result, dict):
        candidate_code = str(result.get("code", ""))
        if re.fullmatch(r"-?[0-9]{1,6}", candidate_code):
            code = f", code {candidate_code}"
        detail = result.get("message") or result.get("detail")
        if isinstance(detail, list):
            messages = [issue.get("msg") for issue in detail[:3] if isinstance(issue, dict)]
            detail = "; ".join(message for message in messages if isinstance(message, str))
        if isinstance(detail, str):
            detail = detail.replace(token, "[redacted]").replace(app_id, "[redacted]")
            detail = " ".join(detail.split())[:240]
        else:
            detail = ""
    description = f"FYERS rejected the request (HTTP {status}{code})"
    return f"{description}. {detail}" if detail else f"{description}."


def fyers_get(session, url, app_id, token, *, params=None):
    try:
        response = session.get(
            url,
            headers={"Authorization": f"{app_id}:{token}"},
            params=params,
            timeout=(8, 25), verify=certifi.where(), allow_redirects=False,
        )
    except requests.Timeout:
        raise FyersUnavailable("FYERS timed out.") from None
    except requests.RequestException:
        raise FyersUnavailable("Could not connect to FYERS over HTTPS.") from None
    status = response.status_code
    try:
        result = response.json(parse_float=Decimal)
    except ValueError:
        result = None
    code = str(result.get("code")) if isinstance(result, dict) else ""
    if status == 429 or code in {"429", "-360", "-429"}:
        raise FyersRateLimited(response.headers)
    if code in AUTH_ERRORS:
        raise BrokerError(AUTH_ERRORS[code])
    if status == 401:
        raise BrokerError("FYERS returned HTTP 401. Check the full App ID and generate a fresh access token.")
    if status == 403:
        raise BrokerError("FYERS returned HTTP 403. Verify that Historical data is granted for this app.")
    if status in {400, 404, 422}:
        raise BrokerError(rejection_message(status, result, app_id, token))
    if status in {408, 500, 502, 503, 504}:
        raise FyersUnavailable(f"FYERS is temporarily unavailable (HTTP {status}).")
    if status != 200:
        raise BrokerError(f"FYERS returned HTTP status {status}.")
    if not isinstance(result, dict):
        raise BrokerError("FYERS returned an unreadable response.")
    return result


def check_prime(payload):
    app_id, token = fyers_credentials(payload)
    with requests.Session() as session:
        result = fyers_get(session, PROFILE_URL, app_id, token)
    profile = result.get("data")
    if result.get("s") != "ok" or not isinstance(profile, dict):
        raise BrokerError("FYERS did not return the account’s Prime status.")
    if profile.get("is_prime") is not True:
        raise ValueError("FYERS did not confirm Prime for this account. Use a Prime account token or select FYERS Standard.")


def exchange_auth_code(payload):
    app_hash = credential(payload, "appIdHash", "FYERS app hash", 64)
    code = credential(payload, "authCode", "FYERS authorization code", 4096)
    if not re.fullmatch(r"[0-9a-f]{64}", app_hash):
        raise ValueError("The FYERS app hash is invalid. Start sign-in again.")
    try:
        response = requests.post(
            TOKEN_URL,
            json={"grant_type": "authorization_code", "appIdHash": app_hash, "code": code},
            timeout=(8, 25), verify=certifi.where(), allow_redirects=False,
        )
    except requests.RequestException:
        raise BrokerError("Could not exchange the FYERS login code over HTTPS. Start sign-in again.") from None
    try:
        result = response.json()
    except ValueError:
        result = {}
    result = result if isinstance(result, dict) else {}
    status = str(result.get("code", ""))
    if response.status_code == 429 or status in {"429", "-429"}:
        raise FyersRateLimited(response.headers)
    token = result.get("access_token")
    if (response.status_code == 200 and result.get("s") == "ok" and isinstance(token, str)
            and len(token) <= 4096 and re.fullmatch(r"[A-Za-z0-9._~+/=-]+", token)):
        return token
    code_note = f" (code {status})" if re.fullmatch(r"-?[0-9]{1,6}", status) else ""
    raise BrokerError(f"FYERS declined the login code{code_note}. Check the App ID and Secret ID, then sign in again.")


def historical_candles(session, app_id, token, symbol, resolution, start, end, *,
                       calendar_dates=False, include_oi=False, expired=False):
    if calendar_dates:
        range_from = start.date().isoformat()
        range_to = (end - timedelta(microseconds=1)).date().isoformat()
    else:
        range_from = int(start.replace(tzinfo=IST).timestamp())
        range_to = int(end.replace(tzinfo=IST).timestamp()) - 1
    params = {"symbol": symbol, "resolution": "1D" if expired and resolution == "D" else resolution,
              "date_format": int(calendar_dates), "range_from": range_from, "range_to": range_to}
    if expired:
        params["include_oi"] = int(include_oi)
    else:
        params["cont_flag"] = 0
        if include_oi:
            params["oi_flag"] = 1
    result = fyers_get(session, EXPIRED_HISTORY_URL if expired else HISTORY_URL, app_id, token, params=params)
    try:
        if result.get("s") == "no_data":
            return []
        if result.get("s") != "ok":
            raise BrokerError(rejection_message(200, result, app_id, token))
        if result.get("symbol", symbol) != symbol:
            raise ValueError
        oi_index = 6
        if expired:
            columns = result["columns"]
            if columns[:6] != ["timestamp", "open", "high", "low", "close", "volume"]:
                raise ValueError
            oi_index = columns.index("open_interest") if "open_interest" in columns else None
        rows = []
        for candle in result["candles"]:
            if not isinstance(candle, list) or len(candle) < 6 or type(candle[0]) is not int:
                raise ValueError
            if expired and len(candle) != len(columns):
                raise ValueError
            if not expired and len(candle) not in ({6, 7} if include_oi else {6}):
                raise ValueError
            timestamp = datetime.fromtimestamp(candle[0], IST).replace(tzinfo=None)
            values = candle[1:6]
            if include_oi:
                oi = candle[oi_index] if oi_index is not None and oi_index < len(candle) else None
                values.append(oi)
            fields = [Decimal(str(value)) if value is not None else None for value in values]
            if any(value is not None and not value.is_finite() for value in fields):
                raise ValueError
            rows.append((timestamp, fields))
        return rows
    except (ValueError, TypeError, KeyError, OverflowError, OSError, InvalidOperation):
        raise BrokerError("FYERS returned unreadable historical candles.") from None
