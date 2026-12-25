# Breeze market data downloader

Run the local app with Python 3.11 or later.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python main.py
```

Open [the downloader](http://127.0.0.1:8765). Enter an ICICI Breeze app key and the API session token from the Breeze login redirect. Choose NSE or BSE, then type or paste stock and index names, exchange symbols, or Breeze codes separated by commas or new lines. Autocomplete searches the entry at the cursor, so you can choose a match without replacing the rest of the list. Select a timeframe and date range, then click **Download ZIP**. To mix exchanges, click **Add** for the first exchange's list before switching exchanges and entering the next list.

Intraday time inputs apply to each selected date in India Standard Time. The end time is exclusive. One instrument downloads as a CSV. A ZIP contains one CSV per distinct exchange and instrument. All files use the same timeframe and date range and include IST timestamps, OHLC, volume and open interest when Breeze supplies it. If Breeze returns candles for only some instruments, the others have header-only CSV files. Reduce the date range or the number of instruments if the batch exceeds the Breeze request limit.

Choose **NIFTY futures** or **NIFTY options** from **Instrument type** to download a contract on NFO. Pick a listed expiry or enter an expiry date manually for historical contracts. For options, also choose CE (call) or PE (put) and enter or select a strike. Dates after a contract's expiry are skipped. A derivatives CSV includes the contract type and expiry, plus the strike and CE/PE for options. Use **Add** to combine multiple contracts or mix contracts and cash instruments in one ZIP. Available candles and intervals depend on Breeze's historical coverage.

The server binds to loopback and sends credentials to ICICI over verified HTTPS. Credentials are accepted only through the page and are kept in memory while the request runs. CSVs are returned to the browser. Historical availability varies by instrument, exchange and candle interval.

[ICICI Breeze API reference](https://api.icicidirect.com/breezeapi/documents/index.html)

## Vercel

The [production downloader](https://breeze-market-data-downloader.vercel.app/) updates after each successful Vercel deployment from GitHub's `main` branch. Vercel serves the static page and runs the instrument search and download endpoints as Python functions. The hosted page accepts credentials through a same-origin HTTPS request. It requires no Breeze environment variables. Large exports may need to be split into shorter date ranges to fit Vercel function limits.
