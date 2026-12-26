"""Six calendar months of verified NIFTY expiries and expiry-day strike listings."""

import csv
import io
import json
from calendar import monthrange
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from threading import Lock
from time import monotonic
from zipfile import BadZipFile, ZipFile
from zoneinfo import ZoneInfo

import certifi
import requests

from breeze import normalize_strike


ARCHIVES = "https://nsearchives.nseindia.com/content/fo"
SEED = Path(__file__).with_name("nifty_expiries.json")
IST = ZoneInfo("Asia/Kolkata")


def six_months_earlier(day: date) -> date:
    year, month = divmod(day.year * 12 + day.month - 1 - 6, 12)
    return date(year, month + 1, min(day.day, monthrange(year, month + 1)[1]))


def tuesdays(start: date, end: date):
    day = start + timedelta(days=(1 - start.weekday()) % 7)
    while day <= end:
        yield day
        day += timedelta(weeks=1)


def read_expiring_contracts(content: bytes, day: date) -> dict | None:
    stamp = day.isoformat()
    strikes = {"CE": set(), "PE": set()}
    monthly = False
    with ZipFile(io.BytesIO(content)) as archive:
        member, = (name for name in archive.namelist() if name.lower().endswith(".csv"))
        with archive.open(member) as file:
            for row in csv.DictReader(io.TextIOWrapper(file, encoding="utf-8-sig")):
                if row["TradDt"] != stamp or row["Sgmt"] != "FO" or row["TckrSymb"] != "NIFTY":
                    continue
                expiry = row["FininstrmActlXpryDt"] or row["XpryDt"]
                if expiry != stamp:
                    continue
                if row["FinInstrmTp"] == "IDF":
                    monthly = True
                elif row["FinInstrmTp"] == "IDO" and row["OptnTp"] in strikes:
                    strikes[row["OptnTp"]].add(normalize_strike(row["StrkPric"]))
    if not any(strikes.values()):
        return None
    return {
        "expiry": stamp,
        "cycle": "monthly" if monthly else "weekly",
        "strikes": {side: sorted(values, key=Decimal) for side, values in strikes.items()},
    }


def fetch_week(nominal_expiry: date) -> dict | None:
    # NSE's holiday rule shifts an expiry backwards within its week. Accept only
    # an exchange report whose trade date equals the actual contract expiry.
    deadline = monotonic() + 16
    for offset in range(7):
        day = nominal_expiry - timedelta(days=offset)
        url = f"{ARCHIVES}/BhavCopy_NSE_FO_0_0_0_{day:%Y%m%d}_F_0000.csv.zip"
        remaining = deadline - monotonic()
        if remaining <= 0:
            break
        try:
            response = requests.get(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/zip"},
                                    timeout=(min(4, remaining), min(10, remaining)), verify=certifi.where())
            if response.status_code in {404, 403}:
                continue
            response.raise_for_status()
            record = read_expiring_contracts(response.content, day)
            if record:
                return record
        except (requests.RequestException, BadZipFile, KeyError, ValueError, UnicodeError, csv.Error):
            continue
    return None


class HistoricalCatalog:
    def __init__(self):
        self.lock = Lock()
        self.records = json.loads(SEED.read_text()) if SEED.exists() else {}
        self.retry_at = {}

    def get(self, today: date | None = None) -> dict:
        today = today or datetime.now(IST).date()
        start = six_months_earlier(today)
        weeks = list(tuesdays(start, today - timedelta(days=1)))
        keys = [day.isoformat() for day in weeks]
        with self.lock:
            missing = [
                day for day, key in zip(weeks, keys)
                if key not in self.records and monotonic() >= self.retry_at.get(key, 0)
            ][-6:]
            if missing:
                with ThreadPoolExecutor(max_workers=6) as pool:
                    for day, record in zip(missing, pool.map(fetch_week, missing)):
                        key = day.isoformat()
                        if record:
                            self.records[key] = record
                        else:
                            self.retry_at[key] = monotonic() + 15 * 60
            selected = {
                self.records[key]["expiry"]: self.records[key]
                for key in keys if key in self.records and self.records[key]["expiry"] >= start.isoformat()
            }
            return {
                "options": dict(sorted(selected.items(), reverse=True)),
                "futures": sorted((day for day, row in selected.items() if row["cycle"] == "monthly"), reverse=True),
                "unavailable_weeks": sum(key not in self.records for key in keys),
                "from_date": start.isoformat(),
            }
