# Breeze market data downloader

Run the local app with Python 3.11 or later.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python main.py
```

Open [the downloader](http://127.0.0.1:8765). Enter an ICICI Breeze app key and the API session token from the Breeze login redirect. Choose NSE or BSE, then type or paste stock and index names, exchange symbols, or Breeze codes separated by commas or new lines. Autocomplete searches the entry at the cursor, so you can choose a match without replacing the rest of the list. Select a timeframe and date range, then click **Download ZIP**. To mix exchanges, click **Add** for the first exchange's list before switching exchanges and entering the next list.

Intraday time inputs apply to each selected date in India Standard Time. The end time is exclusive. One instrument downloads as a CSV. A ZIP contains one CSV per distinct exchange and instrument. All files use the same timeframe and date range and include IST timestamps, OHLC, volume and open interest when Breeze supplies it. If Breeze returns candles for only some instruments, the others have header-only CSV files. Reduce the date range or the number of instruments if the batch exceeds the Breeze request limit.

### Bulk stock and index downloads

Paste the list, choose the timeframe and dates, and click **Bulk download**. The planner checks exact symbols, company names and Breeze codes against the instrument list and shows the estimated number of requests before starting. For 500 stocks over six months, **1 day** typically needs 521 Breeze calls, including batch sign-ins. Intraday intervals need more calls. Breeze limits requests to 100 per minute and 5,000 per day. [Breeze API reference](https://api.icicidirect.com/breezeapi/documents/index.html)

Click **Start batches** and keep the tab open. Pause and resume on the same site and browser, entering a fresh token when needed. Completed batches are stored in that browser without saving credentials. The app pauses before a batch would exceed the local daily budget of 5,000 estimated calls. Select **Prepare bulk ZIP** when complete, or **Prepare partial ZIP** for the batches already finished. Then click **Download ZIP file**. For very large archives, select an instrument group under **ZIP contents**. Clear saved batches after downloading if you need the browser storage back.

The ZIP uses the same CSV columns and IST timestamps as a regular cash export, with one file per instrument and one header per file. The merger validates the instrument, timeframe, requested dates, and strict timestamp order across batches. Missing candles are left as gaps. If Breeze confirms no candles for an instrument, its CSV contains the header only. Choose a completed trading day as the end date to avoid partial candles for the current day.

### FYERS bulk stock downloads

Select **FYERS Standard** under **Data source**, paste NSE stock names or symbols, and choose the timeframe and dates. Click **Prepare FYERS download**, then **Start batches**. Enter your FYERS App ID and access token in **FYERS credentials**. Search and planning use the FYERS NSE symbol master. Supported timeframes are 1, 5, or 30 minutes and 1 day. Each job can cover up to 366 calendar days. For intraday candles, choose dates within the latest year ending before today in India.

To generate a token on the website, save the exact Redirect URL shown under **FYERS credentials** in your FYERS non-trading app. Enter the App ID and Secret ID, click **Sign in to FYERS**, and complete 2FA in the FYERS tab. The downloader fills the access token for Standard, Prime, and comparisons. If the tabs cannot communicate, the callback page provides a copy button for **Finish sign-in with the callback URL**. The website keeps sign-in credentials only in the open tab. FYERS requires a fresh login after its daily 6:30 a.m. IST expiry. [FYERS authentication guide](https://fyers.in/api-docs/v3/api/authentication/individual-app/authentication-flow/)

One year of 5-minute candles for 500 stocks uses about 2,000 History API calls. The downloader paces requests below the Standard plan's 50-per-minute data limit. [FYERS rate limits](https://support.fyers.in/portal/en/kb/articles/what-are-the-fyers-api-rate-limits-for-standard-and-prime-plans)

Keep this tab open while running. If you pause or close the tab, reopen the same site in the same browser profile, select **FYERS Standard**, and click **Resume batches**. FYERS and Breeze keep separate saved jobs. When complete, choose **All instruments**, click **Prepare bulk ZIP**, then **Download ZIP file**. Each stock has one chronological IST CSV with a `fyers_symbol` column. Use **Prepare partial ZIP** to export the saved portion while paused.

If a FYERS job has zero saved batches, edit the dates at the top of the page and click **Update dates** in the bulk panel. It keeps the saved stocks, timeframe, and daily time window.

### FYERS Prime multi-year downloads

Select **FYERS Prime** under **Data source**, enter credentials from an active Prime account, and click **Prepare FYERS download**. For example, choose **1 minute** with a start date of **2020-01-01** and an end date before today in India. The planner checks the NSE symbol list and divides the range into requests of up to 100 calendar days. The FYERS profile confirms Prime access each time you start or resume. [FYERS historical coverage and rate limits](https://support.fyers.in/portal/en/kb/articles/what-are-the-fyers-api-rate-limits-for-standard-and-prime-plans)

Prime can run up to six HTTP batches in parallel and paces dispatch at about 400 FYERS calls per minute when responses keep up. A rate-limit response pauses the job and records the cooldown. **Pause** stops scheduling fresh requests and lets in-flight batches finish. The downloader keeps compressed batches in a separate browser store. Resume in the same browser profile with a current token. Multi-year jobs need several gigabytes of available browser storage.

For a large Prime job, select a group under **ZIP contents**, then choose **Prepare bulk ZIP** and **Download ZIP file**. Repeat for each group of up to 25 stocks. Every ZIP contains one chronological CSV per stock, including its full downloaded date range. A recent listing can have a shorter candle history, and a stock absent from the current FYERS master must be resolved before the job can start.

### Compare FYERS and Breeze

Enter your Breeze and FYERS credentials, then open **Compare FYERS and Breeze**. Enter an exact NSE stock symbol such as `SBIN` or `NIFTY 50` and choose 1- or 5-minute candles. The sample can span up to seven calendar days ending before today in India. Obtain the access token using the [FYERS authentication guide](https://fyers.in/api-docs/v3/api/authentication/individual-app/authentication-flow/).

The comparison joins the two feeds by candle start in IST for the 09:15–15:30 session. The ZIP includes CSVs for each feed, a side-by-side CSV showing missing candles and differing fields, and a JSON summary. It compares exact numeric values and excludes volume from NIFTY 50 matching. The results show where the feeds disagree. They cannot identify candles absent from both feeds or establish which provider is correct.

Choose **NIFTY futures** or **NIFTY options** from **Instrument type** to download a contract on NFO. Pick a listed expiry or enter an expiry date manually for historical contracts. For options, also choose CE (call) or PE (put) and enter or select a strike. Dates after a contract's expiry are skipped. A derivatives CSV includes the contract type and expiry, plus the strike and CE/PE for options. Use **Add** to combine multiple contracts or mix contracts and cash instruments in one ZIP. Available candles and intervals depend on Breeze's historical coverage.

Select **Past 6 months** to browse expired NIFTY contracts. The options list separates weekly and monthly expiries. The dates and strike choices come from NSE's final F&O bhavcopy for each actual expiry day. An expiring NIFTY future in the same report identifies the monthly cycle. The catalog stores contract terms only, and requests recent missing reports as the six-month window rolls forward. A strike shown in the list can still have gaps in Breeze's intraday history.

### Option Greeks

On an intraday timeframe, select **Include delta, gamma, vega and theta** and enter continuously compounded annual risk-free and dividend yield rates in percent. These are fixed model inputs for the export. The option CSV records both rates.

The exporter matches each option close with the NIFTY spot close from the same Breeze interval and timestamp. It infers annualized implied volatility with the European Black–Scholes–Merton model. Time to expiry uses ACT/365 calendar time, evaluated at the candle's end, with 15:30 IST as the scheduled expiry close. Vega is per one percentage point of volatility. Theta is per calendar day. The results are per index-point price unit, without a lot multiplier. If a matching spot bar, traded option close, or feasible IV is unavailable, the Greek fields are blank and `greeks_status` records the reason. Daily data is still available through the regular export.

[NSE final F&O reports](https://www.nseindia.com/all-reports-derivatives) · [NIFTY contract specifications](https://www.nseindia.com/static/products-services/equity-derivatives-nifty50) · [Black–Scholes formulas with continuous dividends](https://wws.macroption.com/black-scholes-formula/)

The server binds to loopback and sends credentials to ICICI over verified HTTPS. Credentials are accepted only through the page and are kept in memory while the request runs. CSVs are returned to the browser. Historical availability varies by instrument, exchange and candle interval.

[ICICI Breeze API reference](https://api.icicidirect.com/breezeapi/documents/index.html)

## Vercel

The [production downloader](https://breeze-market-data-downloader.vercel.app/) updates after each successful Vercel deployment from GitHub's `main` branch. Vercel serves the static page and runs the instrument search and download endpoints as Python functions. The hosted page accepts credentials through a same-origin HTTPS request. It requires no Breeze environment variables. Large exports may need to be split into shorter date ranges to fit Vercel function limits.
