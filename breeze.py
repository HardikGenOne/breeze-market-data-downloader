"""Read-only ICICI Breeze transport and instrument lookup."""

import csv
import io
import re
import time
from dataclasses import asdict, dataclass
from datetime import datetime
from decimal import Decimal
from threading import Lock
from zipfile import BadZipFile, ZipFile

import certifi
import requests


MASTER_URL = "https://directlink.icicidirect.com/MotherAppMaster/SecurityMaster.zip"
CUSTOMER_URL = "https://api.icicidirect.com/breezeapi/api/v1/customerdetails"
HISTORY_URL = "https://breezeapi.icicidirect.com/api/v2/historicalcharts"
MASTER_FILES = {"NSE": "NSEScripMaster.txt", "BSE": "BSEScripMaster.txt"}
SUGGESTED_SYMBOLS = {
    "NSE": ("SBIN", "RELIANCE", "TCS", "INFY", "HDFCBANK", "NIFTY 50"),
    "BSE": ("SBIN", "RELIANCE", "TCS", "INFY", "HDFCBANK", "SENSEX"),
}
CODE_PATTERN = re.compile(r"[A-Z0-9][A-Z0-9._&-]{0,29}")
STRIKE_PATTERN = re.compile(r"[0-9]{1,8}(?:\.[0-9]{1,4})?")
ALIASES = {"BANKNIFTY": "NIFTY BANK", "NIFTY50": "NIFTY 50", "FINNIFTY": "NIFTY FIN SERVICE",
           "MIDCPNIFTY": "NIFTY MID SELECT", "NIFTYMIDCAPSELECT": "NIFTY MID SELECT"}


class BrokerError(RuntimeError):
    pass


@dataclass(frozen=True)
class Instrument:
    exchange: str
    code: str
    symbol: str
    name: str

    def label(self) -> dict:
        return asdict(self)


def search_instruments(instruments, query: str, exchange: str) -> list[dict]:
    query = " ".join(query.upper().split())
    if not query:
        symbols = SUGGESTED_SYMBOLS[exchange]
        suggested = {}
        for item in instruments:
            symbol = item.symbol.upper()
            if item.exchange == exchange and symbol in symbols:
                suggested.setdefault(symbol, item)
        return [suggested[symbol].label() for symbol in symbols if symbol in suggested]
    query = ALIASES.get(query.replace(" ", ""), query)
    matches = []
    for item in instruments:
        if item.exchange != exchange:
            continue
        values = (item.code, item.symbol.upper(), item.name.upper())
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
    return [match[3].label() for match in matches[:10]]


def instrument_master(content: bytes) -> list[Instrument]:
    instruments = {}
    with ZipFile(io.BytesIO(content)) as archive:
        for exchange, filename in MASTER_FILES.items():
            with archive.open(filename) as file:
                reader = csv.DictReader(io.TextIOWrapper(file, encoding="utf-8-sig"), skipinitialspace=True)
                for row in reader:
                    code = (row.get("ShortName") or "").strip().upper()
                    name = (row.get("CompanyName") or "").strip()
                    if not name or not CODE_PATTERN.fullmatch(code):
                        continue
                    symbol = (row.get("ExchangeCode") or "").strip()
                    token = (row.get("Token") or "").strip()
                    if not token or token == "0":
                        continue
                    item = Instrument(exchange, code, symbol or code, name)
                    instruments.setdefault((exchange, code), item)
    return list(instruments.values())


def normalize_strike(value: str) -> str:
    if not STRIKE_PATTERN.fullmatch(value) or Decimal(value) <= 0:
        raise ValueError("Enter a positive NIFTY option strike price.")
    number = format(Decimal(value), "f")
    return number.rstrip("0").rstrip(".") if "." in number else number


def nifty_contract_master(content: bytes) -> dict:
    futures = set()
    options = {}
    with ZipFile(io.BytesIO(content)) as archive, archive.open("FONSEScripMaster.txt") as file:
        rows = csv.DictReader(io.TextIOWrapper(file, encoding="utf-8-sig"), skipinitialspace=True)
        for row in rows:
            product = row["InstrumentName"]
            if row["ShortName"] != "NIFTY" or product not in {"FUTIDX", "OPTIDX"}:
                continue
            expiry = datetime.strptime(row["ExpiryDate"], "%d-%b-%Y").date().isoformat()
            if product == "FUTIDX":
                futures.add(expiry)
            elif row["OptionType"] in {"CE", "PE"}:
                sides = options.setdefault(expiry, {"CE": set(), "PE": set()})
                sides[row["OptionType"]].add(normalize_strike(row["StrikePrice"]))
    return {
        "futures": sorted(futures),
        "options": {
            expiry: {side: sorted(strikes, key=Decimal) for side, strikes in options[expiry].items()}
            for expiry in sorted(options)
        },
    }


def download_master() -> bytes:
    response = requests.get(MASTER_URL, timeout=(8, 35), verify=certifi.where())
    response.raise_for_status()
    return response.content


class Catalog:
    def __init__(self):
        self.lock = Lock()
        self.instruments = []
        self.expires = 0.0
        self.nifty_contracts = None
        self.contracts_expire = 0.0

    def get(self) -> list[Instrument]:
        with self.lock:
            if time.monotonic() < self.expires:
                return self.instruments
            try:
                instruments = instrument_master(download_master())
                if not instruments:
                    raise ValueError
            except (requests.RequestException, BadZipFile, UnicodeError, KeyError, ValueError, csv.Error):
                if self.instruments:
                    return self.instruments
                raise BrokerError("The ICICI instrument list is unavailable. You can still enter a Breeze code directly.") from None
            self.instruments = instruments
            self.expires = time.monotonic() + 8 * 60 * 60
            return self.instruments

    def contracts(self) -> dict:
        with self.lock:
            if self.nifty_contracts is not None and time.monotonic() < self.contracts_expire:
                return self.nifty_contracts
            try:
                contracts = nifty_contract_master(download_master())
                if not contracts["futures"] or not contracts["options"]:
                    raise ValueError
            except (requests.RequestException, BadZipFile, UnicodeError, KeyError, TypeError, ValueError, csv.Error):
                if self.nifty_contracts is not None:
                    return self.nifty_contracts
                raise BrokerError("Listed NIFTY contracts are unavailable. Enter the expiry and strike manually.") from None
            self.nifty_contracts = contracts
            self.contracts_expire = time.monotonic() + 8 * 60 * 60
            return contracts

    def search(self, query: str, exchange: str) -> list[dict]:
        return search_instruments(self.get(), query, exchange)

    def resolve(self, query: str, exchange: str) -> str:
        value = " ".join(query.upper().split())
        try:
            matches = self.search(value, exchange) if value else []
        except BrokerError:
            if CODE_PATTERN.fullmatch(value):
                return value
            raise
        alias = ALIASES.get(value.replace(" ", ""), value)
        for item in matches:
            if alias in (item["code"], item["symbol"].upper(), item["name"].upper()):
                return item["code"]
        if CODE_PATTERN.fullmatch(value) and not matches:
            return value
        raise ValueError("Choose a search result or enter the exact ICICI Breeze stock code.")


def broker_json(session, url, **kwargs) -> dict:
    try:
        response = session.get(
            url, timeout=(8, 25), verify=certifi.where(), allow_redirects=False, **kwargs
        )
    except requests.Timeout:
        raise BrokerError("Breeze timed out. Try again or choose a shorter period.") from None
    except requests.RequestException:
        raise BrokerError("Could not connect to Breeze over HTTPS.") from None
    if response.status_code == 429:
        raise BrokerError("Breeze rate limit reached. Wait a minute and try again.")
    if response.status_code in {401, 403}:
        raise BrokerError("Breeze denied access. Check the app key and use a fresh login session token.")
    if response.status_code != 200:
        raise BrokerError(f"Breeze returned HTTP status {response.status_code}.")
    try:
        result = response.json()
    except ValueError:
        raise BrokerError("Breeze did not return a readable response.") from None
    if not isinstance(result, dict):
        raise BrokerError("Breeze returned an unexpected response.")
    return result


def open_session(session, app_key: str, login_token: str) -> str:
    result = broker_json(session, CUSTOMER_URL, json={"AppKey": app_key, "SessionToken": login_token})
    success = result.get("Success")
    token = success.get("session_token") if isinstance(success, dict) else None
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9+/=]{1,2048}", token):
        raise BrokerError("Breeze could not authenticate. Check the app key and use a fresh login session token.")
    return token


def historical_bars(session, app_key: str, token: str, params: dict) -> list:
    result = broker_json(session, HISTORY_URL, headers={"apikey": app_key, "X-SessionToken": token}, params=params)
    status = str(result.get("Status"))
    rows = result.get("Success")
    error = str(result.get("Error") or "").lower()
    if status == "429" or "rate limit" in error:
        raise BrokerError("Breeze rate limit reached. Wait a minute and try again.")
    if status in {"401", "403"} or "invalid session" in error or "expired" in error:
        raise BrokerError("Breeze denied access. Use a fresh login session token.")
    if status == "200" and not error and isinstance(rows, list):
        return rows
    raise BrokerError("Breeze rejected the historical request. Check the instrument, timeframe and date range.")
