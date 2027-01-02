"""Discover listed and expired NIFTY futures and options through FYERS."""

import csv
import io
import re
from calendar import monthrange
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from threading import Lock
from time import monotonic

import certifi
import requests

from fyers import IST, BrokerError, fyers_credentials, fyers_get, historical_candles, rejection_message


MASTER_URL = "https://public.fyers.in/sym_details/NSE_FO.csv"
ARCHIVE_URL = "https://api-t1.fyers.in/data/history/fno/expired"
UNDERLYING = "NSE:NIFTY50-INDEX"
ARCHIVE_START = date(2018, 10, 10)
MONTHS = ("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC")
WEEKLY_MONTHS = "123456789OND"


def years_ago(day, years):
    year = day.year - years
    return date(year, day.month, min(day.day, monthrange(year, day.month)[1]))


def archive_start(provider, today):
    return ARCHIVE_START if provider == "fyers-prime" else max(ARCHIVE_START, years_ago(today, 2))


def read_date(raw, label):
    if not isinstance(raw, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        raise ValueError(f"Choose a valid {label}.")
    try:
        return date.fromisoformat(raw)
    except ValueError:
        raise ValueError(f"Choose a valid {label}.") from None


def nifty_contract(symbol, expiry):
    if not isinstance(symbol, str):
        raise ValueError("Choose a verified NIFTY contract.")
    code = symbol.removeprefix("NSE:")
    month_prefix = f"NIFTY{expiry.year % 100:02}{MONTHS[expiry.month - 1]}"
    weekly_prefix = f"NIFTY{expiry.year % 100:02}{WEEKLY_MONTHS[expiry.month - 1]}{expiry.day:02}"
    if code == month_prefix + "FUT":
        product, cycle, strike, side = "futures", "monthly", "", ""
    else:
        for prefix, cycle in ((month_prefix, "monthly"), (weekly_prefix, "weekly")):
            if code.startswith(prefix):
                match = re.fullmatch(r"([0-9]{1,8}(?:\.[0-9]{1,2})?)(CE|PE)", code[len(prefix):])
                if match:
                    strike, side = match.groups()
                    product = "options"
                    break
        else:
            raise ValueError("Choose a verified NIFTY contract for that expiry.")
    return {"exchange": "NSE", "instrument": code, "expiry": expiry.isoformat(),
            "product": product, "cycle": cycle, "strike": strike, "side": side}


class ListedNifty:
    def __init__(self):
        self.lock = Lock()
        self.contracts = {}
        self.expires = 0

    def get(self, today):
        with self.lock:
            if monotonic() >= self.expires:
                try:
                    self.contracts = self.load()
                except BrokerError:
                    if not self.contracts:
                        raise
                    self.expires = monotonic() + 60
                else:
                    self.expires = monotonic() + 3600
            return {day: contracts for day, contracts in self.contracts.items() if day >= today.isoformat()}

    def load(self):
        try:
            result = requests.get(MASTER_URL, timeout=(8, 40), verify=certifi.where(), allow_redirects=False)
            if result.status_code != 200:
                raise ValueError
            contracts = {}
            for row in csv.reader(io.StringIO(result.content.decode("utf-8-sig"))):
                if len(row) < 14 or row[13] != "NIFTY" or not row[8].isdigit():
                    continue
                expiry = datetime.fromtimestamp(int(row[8]), IST).date()
                try:
                    contract = nifty_contract(row[9], expiry)
                except ValueError:
                    continue
                contracts.setdefault(contract["expiry"], {})[contract["instrument"]] = contract
            if contracts:
                return contracts
        except (requests.RequestException, ValueError, OverflowError, OSError, csv.Error):
            pass
        raise BrokerError("The listed FYERS NIFTY contracts are unavailable. Try loading expiries again.")


def expiry_list(contracts):
    return [
        {"date": day, "futures": any(item["product"] == "futures" for item in items.values()),
         "cycle": next((item["cycle"] for item in items.values() if item["product"] == "options"), "")}
        for day, items in sorted(contracts.items())
    ]


def archive_data(payload, action, params):
    app_id, token = fyers_credentials(payload)
    with requests.Session() as session:
        result = fyers_get(session, f"{ARCHIVE_URL}/{action}", app_id, token, params={"symbol": UNDERLYING, **params})
    if result.get("s") == "no_data":
        return {}
    if result.get("s") != "ok" or not isinstance(result.get("data"), dict):
        raise BrokerError(rejection_message(200, result, app_id, token))
    return result["data"]


def contract_lookup(payload, listed):
    today = datetime.now(IST).date()
    source = payload.get("source")
    action = payload.get("action")
    if action not in ("expiries", "contracts") or source not in ("listed", "expired"):
        raise ValueError("Choose listed or expired NIFTY contracts.")
    if source == "listed":
        available = listed.get(today)
        if action == "expiries":
            return {"expiries": expiry_list(available)}
        day = read_date(payload.get("expiry"), "expiry date")
        return {"contracts": list(available.get(day.isoformat(), {}).values())}

    earliest = archive_start(payload.get("provider"), today)
    if action == "expiries":
        year = payload.get("year")
        if type(year) is not int or not earliest.year <= year <= today.year:
            raise ValueError(f"Choose a year from {earliest.year} to {today.year} for this FYERS plan.")
        start = max(earliest, date(year, 1, 1))
        end = min(today - timedelta(days=1), date(year, 12, 31))
        if start > end:
            return {"expiries": []}
        data = archive_data(payload, "expiry-dates", {
            "date_format": 1, "range_from": start.isoformat(), "range_to": end.isoformat(),
        })
        expiries = data.get("expiry_dates", {})
        try:
            futures = {read_date(day, "FYERS futures expiry") for day in expiries.get("futures", [])}
            options = {read_date(day, "FYERS options expiry") for day in expiries.get("options", [])}
        except (ValueError, TypeError, AttributeError):
            raise BrokerError("FYERS returned unreadable expiry dates.") from None
        return {"expiries": [
            {"date": day.isoformat(), "futures": day in futures,
             "cycle": ("monthly" if day in futures else "weekly") if day in options else ""}
            for day in sorted(futures | options, reverse=True) if start <= day <= end
        ]}

    expiry = read_date(payload.get("expiry"), "expiry date")
    if not earliest <= expiry < today:
        raise ValueError(f"Choose an expired contract between {earliest.isoformat()} and yesterday (IST).")
    data = archive_data(payload, "underlying-symbols", {"expiry_date": expiry.isoformat()})
    if data and data.get("expiry_date") != expiry.isoformat():
        raise BrokerError("FYERS returned contracts for a different expiry.")
    contracts = data.get("contracts", {})
    try:
        result = [nifty_contract(symbol, expiry)
                  for product in ("futures", "options") for symbol in contracts.get(product, [])]
    except (ValueError, TypeError, AttributeError):
        raise BrokerError("FYERS returned unreadable NIFTY contract symbols.") from None
    return {"contracts": list({item["instrument"]: item for item in result}.values())}


def historical_atm(payload):
    """Freeze an expiry's strike selection using its actual daily spot close."""
    if payload.get("provider") != "fyers-prime":
        raise ValueError("The historical ATM archive requires FYERS Prime.")
    expiry = read_date(payload.get("expiry"), "expiry date")
    if not date(2020, 1, 1) <= expiry < datetime.now(IST).date():
        raise ValueError("Choose an expired NIFTY expiry from January 2020 onward.")
    cycle = payload.get("cycle")
    if cycle not in ("weekly", "monthly"):
        raise ValueError("Choose weekly or monthly expiries.")
    entries = contract_lookup({**payload, "source": "expired", "action": "contracts"}, None)["contracts"]
    all_options = [item for item in entries if item["product"] == "options"]
    options = [item for item in all_options if item["cycle"] == cycle]
    if not options:
        # The futures list may be incomplete. Establish the cycle from the
        # verified option symbols themselves.
        actual_cycles = {item["cycle"] for item in all_options}
        if actual_cycles in ({"weekly"}, {"monthly"}):
            return {"expiry": expiry.isoformat(), "cycle": cycle, "excluded": True,
                    "actual_cycle": next(iter(actual_cycles))}
        raise BrokerError(f"FYERS returned no verified option symbols for {expiry}. The expiry has not been skipped.")
    app_id, token = fyers_credentials(payload)
    with requests.Session() as session:
        rows = historical_candles(session, app_id, token, UNDERLYING, "D",
            datetime.combine(expiry, time.min), datetime.combine(expiry + timedelta(days=1), time.min),
            calendar_dates=True)
    closes = [values[3] for stamp, values in rows if stamp.date() == expiry]
    if len(closes) != 1 or closes[0] is None or closes[0] <= 0:
        raise BrokerError(f"No unique positive NIFTY spot close for {expiry}. The expiry has not been skipped.")
    close = Decimal(str(closes[0]))
    by_strike = {}
    for item in options:
        strike = Decimal(item["strike"])
        if strike <= 0:
            raise BrokerError(f"Invalid listed strike for {expiry}.")
        sides = by_strike.setdefault(strike, {})
        if item["side"] in sides and sides[item["side"]]["instrument"] != item["instrument"]:
            raise BrokerError(f"Ambiguous option symbol for {expiry}, strike {strike}.")
        sides[item["side"]] = item
    strikes = sorted(by_strike)
    atm = min(strikes, key=lambda strike: (abs(strike - close), strike))
    center = strikes.index(atm)
    low, high = max(0, center - 20), min(len(strikes), center + 21)
    selected = []
    missing = []
    for strike in strikes[low:high]:
        for side in ("CE", "PE"):
            item = by_strike[strike].get(side)
            if item:
                selected.append(item)
            else:
                missing.append({"strike": str(strike), "side": side})
    return {"expiry": expiry.isoformat(), "cycle": cycle, "spot_close": str(close),
            "atm": str(atm), "below": center - low, "above": high - center - 1,
            "missing": missing, "contracts": selected}
