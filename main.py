"""Run the local Breeze CSV downloader."""

import argparse
import gzip
import json
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import BoundedSemaphore, Lock
from urllib.parse import parse_qs, urlsplit

from breeze import BrokerError, Catalog, MASTER_FILES
from bulk import assemble_plan
from comparison import compare_candles
from fyers import FyersRateLimited, check_prime, exchange_auth_code
from fyers_bulk import FYERS_PROVIDERS, FyersStockCatalog, assemble_fyers_plan, export_fyers_batch
from history import export
from nse_history import HistoricalCatalog


STATIC = Path(__file__).resolve().parent / "static"
FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/app.css": ("app.css", "text/css; charset=utf-8"),
    "/bulk.js": ("bulk.js", "text/javascript; charset=utf-8"),
    "/fyers-login.js": ("fyers-login.js", "text/javascript; charset=utf-8"),
    "/fyers/callback": ("fyers-callback.html", "text/html; charset=utf-8"),
    "/vendor/fflate.js": ("vendor/fflate.js", "text/javascript; charset=utf-8"),
}


def make_routes(catalog=None, *, hosted=False):
    catalog = catalog if catalog is not None else Catalog()
    historical = HistoricalCatalog()
    fyers_stocks = FyersStockCatalog()
    download_slot = Lock()
    prime_slots = BoundedSemaphore(6)

    class Routes:
        def setup(self):
            super().setup()
            if not hosted:
                self.connection.settimeout(15)

        def log_message(self, *_):
            pass

        def send(self, status, content_type, body, headers=()):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'")
            for key, value in headers:
                self.send_header(key, value)
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def json(self, status, value):
            self.send(status, "application/json; charset=utf-8", json.dumps(value).encode())

        def authorized(self, write=False):
            host = self.headers.get("Host")
            if hosted:
                scheme = "https"
                allowed = bool(host) and self.headers.get("X-Forwarded-Proto") == "https"
            else:
                scheme = "http"
                port = self.server.server_port
                allowed = host in {f"127.0.0.1:{port}", f"localhost:{port}"}
            if not allowed or (write and self.headers.get("Origin") != f"{scheme}://{host}"):
                self.json(HTTPStatus.FORBIDDEN, {"error": "Open the downloader address directly."})
                return False
            return True

        def do_GET(self):
            if not self.authorized():
                return
            url = urlsplit(self.path)
            path = url.path.removesuffix(".py") if hosted else url.path
            if path in FILES:
                filename, content_type = FILES[path]
                self.send(HTTPStatus.OK, content_type, (STATIC / filename).read_bytes())
            elif path == "/api/instruments":
                params = parse_qs(url.query)
                query = params.get("q", [""])[0][:120]
                exchange = params.get("exchange", ["NSE"])[0]
                provider = params.get("provider", ["breeze"])[0]
                if provider in FYERS_PROVIDERS:
                    if exchange != "NSE":
                        self.json(HTTPStatus.BAD_REQUEST, {"error": "FYERS downloads support NSE stocks."})
                        return
                    try:
                        self.json(HTTPStatus.OK, fyers_stocks.search(query))
                    except BrokerError as error:
                        self.json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
                    return
                if provider != "breeze":
                    self.json(HTTPStatus.BAD_REQUEST, {"error": "Choose a supported data source."})
                    return
                if exchange not in MASTER_FILES:
                    self.json(HTTPStatus.BAD_REQUEST, {"error": "Choose NSE or BSE."})
                    return
                try:
                    self.json(HTTPStatus.OK, catalog.search(query, exchange))
                except BrokerError as error:
                    self.json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
            elif path == "/api/contracts":
                try:
                    history_requested = parse_qs(url.query).get("history") == ["1"]
                    self.json(HTTPStatus.OK, historical.get() if history_requested else catalog.contracts())
                except BrokerError as error:
                    self.json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
            else:
                self.json(HTTPStatus.NOT_FOUND, {"error": "Page not found."})

        def do_POST(self):
            if not self.authorized(write=True):
                return
            path = urlsplit(self.path).path
            path = path.removesuffix(".py") if hosted else path
            if path not in {"/api/download", "/api/bulk-plan", "/api/compare", "/api/fyers-token"}:
                self.json(HTTPStatus.NOT_FOUND, {"error": "Page not found."})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                max_bytes = 262144 if path == "/api/bulk-plan" else 65536
                if not 0 < length <= max_bytes or self.headers.get_content_type() != "application/json":
                    raise ValueError
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict):
                    raise ValueError
            except (ValueError, UnicodeError, TimeoutError):
                self.json(HTTPStatus.BAD_REQUEST, {"error": "Invalid export request."})
                return
            provider = payload.get("provider", "breeze")
            is_fyers = isinstance(provider, str) and provider in FYERS_PROVIDERS
            if path in {"/api/download", "/api/bulk-plan"} and not is_fyers and provider != "breeze":
                self.json(HTTPStatus.BAD_REQUEST, {"error": "Choose a supported data source."})
                return
            if path == "/api/download" and is_fyers and payload.get("bulk") is not True:
                self.json(HTTPStatus.BAD_REQUEST, {"error": "Prepare the FYERS download through its resumable downloader."})
                return
            if path == "/api/bulk-plan":
                try:
                    plan = (assemble_fyers_plan(payload, fyers_stocks) if is_fyers
                            else assemble_plan(payload, catalog))
                    self.json(HTTPStatus.OK, plan)
                except ValueError as error:
                    self.json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
                except BrokerError as error:
                    self.json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
                return
            is_prime_bulk = provider == "fyers-prime" and payload.get("bulk") is True
            slot = prime_slots if is_prime_bulk else download_slot
            needs_slot = path != "/api/fyers-token"
            if needs_slot and not slot.acquire(blocking=False):
                self.json(HTTPStatus.CONFLICT, {"error": "A download is already running in this app."})
                return
            try:
                if path == "/api/fyers-token":
                    self.json(HTTPStatus.OK, {"access_token": exchange_auth_code(payload)})
                    return
                if path == "/api/compare":
                    content, summary = compare_candles(payload, catalog)
                    self.send(HTTPStatus.OK, "application/zip", content, (
                        ("Content-Disposition", 'attachment; filename="breeze-fyers-comparison.zip"'),
                        ("X-Comparison-Summary", json.dumps(summary)),
                    ))
                    return
                if is_prime_bulk and payload.get("verifyPrime") is True:
                    check_prime(payload)
                    self.json(HTTPStatus.OK, {"prime": True})
                    return
                if payload.get("bulk") is True and is_fyers:
                    result = export_fyers_batch(payload)
                else:
                    result = export(payload, catalog, time_budget=240 if hosted else None)
            except ValueError as error:
                self.json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            except FyersRateLimited as error:
                self.send(HTTPStatus.TOO_MANY_REQUESTS, "application/json; charset=utf-8",
                          json.dumps({"error": str(error)}).encode(), (("Retry-After", str(error.retry_after)),))
            except BrokerError as error:
                self.json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
            else:
                if result.candles == 0 and payload.get("bulk") is not True:
                    self.json(HTTPStatus.NOT_FOUND, {
                        "error": "Breeze returned no candles. Check the instrument, timeframe, and trading dates."
                    })
                else:
                    content = result.content
                    headers = [
                        ("Content-Disposition", f'attachment; filename="{result.filename}"'),
                        ("X-Candle-Count", str(result.candles)),
                        ("X-Instrument-Count", str(result.instruments)),
                        ("X-Empty-Instrument-Count", str(result.empty)),
                        ("X-Greeks-Row-Count", str(result.greeks_rows)),
                        ("X-Option-Row-Count", str(result.option_rows)),
                    ]
                    if (hosted and result.content_type.startswith("text/csv") and len(content) >= 1024
                            and "gzip" in self.headers.get("Accept-Encoding", "")):
                        content = gzip.compress(content, compresslevel=3)
                        headers.extend([("Content-Encoding", "gzip"), ("Vary", "Accept-Encoding")])
                    if hosted and len(content) > 4_000_000:
                        self.json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {
                            "error": "This export is too large for the hosted download. Select fewer instruments or shorten the date range."
                        })
                    else:
                        self.send(HTTPStatus.OK, result.content_type, content, headers)
            finally:
                if needs_slot:
                    slot.release()

    return Routes


def make_server(port: int, catalog=None):
    class Handler(make_routes(catalog), BaseHTTPRequestHandler):
        pass

    return ThreadingHTTPServer(("127.0.0.1", port), Handler)


def main():
    parser = argparse.ArgumentParser(description="Local ICICI Breeze market data downloader")
    parser.add_argument("--port", type=int, default=8765)
    options = parser.parse_args()
    with make_server(options.port) as server:
        print(f"Breeze downloader at http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
