"""Build bounded historical requests and export CSV or ZIP files."""

import csv
import io
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from time import monotonic, sleep
from zipfile import ZIP_DEFLATED, ZipFile
from zoneinfo import ZoneInfo

import requests

from breeze import BrokerError, CODE_PATTERN, MASTER_FILES, historical_bars, normalize_strike, open_session
from greeks import GREEK_COLUMNS, parse_inputs, row_greeks


IST = ZoneInfo("Asia/Kolkata")
INTERVALS = {"1second": 1, "1minute": 60, "5minute": 300, "30minute": 1800, "1day": 86400}
FIELDS = ("open", "high", "low", "close", "volume", "open_interest")
MAX_WINDOWS = 90
WIRE_FORMAT = "%Y-%m-%dT%H:%M:%S.000Z"
REQUEST_LIMIT_MESSAGE = "This export needs too many Breeze requests. Select fewer instruments, shorten the date range, or choose a larger timeframe."
OPTION_RIGHTS = {"CE": "call", "PE": "put"}


@dataclass(frozen=True)
class Download:
    filename: str
    content: bytes
    content_type: str
    candles: int
    instruments: int
    empty: int = 0
    greeks_rows: int = 0
    option_rows: int = 0


@dataclass(frozen=True)
class MarketInstrument:
    exchange: str
    symbol: str
    product: str = "cash"
    expiry: date | None = None
    strike: str = ""
    side: str = ""

    @property
    def label(self) -> str:
        if self.product == "options":
            return f"{self.exchange}_{self.symbol}_OPT_{self.expiry}_{self.strike}_{self.side}"
        if self.expiry is not None:
            return f"{self.exchange}_{self.symbol}_FUT_{self.expiry}"
        return f"{self.exchange}_{self.symbol}"

    def request_fields(self) -> dict:
        fields = {"stock_code": self.symbol, "exch_code": self.exchange, "product_type": self.product}
        if self.expiry is not None:
            fields.update(
                expiry_date=datetime.combine(self.expiry, time(7)).strftime(WIRE_FORMAT),
                right=OPTION_RIGHTS.get(self.side, "others"),
                strike_price=self.strike or "0",
            )
        return fields

    def accepts(self, row: dict, *, verify_cash=False) -> bool:
        if self.expiry is None and not verify_cash:
            return True
        if (
            str(row.get("stock_code", "")).upper() != self.symbol
            or str(row.get("exchange_code", "")).upper() != self.exchange
            or (self.expiry is not None
                and str(row.get("product_type", "")).lower().rstrip("s") != self.product.rstrip("s"))
        ):
            return False
        if self.expiry is None:
            return True
        expiry = str(row.get("expiry_date", "")).strip()
        for pattern in ("%d-%b-%Y", "%d-%b-%y", "%Y-%m-%d"):
            try:
                matches_expiry = datetime.strptime(expiry, pattern).date() == self.expiry
                break
            except ValueError:
                continue
        else:
            return False
        if not matches_expiry or self.product == "futures":
            return matches_expiry
        right = str(row.get("right", "")).lower().strip()
        if right not in {self.side.lower(), OPTION_RIGHTS[self.side]}:
            return False
        try:
            return Decimal(str(row.get("strike_price"))) == Decimal(self.strike)
        except InvalidOperation:
            return False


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


def selection_period(payload: dict):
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
    return interval, first, last, opening, closing, now


def plan(payload: dict):
    interval, first, last, opening, closing, now = selection_period(payload)
    requests_to_make = []
    for pair in windows(first, last, interval, opening, closing, now):
        requests_to_make.append(pair)
        if len(requests_to_make) > MAX_WINDOWS:
            raise ValueError(REQUEST_LIMIT_MESSAGE)
    if not requests_to_make:
        raise ValueError("No elapsed trading time in the selection.")
    return interval, first, last, requests_to_make


def selections(payload: dict, catalog, *, bulk=False) -> list[MarketInstrument]:
    entries = payload.get("instruments", [payload])
    if not isinstance(entries, list) or not entries or not all(isinstance(item, dict) for item in entries):
        raise ValueError("Enter at least one stock or index.")
    if len(entries) > MAX_WINDOWS:
        raise ValueError(REQUEST_LIMIT_MESSAGE)
    result = []
    for item in entries:
        product = item.get("product", "cash")
        if product == "cash":
            exchange = field(item, "exchange")
            if exchange not in MASTER_FILES:
                raise ValueError("Choose NSE or BSE for each cash instrument.")
            symbol = field(item, "instrument")
            if bulk:
                if not CODE_PATTERN.fullmatch(symbol):
                    raise ValueError("Bulk batches require verified Breeze codes.")
            else:
                symbol = catalog.resolve(symbol, exchange)
            result.append(MarketInstrument(exchange, symbol))
        elif product in ("futures", "options"):
            if bulk:
                raise ValueError("Bulk downloads support stocks and spot indices.")
            result.append(nifty_selection(item, product))
        else:
            raise ValueError("Choose stocks and indices, NIFTY futures, or NIFTY options.")
    return result


def nifty_selection(item: dict, product: str) -> MarketInstrument:
    if item.get("exchange", "NFO") != "NFO" or item.get("instrument", "NIFTY") != "NIFTY":
        raise ValueError("Derivatives downloads support NIFTY contracts on NFO.")
    try:
        value = item.get("expiry", "")
        expiry = date.fromisoformat(value)
        if value != expiry.isoformat():
            raise ValueError
    except (TypeError, ValueError):
        raise ValueError("Choose a NIFTY contract expiry in YYYY-MM-DD format.") from None
    if product == "futures":
        if item.get("side") or item.get("strike"):
            raise ValueError("Choose an expiry only for NIFTY futures.")
        return MarketInstrument("NFO", "NIFTY", product, expiry)
    side = item.get("side")
    if side not in ("CE", "PE"):
        raise ValueError("Choose CE or PE for each NIFTY option.")
    strike = normalize_strike(str(item.get("strike", "")).strip())
    return MarketInstrument("NFO", "NIFTY", product, expiry, strike, side)


def contract_period(instrument, request_windows):
    if instrument.expiry is None or request_windows[-1][1].date() <= instrument.expiry:
        return request_windows
    stop = datetime.combine(instrument.expiry + timedelta(days=1), time.min)
    return [(start, min(end, stop)) for start, end in request_windows if start < stop]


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


def collect_bars(session, app_key, token, instrument, interval, request_windows, deadline, *, verify_cash=False, pace=None):
    bars = {}
    contract_fields = instrument.request_fields()
    for start, end in request_windows:
        if deadline is not None and monotonic() >= deadline:
            raise BrokerError("The hosted export ran out of time. Select fewer instruments or shorten the date range.")
        params = {
            **contract_fields,
            "interval": interval,
            "from_date": start.strftime(WIRE_FORMAT),
            "to_date": end.strftime(WIRE_FORMAT),
        }
        try:
            if pace:
                pace()
            for row in historical_bars(session, app_key, token, params):
                if not instrument.accepts(row, verify_cash=verify_cash):
                    raise BrokerError("Breeze returned candles for a different contract.")
                timestamp = datetime.fromisoformat(row["datetime"])
                if timestamp.tzinfo is not None:
                    timestamp = timestamp.astimezone(IST).replace(tzinfo=None)
                if start <= timestamp < end:
                    bars[timestamp] = [numeric(row.get(name)) for name in FIELDS]
        except (KeyError, TypeError, ValueError, AttributeError):
            raise BrokerError("Breeze returned an unreadable historical candle.") from None
    return bars


def csv_content(bars, instrument, interval, greek_inputs=None, spot=None, *, spot_failed=False) -> tuple[bytes, int]:
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    columns = ("exchange", "breeze_code", "timeframe")
    details = (instrument.exchange, instrument.symbol, interval)
    if instrument.expiry is not None:
        columns += ("product_type", "expiry_date", "strike_price", "option_type")
        details += (instrument.product, instrument.expiry, instrument.strike, instrument.side)
    writer.writerow(("timestamp_ist", *columns, *FIELDS, *(GREEK_COLUMNS if greek_inputs else ())))
    calculated = 0
    for timestamp, values in sorted(bars.items()):
        computed = ()
        if greek_inputs:
            spot_value = spot[timestamp][3] if timestamp in spot else ""
            computed = row_greeks(timestamp, values[3], values[4], spot_value, instrument.expiry,
                                  instrument.strike, instrument.side, INTERVALS[interval], greek_inputs,
                                  spot_failed=spot_failed)
            calculated += computed[-1] == "ok"
        writer.writerow((timestamp.replace(tzinfo=IST).isoformat(), *details, *values, *computed))
    return output.getvalue().encode("utf-8"), calculated


def export(payload: dict, catalog, *, time_budget: int | None = None) -> Download:
    deadline = monotonic() + time_budget if time_budget is not None else None
    interval, first, last, request_windows = plan(payload)
    app_key = field(payload, "appKey", 512)
    login_token = field(payload, "loginToken", 512)
    if not app_key.isascii() or any(ord(char) < 33 for char in app_key):
        raise ValueError("Enter the Breeze app key without spaces.")
    bulk = payload.get("bulk") is True
    selected = selections(payload, catalog, bulk=bulk)
    greek_inputs = parse_inputs(payload, interval) if any(item.product == "options" for item in selected) else None
    instruments = {instrument: contract_period(instrument, request_windows) for instrument in dict.fromkeys(selected)}
    window_count = sum(map(len, instruments.values()))
    if not window_count:
        raise ValueError("The trading date range starts after the selected contract expiry.")
    spot_windows = {}
    if greek_inputs:
        for instrument, periods in instruments.items():
            if instrument.product == "options":
                for start, end in periods:
                    spot_windows[start] = max(end, spot_windows.get(start, end))
    if window_count + len(spot_windows) > MAX_WINDOWS:
        raise ValueError(REQUEST_LIMIT_MESSAGE)

    all_bars = {}
    spot = {}
    spot_failed = False
    last_call = float("-inf")

    def pace():
        nonlocal last_call
        sleep(max(0, 0.75 - (monotonic() - last_call)))
        last_call = monotonic()

    with requests.Session() as session:
        if bulk:
            pace()
        token = open_session(session, app_key, login_token)
        for instrument, contract_windows in instruments.items():
            try:
                bars = collect_bars(session, app_key, token, instrument, interval, contract_windows, deadline,
                                    verify_cash=bulk, pace=pace if bulk else None)
            except BrokerError as error:
                if len(selected) > 1:
                    raise BrokerError(f"{instrument.label}: {error}") from None
                raise
            all_bars[instrument] = bars
        if spot_windows and any(bars for item, bars in all_bars.items() if item.product == "options"):
            try:
                spot = collect_bars(session, app_key, token, MarketInstrument("NSE", "NIFTY"),
                                    interval, sorted(spot_windows.items()), deadline, verify_cash=True)
            except BrokerError:
                spot_failed = True

    files = []
    candles = empty = calculated = option_rows = 0
    for instrument, bars in all_bars.items():
        inputs = greek_inputs if instrument.product == "options" else None
        filename = f"{instrument.label}_{interval}_{first}_{last}.csv"
        content, computed = csv_content(bars, instrument, interval, inputs, spot, spot_failed=spot_failed)
        files.append((filename, content))
        candles += len(bars)
        empty += not bars
        calculated += computed
        if inputs:
            option_rows += len(bars)

    if len(selected) == 1:
        filename, content = files[0]
        return Download(filename, content, "text/csv; charset=utf-8", candles, 1, empty, calculated, option_rows)

    output = io.BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED, compresslevel=4) as archive:
        for filename, content in files:
            archive.writestr(filename, content)
    filename = f"breeze_{interval}_{first}_{last}.zip"
    return Download(filename, output.getvalue(), "application/zip", candles, len(instruments), empty, calculated, option_rows)
