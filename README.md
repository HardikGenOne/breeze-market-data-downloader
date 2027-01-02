# FYERS historical data downloader

Run the local app with Python 3.11 or later.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python main.py
```

Open [the local downloader](http://127.0.0.1:8765) or use the [hosted downloader](https://breeze-market-data-downloader.vercel.app/).

## Sign in

In the FYERS API Dashboard, save the exact Redirect URL shown under **FYERS credentials** for your non-trading app. Enter the App ID and Secret ID, click **Sign in to FYERS**, and complete 2FA in the FYERS tab. The downloader fills the access token. If the tabs cannot communicate, the callback page provides a copy button for **Finish sign-in with the callback URL**. You can also paste an access token. The website keeps the token in the open tab. FYERS requires a fresh login after the daily 6:30 a.m. IST expiry. [FYERS authentication guide](https://fyers.in/api-docs/v3/api/authentication/individual-app/authentication-flow/)

## Download NSE stock history

Choose **FYERS Standard** or **FYERS Prime**, paste stock symbols or names separated by commas or new lines, then choose a timeframe and dates. The supported timeframes are 1, 5, or 30 minutes and 1 day. Choose an end date before today in India. Intraday time windows use IST and exclude the closing boundary.

Click **Prepare FYERS download** and **Start batches**. Keep the tab open while requests are active. To continue later, reopen the same site in the same browser profile, choose the same FYERS plan, and click **Resume batches** with a current token. Standard and Prime each have a saved job. To change the planned dates before any batches are saved, select new dates at the top and click **Update dates**.

Choose **Prepare bulk ZIP** or **Prepare partial ZIP**, then **Download ZIP file**. Archives contain a chronological CSV for each included stock. The merger checks the symbol, timeframe, dates, and ordering. Missing candles stay as gaps. If the broker returns no candles for a stock, its CSV contains the header.

## Download NSE spot indices

Set **Market** to **NSE spot indices**. Click the symbol field to browse FYERS’ index master, or enter names such as **NIFTY 50**, **Bank Nifty**, **India VIX**, and **NIFTY IT**. Choose **FYERS Prime** and **1 minute**, then click **Start at 4 Dec 2017** to use the beginning of FYERS’ published NSE intraday window. Individual indices can start later. [FYERS historical coverage](https://support.fyers.in/portal/en/kb/articles/how-can-i-get-historical-data-for-a-symbol-over-a-specific-date-range-using-the-history-api)

Each index gets a CSV in the ZIP. The index job has its own saved batches. Switch back to **NSE stocks** under the same FYERS plan to view or resume the stock job in that browser profile.

## Download NIFTY futures and options

The historical ATM archive checks each candidate expiry against the returned option symbols to identify the weekly or monthly cycle. A verified expiry of the other cycle is recorded as an exclusion. An empty or invalid broker response pauses the archive for review. On upgrading a saved archive, the downloader keeps completed expiries and refreshes candidates from the first unfinished expiry onward.

For automatic historical ATM selection, open **Historical NIFTY ATM options archive**. This separate Prime-only workflow keeps weekly and monthly jobs independently of stock and manual NIFTY jobs. Choose an expiry range from 2020 onward and 1, 7, 30 or 100 calendar days of one-minute history ending at each expiry. The ATM is the listed strike nearest the expiry-date NIFTY spot daily close (lower strike on an exact tie), with up to 20 listed strikes on each side and both CE and PE. This is a retrospective selection and cannot be used as an intraday signal without look-ahead bias. Missing contract sides, shorter strike ladders, empty candle files and missing OI are recorded in each monthly ZIP's manifest. Completed batches are saved before advancing; temporary errors retry automatically. Keep the tab open and renew the token if needed.

Set **Market** to **NIFTY futures and options** and select the contract type. **Currently listed** uses the FYERS derivatives symbol master. For **Expired**, sign in to FYERS, select the expiry year, and click **Load expiries**. Choose the expiry, and for options choose weekly or monthly, a strike or **All strikes**, and CE, PE, or both. Add contracts to include several expiries and contract types in the same ZIP.

Choose a history range that overlaps each selected contract. **Use expiry day** sets both dates to the selected past expiry. Downloads stop at each contract's expiry and use the dates covered by your FYERS plan. A derivatives CSV includes open interest when supplied, expiry, contract type, strike, and option side. The downloader keeps separate jobs for stocks and NIFTY contracts.

FYERS Standard offers the latest two years of expired F&O history and allows up to 10 expired intraday API requests per day. The downloader pauses at that budget and can resume on a later day. FYERS documents Prime's NSE archive from October 10, 2018, subject to contract availability. [FYERS expired F&O coverage and limits](https://support.fyers.in/portal/en/kb/articles/how-do-i-get-data-for-expired-f-o-contracts)

## Plan limits

- **Standard** jobs cover up to 366 calendar days. Intraday candles are limited to the latest year. A year of 1-minute candles for 500 stocks uses about 2,000 History API calls. The downloader runs below the Standard limit of 50 data calls per minute.
- **Prime** supports multi-year ranges. The FYERS profile confirms active Prime access each time a job starts or resumes. The downloader sends one HTTP batch at a time, up to about 120 FYERS data calls per minute. It waits and retries the same batch automatically on temporary rate limits or connection failures. Repeated rate limits slow the download further and defer retries to the next IST day when needed. Keep the tab open and signed in. Large jobs keep compressed batches in browser storage and export up to 25 stocks per ZIP.

New daily stock and spot-index jobs use up to 365 calendar days per History request. Intraday jobs use up to 100 days. Saved jobs continue with their existing batch plan.

[FYERS history and plan coverage](https://support.fyers.in/portal/en/kb/articles/how-can-i-get-historical-data-for-a-symbol-over-a-specific-date-range-using-the-history-api) · [FYERS rate limits](https://support.fyers.in/portal/en/kb/articles/what-are-the-fyers-api-rate-limits-for-standard-and-prime-plans)

## Deployment

The production site updates after successful Vercel deployments from GitHub's `main` branch. Vercel serves the page and callback and runs the NSE stock search, planner, batch download, and token exchange. The hosted API accepts credentials through same-origin HTTPS and verifies HTTPS connections to FYERS.
