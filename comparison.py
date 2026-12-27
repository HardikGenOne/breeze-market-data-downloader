"""Compare a small sample of completed NSE candles from both brokers."""

import csv
import io
import json
import re
from datetime import datetime
from decimal import Decimal
from time import monotonic
from zipfile import ZIP_DEFLATED, ZipFile

import requests

from breeze import BrokerError, CODE_PATTERN, open_session
from fyers import historical_candles
from history import IST, MarketInstrument, collect_bars, selection_period, windows


FIELDS = ("open", "high", "low", "close", "volume")
RESOLUTIONS = {"1minute": "1", "5minute": "5"}
STATUS = ("match", "different", "incomplete", "breeze_only", "fyers_only")


def credential(payload, name, label, limit):
    value = payload.get(name)
    if not isinstance(value, str) or not re.fullmatch(r"[!-~]+", value.strip()) or len(value.strip()) > limit:
        raise ValueError(f"Enter a valid {label}.")
    return value.strip()


def instruments(payload, catalog):
    value = payload.get("symbol")
    symbol = " ".join(value.upper().split()) if isinstance(value, str) else ""
    index = symbol == "NIFTY 50"
    if not index and not CODE_PATTERN.fullmatch(symbol):
        raise ValueError("Enter an exact NSE stock symbol, such as SBIN, or NIFTY 50.")
    matches = {item.code for item in catalog.get() if item.exchange == "NSE" and item.symbol.upper() == symbol}
    if len(matches) != 1:
        raise ValueError("The symbol must match exactly one instrument in Breeze's NSE master.")
    code, = matches
    return MarketInstrument("NSE", code), "NSE:NIFTY50-INDEX" if index else f"NSE:{symbol}-EQ", index


def csv_data(header, rows):
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(header)
    writer.writerows(rows)
    return output.getvalue()


def timestamp_ist(stamp):
    return stamp.replace(tzinfo=IST).isoformat()


def build_report(breeze, fyers, metadata, *, index):
    compared_fields = FIELDS[:4] if index else FIELDS
    summary = dict.fromkeys(STATUS, 0)
    summary.update(
        breeze_candles=len(breeze), fyers_candles=len(fyers),
        field_differences=dict.fromkeys(compared_fields, 0),
    )
    rows = []
    for stamp in sorted(breeze.keys() | fyers.keys()):
        left, right = breeze.get(stamp), fyers.get(stamp)
        differences = []
        missing = []
        if left is None:
            status = "fyers_only"
        elif right is None:
            status = "breeze_only"
        else:
            for name, a, b in zip(compared_fields, left, right):
                if a is None or b is None:
                    missing.append(name)
                elif a != b:
                    differences.append(name)
                    summary["field_differences"][name] += 1
            status = "different" if differences else "incomplete" if missing else "match"
        summary[status] += 1
        rows.append((
            timestamp_ist(stamp), status, ",".join(differences), ",".join(missing),
            *(left if left is not None else (None,) * len(FIELDS)),
            *(right if right is not None else (None,) * len(FIELDS)),
        ))

    output = io.BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("summary.json", json.dumps({
            **metadata, **summary, "compared_fields": compared_fields,
            "notes": [
                "Rows are aligned by candle start in IST. A match uses exact numeric equality.",
                "Candles missing from both feeds are outside the comparison.",
                "Index volume is excluded from matching when comparing NIFTY 50.",
            ],
        }, indent=2))
        for name, bars in (("breeze", breeze), ("fyers", fyers)):
            archive.writestr(f"{name}.csv", csv_data(("timestamp_ist", *FIELDS), (
                (timestamp_ist(stamp), *values) for stamp, values in sorted(bars.items())
            )))
        archive.writestr("comparison.csv", csv_data((
            "timestamp_ist", "status", "different_fields", "missing_fields",
            *(f"breeze_{name}" for name in FIELDS), *(f"fyers_{name}" for name in FIELDS),
        ), rows))
    return output.getvalue(), summary


def compare_candles(payload, catalog):
    interval, first, last, opening, closing, now = selection_period({
        **payload, "fromTime": "09:15", "toTime": "15:30",
    })
    if interval not in RESOLUTIONS:
        raise ValueError("Choose 1-minute or 5-minute comparison candles.")
    if last >= now.date() or (last - first).days >= 7:
        raise ValueError("Choose up to 7 calendar days ending before today in India.")
    app_key = credential(payload, "appKey", "Breeze app key", 512)
    login_token = credential(payload, "loginToken", "Breeze session token", 512)
    fyers_app = credential(payload, "fyersAppId", "FYERS App ID", 128)
    fyers_token = credential(payload, "fyersAccessToken", "FYERS access token", 4096)
    if ":" in fyers_app or ":" in fyers_token:
        raise ValueError("Enter the FYERS App ID and access token in their separate fields.")
    instrument, fyers_symbol, index = instruments(payload, catalog)
    with requests.Session() as session:
        rows = historical_candles(
            session, fyers_app, fyers_token, fyers_symbol, RESOLUTIONS[interval],
            datetime.combine(first, opening), datetime.combine(last, closing),
        )
        fyers = {}
        for stamp, values in rows:
            if first <= stamp.date() <= last and opening <= stamp.time() < closing:
                if stamp in fyers:
                    raise BrokerError("FYERS returned duplicate candle timestamps for this sample.")
                fyers[stamp] = values
        breeze_token = open_session(session, app_key, login_token)
        breeze_rows = collect_bars(
            session, app_key, breeze_token, instrument, interval,
            windows(first, last, interval, opening, closing, now), monotonic() + 140,
            verify_cash=True,
        )
    breeze = {
        stamp: [Decimal(value) if value else None for value in values[:len(FIELDS)]]
        for stamp, values in breeze_rows.items()
    }
    return build_report(breeze, fyers, {
        "breeze_code": instrument.symbol, "fyers_symbol": fyers_symbol,
        "interval": interval, "from_date": first.isoformat(), "to_date": last.isoformat(),
        "session_ist": "09:15–15:30", "retrieved_at_ist": datetime.now(IST).isoformat(),
    }, index=index)
