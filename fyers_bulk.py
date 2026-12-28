"""Plan and serve resumable FYERS stock-history batches."""

import csv
import io
import re
from calendar import monthrange
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta
from math import ceil
from threading import Lock
from time import monotonic
from zipfile import ZIP_DEFLATED, ZipFile

import certifi
import requests

from breeze import BrokerError, Instrument, search_instruments
from bulk import exact_instruments
from fyers import RESOLUTIONS, FyersRateLimited, fyers_credentials, historical_candles
from history import Download, FIELDS, IST, selection_period


MASTER_URL = "https://public.fyers.in/sym_details/NSE_CM.csv"
STOCK_CODE = re.compile(r"[A-Z0-9][A-Z0-9.&_-]{0,29}-(?:EQ|BE|BZ|SM|ST)")
MAX_SPAN_DAYS = 100
FYERS_PROVIDERS = {"fyers", "fyers-prime"}
GROUP_SIZE = {"1minute": 2, "5minute": 4, "30minute": 4, "1day": 4}
CSV_COLUMNS = ("timestamp_ist", "exchange", "fyers_symbol", "timeframe", *FIELDS)


def group_size(provider, interval):
    return 4 if provider == "fyers-prime" else GROUP_SIZE[interval]


class FyersStockCatalog:
    def __init__(self):
        self.lock = Lock()
        self.instruments = []
        self.expires = 0

    def get(self):
        with self.lock:
            if monotonic() >= self.expires:
                try:
                    self.instruments = self.load()
                except BrokerError:
                    if not self.instruments:
                        raise
                    self.expires = monotonic() + 60
                else:
                    self.expires = monotonic() + 3600
            return self.instruments

    def search(self, query):
        return search_instruments(self.get(), query.strip().upper().removeprefix("NSE:"), "NSE")

    def load(self):
        try:
            response = requests.get(MASTER_URL, timeout=(8, 20), verify=certifi.where(), allow_redirects=False)
            if response.status_code != 200:
                raise ValueError
            items = []
            for row in csv.reader(io.StringIO(response.content.decode("utf-8-sig"))):
                if len(row) < 14 or row[2] != "0" or not row[9].startswith("NSE:"):
                    continue
                code = row[9].removeprefix("NSE:")
                if STOCK_CODE.fullmatch(code):
                    items.append(Instrument("NSE", code, row[13].strip(), row[1].strip()))
            if items:
                return items
        except (requests.RequestException, ValueError, csv.Error):
            pass
        raise BrokerError("The FYERS NSE stock master is unavailable. Try again shortly.")


def fyers_period(payload):
    interval, first, last, opening, closing, now = selection_period(payload)
    if interval not in GROUP_SIZE:
        raise ValueError("FYERS bulk supports 1, 5, or 30 minutes, or 1 day.")
    if last >= now.date():
        latest = now.date() - timedelta(days=1)
        raise ValueError(f"For FYERS bulk, choose an end date of {latest.isoformat()} or earlier (IST).")
    if payload.get("provider") != "fyers-prime" and interval != "1day":
        previous_year = now.year - 1
        day = min(now.day, monthrange(previous_year, now.month)[1])
        earliest = date(previous_year, now.month, day)
        if first < earliest:
            raise ValueError(f"FYERS Standard only provides the latest year of intraday history. "
                             f"Choose a start date of {earliest.isoformat()} or later.")
    if opening.microsecond or closing.microsecond:
        raise ValueError("Use whole seconds for the daily time window.")
    return interval, first, last, opening, closing


def assemble_fyers_plan(payload, catalog):
    interval, first, last, opening, closing = fyers_period(payload)
    provider = "fyers-prime" if payload.get("provider") == "fyers-prime" else "fyers"
    if provider == "fyers-prime":
        earliest = date(1998, 1, 1) if interval == "1day" else date(2017, 12, 4)
        if first < earliest:
            raise ValueError(f"Choose a FYERS Prime start date of {earliest.isoformat()} or later for this timeframe.")
    elif (last - first).days >= 366:
        raise ValueError("Choose up to 366 calendar days per FYERS bulk job.")
    selected = exact_instruments(payload, catalog, exchanges={"NSE"}, code_label="FYERS")
    group = group_size(provider, interval)
    batches = ceil(len(selected) / group)
    spans = []
    start = first
    while start <= last:
        end = min(last, start + timedelta(days=MAX_SPAN_DAYS - 1))
        spans.append({
            "fromDate": start.isoformat(), "toDate": end.isoformat(),
            "fromTime": opening.isoformat(), "toTime": closing.isoformat(),
            "calls": 1, "group": group, "batches": batches,
        })
        start = end + timedelta(days=1)
    return {
        "provider": provider, "instruments": selected, "spans": spans,
        "batches": len(spans) * batches, "calls": len(spans) * len(selected),
        "interval": interval, "fromDate": first.isoformat(), "toDate": last.isoformat(),
    }


def export_fyers_batch(payload):
    interval, first, last, opening, closing = fyers_period(payload)
    if (last - first).days >= MAX_SPAN_DAYS:
        raise ValueError("Choose up to 100 calendar days per FYERS batch.")
    entries = payload.get("instruments")
    if not isinstance(entries, list) or not 1 <= len(entries) <= group_size(payload.get("provider"), interval):
        raise ValueError("Use a batch from the FYERS bulk planner.")
    codes = []
    for item in entries:
        if not isinstance(item, dict) or item.get("exchange") != "NSE":
            raise ValueError("FYERS bulk downloads support NSE stocks.")
        code = item.get("instrument")
        if not isinstance(code, str) or not STOCK_CODE.fullmatch(code) or code in codes:
            raise ValueError("Use verified FYERS stock codes from the bulk planner.")
        codes.append(code)

    app_id, token = fyers_credentials(payload)
    daily = interval == "1day"
    start = datetime.combine(first, time.min if daily else opening)
    end = datetime.combine(last + timedelta(days=1), time.min) if daily else datetime.combine(last, closing)

    def fetch(code):
        symbol = f"NSE:{code}"
        try:
            with requests.Session() as session:
                rows = historical_candles(
                    session, app_id, token, symbol, RESOLUTIONS[interval], start, end, calendar_dates=True,
                )
            bars = {}
            for stamp, values in rows:
                if not first <= stamp.date() <= last or (not daily and not opening <= stamp.time() < closing):
                    continue
                if daily:
                    stamp = datetime.combine(stamp.date(), time.min)
                if stamp in bars:
                    raise BrokerError("FYERS returned duplicate candle timestamps.")
                bars[stamp] = values
        except FyersRateLimited:
            raise
        except BrokerError as error:
            raise BrokerError(f"{symbol}, {interval}, {first} to {last}. {error}") from None
        output = io.StringIO(newline="")
        writer = csv.writer(output)
        writer.writerow(CSV_COLUMNS)
        for stamp, values in sorted(bars.items()):
            writer.writerow((stamp.replace(tzinfo=IST).isoformat(), "NSE", symbol, interval, *values, None))
        return f"NSE_{code}_{interval}_{first}_{last}.csv", output.getvalue().encode(), len(bars)

    with ThreadPoolExecutor(max_workers=len(codes)) as workers:
        files = list(workers.map(fetch, codes))
    candles = sum(count for _, _, count in files)
    empty = sum(count == 0 for _, _, count in files)
    if len(files) == 1:
        filename, content, _ = files[0]
        return Download(filename, content, "text/csv; charset=utf-8", candles, 1, empty)
    output = io.BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED, compresslevel=4) as archive:
        for filename, content, _ in files:
            archive.writestr(filename, content)
    return Download(f"fyers_{interval}_{first}_{last}.zip", output.getvalue(), "application/zip", candles, len(files), empty)
