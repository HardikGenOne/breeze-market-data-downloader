"""Plan resumable stock exports in bounded requests."""

from datetime import datetime, timedelta
from math import ceil

from breeze import ALIASES, MASTER_FILES
from history import INTERVALS, field, selection_period


MAX_INSTRUMENTS = 1000
CALLS_PER_BATCH = 24
CANDLES_PER_BATCH = 25_000


def exact_instruments(payload, catalog, *, exchanges=MASTER_FILES, code_label="Breeze"):
    items = payload.get("instruments")
    if not isinstance(items, list) or not items or not all(isinstance(item, dict) for item in items):
        raise ValueError("Enter at least one stock or index for bulk download.")
    if len(items) > MAX_INSTRUMENTS:
        raise ValueError(f"Use up to {MAX_INSTRUMENTS:,} entries per bulk export.")
    candidates = {}
    for item in catalog.get():
        for rank, value in enumerate((item.code, item.symbol, item.name)):
            key = (item.exchange, " ".join(value.upper().split()))
            old = candidates.get(key)
            if old is None or rank < old[0]:
                candidates[key] = (rank, {item.code})
            elif rank == old[0]:
                old[1].add(item.code)
    resolved = {}
    missing = []
    ambiguous = []
    for item in items:
        exchange = field(item, "exchange")
        label = field(item, "instrument")
        if item.get("product", "cash") != "cash" or exchange not in exchanges:
            supported = "NSE stocks" if code_label == "FYERS" else "NSE and BSE stocks and spot indices"
            raise ValueError(f"{code_label} bulk downloads support {supported}.")
        value = " ".join(label.upper().split())
        if code_label == "FYERS":
            value = value.removeprefix("NSE:")
        match = candidates.get((exchange, ALIASES.get(value.replace(" ", ""), value)))
        if match and len(match[1]) == 1:
            instrument, = match[1]
            resolved[(exchange, instrument)] = {"exchange": exchange, "instrument": instrument}
        elif match:
            ambiguous.append(f"{exchange} {label}")
        else:
            missing.append(f"{exchange} {label}")
    if ambiguous:
        examples = ", ".join(ambiguous[:8])
        raise ValueError(f"Use exact {code_label} codes for {len(ambiguous)} ambiguous entries: {examples}.")
    if missing:
        examples = ", ".join(missing[:8])
        raise ValueError(f"Correct {len(missing)} unrecognized entries before starting: {examples}.")
    return list(resolved.values())


def assemble_plan(payload, catalog):
    interval, first, last, opening, closing, now = selection_period(payload)
    if opening.microsecond or closing.microsecond:
        raise ValueError("Use whole seconds for the daily time window.")
    instruments = exact_instruments(payload, catalog)
    step = INTERVALS[interval]
    spans = []

    def span(start, end, from_time, to_time, calls, candles):
        group = min(CALLS_PER_BATCH // calls, CANDLES_PER_BATCH // candles)
        batches = ceil(len(instruments) / group)
        spans.append({
            "fromDate": start.isoformat(), "toDate": end.isoformat(),
            "fromTime": from_time.isoformat(), "toTime": to_time.isoformat(),
            "calls": calls, "group": group, "batches": batches,
        })

    if interval == "1day":
        start = first
        while start <= last:
            end = min(last, start + timedelta(days=998))
            span(start, end, opening, closing, 1, (end - start).days + 1)
            start = end + timedelta(days=1)
    else:
        seconds = int((datetime.combine(first, closing) - datetime.combine(first, opening)).total_seconds())
        calls = ceil(seconds / (999 * step))
        candles = ceil(seconds / step)
        days_per_span = min(CALLS_PER_BATCH // calls, CANDLES_PER_BATCH // candles)
        start = first
        while start <= last:
            if start == now.date():
                end_time = min(closing, now.time())
                if end_time <= opening:
                    break
            else:
                end_time = closing
            if days_per_span and end_time == closing:
                end = min(last, start + timedelta(days=days_per_span - 1))
                if end == now.date() and now.time() < closing and start < end:
                    end -= timedelta(days=1)
                days = (end - start).days + 1
                span(start, end, opening, closing, calls * days, candles * days)
            else:
                end = start
                first_at = datetime.combine(start, opening)
                stop = datetime.combine(start, end_time)
                width = timedelta(seconds=step * min(CALLS_PER_BATCH * 999, CANDLES_PER_BATCH))
                while first_at < stop:
                    end_at = min(first_at + width, stop)
                    duration = (end_at - first_at).total_seconds()
                    span(start, end, first_at.time(), end_at.time(), ceil(duration / (step * 999)),
                         ceil(duration / step))
                    first_at = end_at
            start = end + timedelta(days=1)
    if not spans:
        raise ValueError("No elapsed trading time in the selection.")
    batches = sum(item["batches"] for item in spans)
    calls = sum(item["calls"] for item in spans) * len(instruments) + batches
    return {
        "instruments": instruments, "spans": spans, "batches": batches, "calls": calls,
        "interval": interval, "fromDate": first.isoformat(), "toDate": last.isoformat(),
    }
