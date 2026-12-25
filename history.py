"""Build bounded historical requests and export CSV or ZIP files."""

import csv
import io
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from time import monotonic
from zipfile import ZIP_DEFLATED, ZipFile
from zoneinfo import ZoneInfo

import requests

from breeze import BrokerError, MASTER_FILES, historical_bars, open_session


IST = ZoneInfo("Asia/Kolkata")
INTERVALS = {"1second": 1, "1minute": 60, "5minute": 300, "30minute": 1800, "1day": 86400}
FIELDS = ("open", "high", "low", "close", "volume", "open_interest")
MAX_WINDOWS = 90
WIRE_FORMAT = "%Y-%m-%dT%H:%M:%S.000Z"
REQUEST_LIMIT_MESSAGE = "This export needs too many Breeze requests. Select fewer instruments, shorten the date range, or choose a larger timeframe."


@dataclass(frozen=True)
class Download:
    filename: str
    content: bytes
    content_type: str
    candles: int
    instruments: int
    empty: int = 0


def field(payload: dict, name: str, limit: int = 120) -> str:
    value = payload.get(name)
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError("Fill in the instrument, dates, timeframe and both Breeze credentials.")
    return value.strip()


def windows(first: date, last: date, interval: str, opening: time, closing: time, now: datetime):
    step = timedelta(seconds=INTERVALS[interval] * 999)
    if interval == "1day":
        start = datetime.combine(first, time.min)
        end = min(datetime.combine(last, time.max).replace(microsecond=0), now)
        end += timedelta(seconds=1)
        while start < end:
            stop = min(start + step, end)
            yield start, stop
            start = stop
    else:
        for offset in range((last - first).days + 1):
            day = first + timedelta(days=offset)
            start = datetime.combine(day, opening)
            end = min(datetime.combine(day, closing), now)
            while start < end:
                stop = min(start + step, end)
                yield start, stop
                start = stop


def plan(payload: dict):
    interval = field(payload, "interval")
    if interval not in INTERVALS:
        raise ValueError("Choose a supported timeframe.")
    try:
        first = date.fromisoformat(field(payload, "fromDate"))
        last = date.fromisoformat(field(payload, "toDate"))
        opening, closing = time(9, 15), time(15, 30)
        if interval != "1day":
            opening = time.fromisoformat(field(payload, "fromTime"))
            closing = time.fromisoformat(field(payload, "toTime"))
            if opening.tzinfo is not None or closing.tzinfo is not None or opening >= closing:
                raise ValueError
    except ValueError:
        raise ValueError("Enter valid dates and an end time after the start time.") from None
    now = datetime.now(IST).replace(tzinfo=None, microsecond=0)
    if first > last or last > now.date():
        raise ValueError("Choose an ordered date range ending today or earlier.")
    if first.year < 1900:
        raise ValueError("Choose a trading date from 1900 onward.")
    requests_to_make = []
    for pair in windows(first, last, interval, opening, closing, now):
        requests_to_make.append(pair)
        if len(requests_to_make) > MAX_WINDOWS:
            raise ValueError(REQUEST_LIMIT_MESSAGE)
    if not requests_to_make:
        raise ValueError("No elapsed trading time in the selection.")
    return interval, first, last, requests_to_make


def selections(payload: dict) -> list[tuple[str, str]]:
    entries = payload.get("instruments", [payload])
    if not isinstance(entries, list) or not entries or not all(isinstance(item, dict) for item in entries):
        raise ValueError("Enter at least one stock or index.")
    if len(entries) > MAX_WINDOWS:
        raise ValueError(REQUEST_LIMIT_MESSAGE)
    result = []
    for item in entries:
        exchange = field(item, "exchange")
        if exchange not in MASTER_FILES:
            raise ValueError("Choose NSE or BSE for each instrument.")
        result.append((exchange, field(item, "instrument")))
    return result


def numeric(value):
    if value in (None, "", "null", "None", "-"):
        return ""
    try:
        quantity = Decimal(str(value))
        if quantity.is_finite():
            return str(quantity)
    except InvalidOperation:
        pass
    raise BrokerError("Breeze returned a nonnumeric market-data field.")


def collect_bars(session, app_key, token, instrument, interval, request_windows, deadline):
    exchange, symbol = instrument
    bars = {}
    for start, end in request_windows:
        if deadline is not None and monotonic() >= deadline:
            raise BrokerError("The hosted export ran out of time. Select fewer instruments or shorten the date range.")
        params = {
            "stock_code": symbol,
            "exch_code": exchange,
            "product_type": "cash",
            "interval": interval,
            "from_date": start.strftime(WIRE_FORMAT),
            "to_date": end.strftime(WIRE_FORMAT),
        }
        try:
            for row in historical_bars(session, app_key, token, params):
                timestamp = datetime.fromisoformat(row["datetime"])
                if timestamp.tzinfo is not None:
                    timestamp = timestamp.astimezone(IST).replace(tzinfo=None)
                if start <= timestamp < end:
                    bars[timestamp] = [numeric(row.get(name)) for name in FIELDS]
        except (KeyError, TypeError, ValueError, AttributeError):
            raise BrokerError("Breeze returned an unreadable historical candle.") from None
    return bars


def csv_content(bars, exchange, symbol, interval) -> bytes:
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(("timestamp_ist", "exchange", "breeze_code", "timeframe", *FIELDS))
    for timestamp, values in sorted(bars.items()):
        writer.writerow((timestamp.replace(tzinfo=IST).isoformat(), exchange, symbol, interval, *values))
    return output.getvalue().encode("utf-8")


def export(payload: dict, catalog, *, time_budget: int | None = None) -> Download:
    deadline = monotonic() + time_budget if time_budget is not None else None
    interval, first, last, request_windows = plan(payload)
    app_key = field(payload, "appKey", 512)
    login_token = field(payload, "loginToken", 512)
    if not app_key.isascii() or any(ord(char) < 33 for char in app_key):
        raise ValueError("Enter the Breeze app key without spaces.")
    selected = selections(payload)
    instruments = dict.fromkeys((exchange, catalog.resolve(query, exchange)) for exchange, query in selected)
    if len(instruments) * len(request_windows) > MAX_WINDOWS:
        raise ValueError(REQUEST_LIMIT_MESSAGE)

    files = []
    candles = empty = 0
    with requests.Session() as session:
        token = open_session(session, app_key, login_token)
        for exchange, symbol in instruments:
            try:
                bars = collect_bars(session, app_key, token, (exchange, symbol), interval, request_windows, deadline)
            except BrokerError as error:
                if len(selected) > 1:
                    raise BrokerError(f"{exchange} {symbol}: {error}") from None
                raise
            filename = f"{exchange}_{symbol}_{interval}_{first}_{last}.csv"
            files.append((filename, csv_content(bars, exchange, symbol, interval)))
            candles += len(bars)
            empty += not bars

    if len(selected) == 1:
        filename, content = files[0]
        return Download(filename, content, "text/csv; charset=utf-8", candles, 1, empty)

    output = io.BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED, compresslevel=4) as archive:
        for filename, content in files:
            archive.writestr(filename, content)
    filename = f"breeze_{interval}_{first}_{last}.zip"
    return Download(filename, output.getvalue(), "application/zip", candles, len(instruments), empty)
