"""European Black–Scholes–Merton sensitivities from observed candle closes."""

from dataclasses import dataclass
from datetime import datetime, time, timedelta
from math import erfc, exp, isfinite, log, pi, sqrt


SECONDS_PER_YEAR = 365 * 86400
EXPIRY_CLOSE_IST = time(15, 30)
GREEK_COLUMNS = (
    "spot_close", "time_to_expiry_years", "risk_free_rate_pct", "dividend_yield_pct",
    "implied_volatility_pct", "delta", "gamma", "vega_per_vol_point", "theta_per_calendar_day", "greeks_status",
)


@dataclass(frozen=True)
class GreekInputs:
    rate_pct: float
    yield_pct: float


def parse_inputs(payload: dict, interval: str) -> GreekInputs | None:
    if not payload.get("includeGreeks", False):
        return None
    if payload["includeGreeks"] is not True:
        raise ValueError("Choose whether to include option Greeks.")
    if interval == "1day":
        raise ValueError("Option Greeks require matching intraday option and spot candles.")
    try:
        rate = float(payload["riskFreeRate"])
        dividend_yield = float(payload["dividendYield"])
    except (KeyError, TypeError, ValueError, OverflowError):
        raise ValueError("Enter both annualized percentage assumptions for option Greeks.") from None
    if not -20 <= rate <= 100 or not 0 <= dividend_yield <= 100:
        raise ValueError("Enter a risk-free rate from -20% to 100% and a dividend yield from 0% to 100%.")
    return GreekInputs(rate, dividend_yield)


def normal_cdf(x: float) -> float:
    return 0.5 * erfc(-x / sqrt(2))


def normal_pdf(x: float) -> float:
    return exp(-0.5 * x * x) / sqrt(2 * pi)


def solve_greeks(spot, strike, premium, years, rate, dividend_yield, side):
    """Return IV (%), spot delta/gamma, vega per vol point, theta per calendar day."""
    try:
        carry = exp(-dividend_yield * years)
        discount = exp(-rate * years)
    except OverflowError:
        return "discount_overflow", ()
    discounted_spot, discounted_strike = spot * carry, strike * discount
    call = side == "CE"
    parity = discounted_spot - discounted_strike
    lower, upper = (max(parity, 0), discounted_spot) if call else (max(-parity, 0), discounted_strike)
    price_tolerance = 1e-9 * max(1, spot, strike)
    if premium <= lower + price_tolerance or premium >= upper - price_tolerance:
        return "at_or_outside_price_bounds", ()

    root_t = sqrt(years)
    log_forward_moneyness = log(spot) - log(strike) + (rate - dividend_yield) * years
    # Invert the out-of-the-money leg to avoid subtracting a large intrinsic value.
    time_value = premium - lower
    use_call = parity <= 0

    def terms(vol):
        spread = vol * root_t
        d1 = log_forward_moneyness / spread + spread / 2
        d2 = d1 - spread
        if use_call:
            value = discounted_spot * normal_cdf(d1) - discounted_strike * normal_cdf(d2)
        else:
            value = discounted_strike * normal_cdf(-d2) - discounted_spot * normal_cdf(-d1)
        return value, d1, d2

    low, high = 1e-8, 8.0
    if not terms(low)[0] < time_value <= terms(high)[0]:
        return "iv_outside_solver_range", ()
    for _ in range(52):
        middle = (low + high) / 2
        if terms(middle)[0] < time_value:
            low = middle
        else:
            high = middle
    vol = (low + high) / 2
    _, d1, d2 = terms(vol)
    density = normal_pdf(d1)
    gamma = carry * density / (spot * vol * root_t)
    vega = discounted_spot * density * root_t / 100
    theta = -discounted_spot * density * vol / (2 * root_t)
    if call:
        delta = carry * normal_cdf(d1)
        theta += dividend_yield * discounted_spot * normal_cdf(d1) - rate * discounted_strike * normal_cdf(d2)
    else:
        delta = -carry * normal_cdf(-d1)
        theta += rate * discounted_strike * normal_cdf(-d2) - dividend_yield * discounted_spot * normal_cdf(-d1)
    return "ok", (vol * 100, delta, gamma, vega, theta / 365)


def row_greeks(timestamp, option_close, option_volume, spot_value, expiry, strike, side, interval_seconds, inputs,
               *, spot_failed=False):
    at = timestamp + timedelta(seconds=interval_seconds)
    expiry_at = datetime.combine(expiry, EXPIRY_CLOSE_IST)
    years = (expiry_at - at).total_seconds() / SECONDS_PER_YEAR
    prefix = (
        spot_value,
        f"{years:.12g}" if years > 0 else "",
        inputs.rate_pct,
        inputs.yield_pct,
    )

    def unavailable(reason):
        return (*prefix, "", "", "", "", "", reason)

    if years <= 0:
        return unavailable("at_or_after_expiry")
    if at.date() != timestamp.date() or at.time() > EXPIRY_CLOSE_IST:
        return unavailable("outside_spot_close")
    if spot_failed:
        return unavailable("spot_request_failed")
    if not spot_value:
        return unavailable("missing_matching_spot")
    try:
        spot, premium = float(spot_value), float(option_close)
    except (ValueError, OverflowError):
        return unavailable("invalid_close")
    if not isfinite(spot) or not isfinite(premium) or spot <= 0 or premium <= 0:
        return unavailable("invalid_close")
    try:
        volume = float(option_volume)
    except (ValueError, OverflowError):
        return unavailable("missing_option_volume")
    if not isfinite(volume) or volume <= 0:
        return unavailable("no_option_trade")

    result, values = solve_greeks(spot, float(strike), premium, years, inputs.rate_pct / 100,
                                  inputs.yield_pct / 100, side)
    return (*prefix, *(f"{value:.12g}" for value in values), result) if values else unavailable(result)
