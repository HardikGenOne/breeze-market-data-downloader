"""Plan and serve resumable FYERS candle downloads."""

import csv
import io
import re
from calendar import monthrange
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import date, datetime, time, timedelta
from itertools import groupby
from math import ceil
from threading import Lock
from time import monotonic
from zipfile import ZIP_DEFLATED, ZipFile

import certifi
import requests

from fyers import IST, RESOLUTIONS, BrokerError, FyersRateLimited, FyersUnavailable, fyers_credentials, historical_candles
from fyers_nifty import archive_start, nifty_contract, read_date, years_ago


MASTER_URL = "https://public.fyers.in/sym_details/NSE_CM.csv"
STOCK_CODE = re.compile(r"[A-Z0-9][A-Z0-9.&_-]{0,29}-(?:EQ|BE|BZ|SM|ST)")
INDEX_CODE = re.compile(r"[A-Z0-9][A-Z0-9.&_-]{0,63}-INDEX")
CASH_MARKETS = {"stocks", "indices"}
INTRADAY_SPAN_DAYS = 100
DAILY_CASH_SPAN_DAYS = 365
FYERS_PROVIDERS = {"fyers", "fyers-prime"}
GROUP_SIZE = {"1minute": 2, "5minute": 4, "30minute": 4, "1day": 4}
CSV_COLUMNS = ("timestamp_ist", "exchange", "fyers_symbol", "timeframe",
               "open", "high", "low", "close", "volume", "open_interest")
CONTRACT_COLUMNS = ("expiry", "contract_type", "strike", "option_side")
SUGGESTED_SYMBOLS = ("SBIN", "RELIANCE", "TCS", "INFY", "HDFCBANK")
INDEX_NAMES = {
    "NIFTY50-INDEX": "NIFTY 50",
    "NIFTYBANK-INDEX": "NIFTY Bank",
    "INDIAVIX-INDEX": "India VIX",
    "NIFTYIT-INDEX": "NIFTY IT",
}
SUGGESTED_INDICES = (*INDEX_NAMES, "NIFTY500-INDEX", "NIFTYAUTO-INDEX", "NIFTYFMCG-INDEX", "NIFTYPHARMA-INDEX")
MAX_INSTRUMENTS = 1000


@dataclass(frozen=True)
class Instrument:
    exchange: str
    code: str
    symbol: str
    name: str


@dataclass(frozen=True)
class Download:
    filename: str
    content: bytes
    content_type: str
    candles: int
    instruments: int
    empty: int


def group_size(provider, interval):
    return 4 if provider == "fyers-prime" else GROUP_SIZE[interval]


def batch_span_days(interval, kind):
    return DAILY_CASH_SPAN_DAYS if interval == "1day" and kind in ("stocks", "indices") else INTRADAY_SPAN_DAYS


def cash_query(text, kind):
    query = " ".join(text.upper().split()).removeprefix("NSE:").strip()
    if kind == "indices":
        query = query.replace(" ", "")
        return "NIFTY50" if query == "NIFTY50SPOT" else query
    return query


class FyersCashCatalog:
    def __init__(self):
        self.lock = Lock()
        self.instruments = []
        self.expires = 0

    def get(self, kind="stocks"):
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
            indices = kind == "indices"
            return [item for item in self.instruments if item.code.endswith("-INDEX") == indices]

    def search(self, query, kind="stocks"):
        query = cash_query(query, kind)
        instruments = self.get(kind)
        if not query:
            if kind == "indices":
                by_code = {item.code: item for item in instruments}
                popular = [by_code.pop(code) for code in SUGGESTED_INDICES if code in by_code]
                other = sorted(by_code.values(), key=lambda item: (item.name.upper(), item.code))
                return [asdict(item) for item in (*popular, *other)]
            suggested = {}
            for item in instruments:
                if item.symbol in SUGGESTED_SYMBOLS and item.code.endswith("-EQ"):
                    suggested.setdefault(item.symbol, item)
            return [asdict(suggested[symbol]) for symbol in SUGGESTED_SYMBOLS if symbol in suggested]
        matches = []
        for item in instruments:
            values = tuple(cash_query(value, kind) for value in (item.code, item.symbol, item.name))
            if query in values:
                rank = 0
            elif any(value.startswith(query) for value in values):
                rank = 1
            elif any(query in value for value in values):
                rank = 2
            else:
                continue
            matches.append((rank, len(item.name), item.code, item))
        matches.sort(key=lambda match: match[:3])
        return [asdict(match[3]) for match in matches[:10]]

    def load(self):
        try:
            response = requests.get(MASTER_URL, timeout=(8, 20), verify=certifi.where(), allow_redirects=False)
            if response.status_code != 200:
                raise ValueError
            items = []
            for row in csv.reader(io.StringIO(response.content.decode("utf-8-sig"))):
                if len(row) < 14 or not row[9].startswith("NSE:"):
                    continue
                code = row[9].removeprefix("NSE:")
                if row[2] == "0" and STOCK_CODE.fullmatch(code):
                    items.append(Instrument("NSE", code, row[13].strip(), row[1].strip()))
                elif row[2] == "10" and INDEX_CODE.fullmatch(code):
                    name = INDEX_NAMES.get(code, row[13].strip() or code.removesuffix("-INDEX"))
                    items.append(Instrument("NSE", code, row[13].strip(), name))
            if items:
                return items
        except (requests.RequestException, ValueError, csv.Error):
            pass
        raise BrokerError("The FYERS NSE symbol master is unavailable. Try again shortly.")


def exact_instruments(payload, catalog, kind):
    entries = payload.get("instruments")
    if not isinstance(entries, list) or not entries:
        raise ValueError("Enter at least one NSE index." if kind == "indices" else "Enter at least one NSE stock.")
    if len(entries) > MAX_INSTRUMENTS:
        raise ValueError(f"Use up to {MAX_INSTRUMENTS:,} entries per export.")
    candidates = {}
    for item in catalog.get(kind):
        for rank, value in enumerate((item.code, item.symbol, item.name)):
            value = cash_query(value, kind)
            previous = candidates.get(value)
            if previous is None or rank < previous[0]:
                candidates[value] = (rank, {item.code})
            elif rank == previous[0]:
                previous[1].add(item.code)
    resolved = {}
    missing = []
    ambiguous = []
    for item in entries:
        if not isinstance(item, dict) or item.get("exchange") != "NSE" or item.get("product", "cash") != "cash":
            raise ValueError("Choose NSE instruments for this market.")
        label = item.get("instrument")
        if not isinstance(label, str) or not label.strip() or len(label) > 120:
            raise ValueError("Enter valid NSE names or symbols.")
        value = cash_query(label, kind)
        match = candidates.get(value)
        if match and len(match[1]) == 1:
            code, = match[1]
            resolved[code] = {"exchange": "NSE", "instrument": code}
        elif match:
            ambiguous.append(label)
        else:
            missing.append(label)
    if ambiguous:
        raise ValueError(f"Use exact FYERS codes for {len(ambiguous)} ambiguous entries: {', '.join(ambiguous[:8])}.")
    if missing:
        raise ValueError(f"Correct {len(missing)} unrecognized entries before starting: {', '.join(missing[:8])}.")
    return list(resolved.values())


def fyers_period(payload):
    interval = payload.get("interval")
    if not isinstance(interval, str) or interval not in GROUP_SIZE:
        raise ValueError("FYERS bulk supports 1, 5, or 30 minutes, or 1 day.")
    try:
        first = date.fromisoformat(payload.get("fromDate"))
        last = date.fromisoformat(payload.get("toDate"))
        opening, closing = time(9, 15), time(15, 30)
        if interval != "1day":
            opening = time.fromisoformat(payload.get("fromTime"))
            closing = time.fromisoformat(payload.get("toTime"))
            if opening.tzinfo is not None or closing.tzinfo is not None or opening >= closing:
                raise ValueError
    except (TypeError, ValueError):
        raise ValueError("Enter valid dates and an end time after the start time.") from None
    if first > last or first.year < 1900:
        raise ValueError("Choose an ordered date range from 1900 onward.")
    today = datetime.now(IST).date()
    if last >= today:
        latest = today - timedelta(days=1)
        raise ValueError(f"For FYERS bulk, choose an end date of {latest.isoformat()} or earlier (IST).")
    if payload.get("kind") != "nifty" and payload.get("provider") != "fyers-prime" and interval != "1day":
        previous_year = today.year - 1
        day = min(today.day, monthrange(previous_year, today.month)[1])
        earliest = date(previous_year, today.month, day)
        if first < earliest:
            raise ValueError(f"FYERS Standard only provides the latest year of intraday history. "
                             f"Choose a start date of {earliest.isoformat()} or later.")
    if opening.microsecond or closing.microsecond:
        raise ValueError("Use whole seconds for the daily time window.")
    return interval, first, last, opening, closing


def assemble_fyers_plan(payload, catalog):
    interval, first, last, opening, closing = fyers_period(payload)
    provider = "fyers-prime" if payload.get("provider") == "fyers-prime" else "fyers"
    kind = payload.get("kind", "stocks")
    if kind == "nifty":
        return plan_nifty(payload, interval, first, last, opening, closing, provider)
    if not isinstance(kind, str) or kind not in CASH_MARKETS:
        raise ValueError("Choose NSE stocks, NSE spot indices, or NIFTY futures and options.")
    if provider == "fyers-prime":
        earliest = date(1998, 1, 1) if interval == "1day" else date(2017, 12, 4)
        if first < earliest:
            raise ValueError(f"Choose a FYERS Prime start date of {earliest.isoformat()} or later for this timeframe.")
    elif (last - first).days >= 366:
        raise ValueError("Choose up to 366 calendar days per FYERS bulk job.")
    selected = exact_instruments(payload, catalog, kind)
    group = group_size(provider, interval)
    batches = ceil(len(selected) / group)
    span_days = batch_span_days(interval, kind)
    spans = []
    start = first
    while start <= last:
        end = min(last, start + timedelta(days=span_days - 1))
        spans.append({
            "fromDate": start.isoformat(), "toDate": end.isoformat(),
            "fromTime": opening.isoformat(), "toTime": closing.isoformat(),
            "calls": 1, "group": group, "batches": batches,
        })
        start = end + timedelta(days=1)
    plan = {
        "provider": provider, "instruments": selected, "spans": spans,
        "batches": len(spans) * batches, "calls": len(spans) * len(selected),
        "interval": interval, "fromDate": first.isoformat(), "toDate": last.isoformat(),
    }
    if kind == "indices":
        plan["kind"] = kind
    return plan


def contract_items(entries, limit):
    if not isinstance(entries, list) or not 1 <= len(entries) <= limit:
        raise ValueError(f"Choose 1 to {limit:,} NIFTY contracts.")
    contracts = {}
    for item in entries:
        if not isinstance(item, dict) or item.get("exchange") != "NSE":
            raise ValueError("Choose verified NSE NIFTY contracts.")
        expiry = read_date(item.get("expiry"), "NIFTY expiry")
        verified = nifty_contract(item.get("instrument"), expiry)
        contracts[verified["instrument"]] = verified
    return list(contracts.values())


def contract_start(provider, today, expiry, interval):
    if expiry < today:
        return archive_start(provider, today)
    if provider == "fyers-prime":
        return date(1998, 1, 1) if interval == "1day" else date(2017, 12, 4)
    return years_ago(today, 5 if interval == "1day" else 1)


def plan_nifty(payload, interval, first, last, opening, closing, provider):
    today = datetime.now(IST).date()
    selected = sorted(contract_items(payload.get("instruments"), MAX_INSTRUMENTS),
                      key=lambda item: item["expiry"])
    group = group_size(provider, interval)
    span_days = batch_span_days(interval, "nifty")
    spans = []
    offset = clipped = expired_calls = calls = 0
    for day, entries in groupby(selected, key=lambda item: item["expiry"]):
        count = len(list(entries))
        expiry = date.fromisoformat(day)
        start = max(first, contract_start(provider, today, expiry, interval))
        end = min(last, expiry)
        if start > end:
            raise ValueError(f"The requested dates have no available overlap with NIFTY expiry {day}. Adjust the dates or remove that expiry.")
        if start != first:
            clipped += count
        while start <= end:
            stop = min(end, start + timedelta(days=span_days - 1))
            spans.append({
                "fromDate": start.isoformat(), "toDate": stop.isoformat(),
                "fromTime": opening.isoformat(), "toTime": closing.isoformat(),
                "calls": 1, "group": group, "batches": ceil(count / group),
                "offset": offset, "count": count,
            })
            calls += count
            if expiry < today:
                expired_calls += count
            start = stop + timedelta(days=1)
        offset += count
    return {
        "provider": provider, "kind": "nifty", "instruments": selected, "spans": spans,
        "batches": sum(span["batches"] for span in spans), "calls": calls, "expiredCalls": expired_calls,
        "clippedContracts": clipped, "interval": interval, "fromDate": first.isoformat(), "toDate": last.isoformat(),
    }


def export_fyers_batch(payload):
    interval, first, last, opening, closing = fyers_period(payload)
    kind = payload.get("kind", "stocks")
    span_days = batch_span_days(interval, kind)
    if (last - first).days >= span_days:
        raise ValueError(f"Choose up to {span_days} calendar days per FYERS batch.")
    entries = payload.get("instruments")
    provider = payload.get("provider", "fyers")
    limit = group_size(provider, interval)
    nifty = kind == "nifty"
    if not isinstance(entries, list) or not 1 <= len(entries) <= limit:
        raise ValueError("Use a batch from the FYERS bulk planner.")
    if nifty:
        contracts = contract_items(entries, limit)
    else:
        if not isinstance(kind, str) or kind not in CASH_MARKETS:
            raise ValueError("Choose NSE stocks, NSE spot indices, or NIFTY futures and options.")
        code_pattern = INDEX_CODE if kind == "indices" else STOCK_CODE
        contracts = []
        codes = set()
        for item in entries:
            if not isinstance(item, dict) or item.get("exchange") != "NSE":
                raise ValueError("Choose NSE instruments for this market.")
            code = item.get("instrument")
            if not isinstance(code, str) or not code_pattern.fullmatch(code) or code in codes:
                raise ValueError("Use verified FYERS symbols for this market from the bulk planner.")
            codes.add(code)
            contracts.append({"instrument": code})

    app_id, token = fyers_credentials(payload)
    daily = interval == "1day"
    start = datetime.combine(first, time.min if daily else opening)
    end = datetime.combine(last + timedelta(days=1), time.min) if daily else datetime.combine(last, closing)

    today = datetime.now(IST).date()

    def fetch(contract):
        code = contract["instrument"]
        symbol = f"NSE:{code}"
        history_options = {"calendar_dates": True}
        if nifty:
            expiry = date.fromisoformat(contract["expiry"])
            if last > expiry or first < contract_start(provider, today, expiry, interval):
                raise BrokerError(f"{symbol} is outside the available range for this FYERS plan. Update the job dates.")
            history_options.update(expired=expiry < today, include_oi=True)
        try:
            with requests.Session() as session:
                rows = historical_candles(
                    session, app_id, token, symbol, RESOLUTIONS[interval], start, end, **history_options,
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
        except (FyersRateLimited, FyersUnavailable):
            raise
        except BrokerError as error:
            raise BrokerError(f"{symbol}, {interval}, {first} to {last}. {error}") from None
        output = io.StringIO(newline="")
        writer = csv.writer(output)
        writer.writerow((*CSV_COLUMNS, *CONTRACT_COLUMNS) if nifty else CSV_COLUMNS)
        metadata = [contract[key] for key in ("expiry", "product", "strike", "side")] if nifty else [None]
        for stamp, values in sorted(bars.items()):
            writer.writerow((stamp.replace(tzinfo=IST).isoformat(), "NSE", symbol, interval, *values, *metadata))
        return f"NSE_{code}_{interval}_{first}_{last}.csv", output.getvalue().encode(), len(bars)

    with ThreadPoolExecutor(max_workers=len(contracts)) as workers:
        files = list(workers.map(fetch, contracts))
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
