"""Read-only FYERS History API client."""

from datetime import datetime
from decimal import Decimal, InvalidOperation

import certifi
import requests

from breeze import BrokerError
from history import IST


HISTORY_URL = "https://api-t1.fyers.in/data/history"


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
    if response.status_code in (401, 403):
        raise BrokerError("FYERS denied access. Check your App ID and use a fresh access token.")
    if response.status_code == 429:
        raise BrokerError("FYERS rate limit reached. Wait before retrying.")
    if response.status_code != 200:
        raise BrokerError(f"FYERS returned HTTP status {response.status_code}.")
    try:
        result = response.json(parse_float=Decimal)
        if not isinstance(result, dict):
            raise ValueError
        if result.get("s") == "no_data":
            return []
        if result.get("s") != "ok":
            if result.get("code") in (-8, -15, -16, -17):
                raise BrokerError("FYERS denied access. Check your App ID and use a fresh access token.")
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
