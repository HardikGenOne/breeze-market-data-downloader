"use strict";

const BULK_COLUMNS = "timestamp_ist,exchange,fyers_symbol,timeframe,open,high,low,close,volume,open_interest";
const NIFTY_COLUMNS = BULK_COLUMNS + ",expiry,contract_type,strike,option_side";
const STANDARD_EXPIRED_BUDGET = 10;
// Preserve the lock shared with FYERS jobs in tabs opened before this release.
const BULK_LOCK = "breeze-bulk-export";
const BULK_SOURCES = {
  fyers: { name: "FYERS Standard", budget: 5000, spacing: 1350, zipGroup: 50 },
  "fyers-prime": { name: "FYERS Prime", budget: 500000, spacing: 500, zipGroup: 25 },
};
const IST_CLOCK = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit",
});

function openBulkDatabase(provider) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(`${provider}-bulk-downloads`, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore("state");
      database.createObjectStore("parts", { keyPath: ["key", "batch"] })
        .createIndex("instrument", "key");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function bulkTransaction(database, stores, mode, work) {
  return new Promise((resolve, reject) => {
    const tx = database.transaction(stores, mode);
    const request = work(tx);
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error || new Error("Browser storage could not save the batch."));
    tx.onerror = () => reject(tx.error);
  });
}

function bulkTask(plan, index) {
  for (const span of plan.spans) {
    if (index < span.batches) {
      const offset = span.offset ?? 0;
      const start = offset + index * span.group;
      const end = Math.min(start + span.group, offset + (span.count ?? plan.instruments.length));
      const instruments = plan.instruments.slice(start, end);
      const { fromDate, toDate, fromTime, toTime } = span;
      return { span: { fromDate, toDate, fromTime, toTime }, instruments, calls: span.calls * instruments.length };
    }
    index -= span.batches;
  }
  throw new Error("The saved bulk plan is incomplete.");
}

async function responseError(response) {
  const result = await response.json().catch(() => ({}));
  const error = new Error(result?.error || `Request failed (HTTP ${response.status}).`);
  if (response.status === 429) {
    error.retryAfter = Math.max(60, Number(response.headers.get("Retry-After")) || 0);
  }
  error.transient = [408, 503, 504].includes(response.status) || (response.status === 502 && !result?.error);
  return error;
}

function networkFailure(error) {
  if (error instanceof TypeError) {
    const interrupted = new Error("The network connection was interrupted.");
    interrupted.transient = true;
    return interrupted;
  }
  return error;
}

function parseBulkCsv(bytes, entry, span, interval, batch) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const headerEnd = text.indexOf("\n");
  const expectedSymbol = `${entry.exchange}:${entry.instrument}`;
  const expectedColumns = entry.expiry ? NIFTY_COLUMNS : BULK_COLUMNS;
  if (headerEnd === -1 || text.slice(0, headerEnd).trimEnd() !== expectedColumns) {
    throw new Error("The batch returned an unexpected CSV format.");
  }
  let first = "";
  let last = "";
  let count = 0;
  for (const line of text.slice(headerEnd + 1).split("\n")) {
    if (!line.trim()) continue;
    const fields = line.trimEnd().split(",");
    const [timestamp, exchange, instrument, timeframe] = fields;
    const day = timestamp.slice(0, 10);
    const clock = timestamp.slice(11, 19);
    if (fields.length !== (entry.expiry ? 14 : 10) || exchange !== entry.exchange || instrument !== expectedSymbol
        || (entry.expiry && (fields[10] !== entry.expiry || fields[11] !== entry.product
          || fields[12] !== entry.strike || fields[13] !== entry.side))
        || timeframe !== interval || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?\+05:30$/.test(timestamp)
        || day < span.fromDate || day > span.toDate
        || (interval !== "1day" && (clock < span.fromTime || clock >= span.toTime))
        || (last && timestamp <= last)) {
      throw new Error(`Invalid or out-of-order CSV rows for ${entry.exchange} ${entry.instrument}.`);
    }
    first ||= timestamp;
    last = timestamp;
    count += 1;
  }
  return {
    key: `${entry.exchange}_${entry.instrument}`, batch, first, last, count,
    rows: new Blob([bytes.subarray(bytes.indexOf(10) + 1)]),
  };
}

async function readBulkBatch(response, task, plan, index) {
  if (!response.ok) throw await responseError(response);
  const bytes = new Uint8Array(await response.arrayBuffer().catch((error) => { throw networkFailure(error); }));
  const zipped = response.headers.get("Content-Type")?.startsWith("application/zip");
  const singleFilename = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1];
  const files = zipped ? fflate.unzipSync(bytes) : { [singleFilename]: bytes };
  const suffix = `_${plan.interval}_${task.span.fromDate}_${task.span.toDate}.csv`;
  const parts = task.instruments.map((entry) => {
    const file = files[`${entry.exchange}_${entry.instrument}${suffix}`];
    if (!(file instanceof Uint8Array)) {
      throw new Error(`The batch is missing ${entry.exchange} ${entry.instrument}.`);
    }
    return parseBulkCsv(file, entry, task.span, plan.interval, index);
  });
  const count = parts.reduce((sum, part) => sum + part.count, 0);
  if (Object.keys(files).length !== parts.length || String(count) !== response.headers.get("X-Candle-Count")) {
    throw new Error("Batch file or candle counts did not match the download.");
  }
  if (plan.provider === "fyers-prime") {
    await Promise.all(parts.map(async (part) => {
      part.rows = typeof CompressionStream === "function"
        ? await new Response(part.rows.stream().pipeThrough(new CompressionStream("gzip"))).blob()
        : new Blob([fflate.gzipSync(new Uint8Array(await part.rows.arrayBuffer()), { level: 2 })]);
      part.gzip = true;
    }));
  }
  return parts;
}

function createBulkDownload({ draft, today, notify, kind }) {
  const panel = document.getElementById("bulk-panel");
  const summary = document.getElementById("bulk-summary");
  const progress = document.getElementById("bulk-progress");
  const start = document.getElementById("bulk-start");
  const updateDates = document.getElementById("bulk-update-dates");
  const pause = document.getElementById("bulk-pause");
  const save = document.getElementById("bulk-save");
  const clear = document.getElementById("bulk-clear");
  const scope = document.getElementById("bulk-scope");
  const provider = document.getElementById("bulk-provider");
  const open = document.getElementById("bulk-open");
  const fileLink = document.getElementById("bulk-file");
  const display = new Intl.NumberFormat("en-IN");
  const databases = new Map();
  let loadVersion = 0;
  let job = null;
  let working = false;
  let stopRequested = false;
  let canPause = false;
  let wakePause;
  const database = (source = provider.value, market = kind.value) => {
    const key = market === "stocks" ? source : `${source}-${market}`;
    if (!databases.has(key)) databases.set(key, openBulkDatabase(key));
    return databases.get(key);
  };
  const broker = () => BULK_SOURCES[provider.value];

  async function readState(key, source, market) {
    return bulkTransaction(await database(source, market), ["state"], "readonly", (tx) => tx.objectStore("state").get(key));
  }

  function discardPreparedFile() {
    if (fileLink.hasAttribute("href")) URL.revokeObjectURL(fileLink.href);
    fileLink.removeAttribute("href");
    fileLink.hidden = true;
  }

  function redraw(note = "") {
    kind.disabled = provider.disabled = open.disabled = working;
    panel.hidden = !job && !working && !note;
    start.disabled = working || !job || job.next >= job.plan.batches;
    updateDates.hidden = job?.next !== 0;
    updateDates.disabled = working;
    pause.disabled = !canPause || stopRequested || !job;
    save.disabled = working || !job?.next;
    scope.disabled = save.disabled;
    clear.disabled = working || !job;
    if (!job) {
      summary.textContent = "";
      progress.hidden = true;
    } else {
      const { plan } = job;
      summary.textContent = [
        `${display.format(plan.instruments.length)} ${plan.instruments.length === 1 ? "instrument" : "instruments"} · ${plan.interval} · ${plan.fromDate} to ${plan.toDate}.`,
        `About ${display.format(plan.calls)} ${broker().name} calls.`,
        plan.expiredCalls ? `${display.format(plan.expiredCalls)} calls for expired contracts.` : "",
        plan.clippedContracts ? "Some contracts start later due to your FYERS plan’s coverage." : "",
        plan.provider === "fyers" && plan.interval !== "1day" && plan.expiredCalls > STANDARD_EXPIRED_BUDGET
          ? "Standard allows 10 expired intraday calls per day." : "",
        plan.calls > broker().budget ? "Expect to resume on later days." : "",
        plan.provider === "fyers-prime" ? "Runs one batch at a time with automatic retries." : "",
        plan.provider === "fyers-prime" ? "ZIPs contain up to 25 instruments each." : "",
      ].join(" ").trim();
      progress.hidden = false;
      progress.max = plan.batches;
      progress.value = job.next;
      start.textContent = job.next ? "Resume batches" : "Start batches";
      save.textContent = job.next === plan.batches ? "Prepare bulk ZIP" : "Prepare partial ZIP";
    }
    const batches = job ? `${display.format(job.next)} of ${display.format(job.plan.batches)} batches saved.` : "";
    document.getElementById("bulk-status").textContent = [batches, note].filter(Boolean).join(" ");
  }

  function scopeOptions() {
    const count = job?.plan.instruments.length ?? 0;
    const { zipGroup } = broker();
    const groupOnly = job?.plan.provider === "fyers-prime" && count > zipGroup;
    scope.replaceChildren(...(groupOnly ? [] : [new Option("All instruments", "all")]));
    for (let offset = 0; count > zipGroup && offset < count; offset += zipGroup) {
      scope.add(new Option(`Instruments ${offset + 1}–${Math.min(offset + zipGroup, count)}`, String(offset)));
    }
    scope.closest("label").hidden = count <= zipGroup;
  }

  async function exclusive(work, { pausable = false } = {}) {
    if (working) return;
    working = true;
    canPause = pausable;
    stopRequested = false;
    redraw();
    let note = "";
    try {
      if (navigator.locks) {
        note = await navigator.locks.request(BULK_LOCK, { ifAvailable: true }, (lock) => {
          if (!lock) throw new Error("A bulk job is active in another tab.");
          return work();
        });
      } else {
        note = await work();
      }
    } catch (error) {
      note = error?.name === "QuotaExceededError"
        ? "Browser storage is full. Download the saved batches and use a smaller range."
        : error?.message || "Bulk download stopped. Try again.";
    } finally {
      working = false;
      canPause = false;
      redraw(note);
    }
  }

  async function requestPlan(payload) {
    redraw(`Checking instruments and estimating ${broker().name} requests…`);
    const response = await fetch("/api/bulk-plan", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, provider: provider.value }),
    });
    if (!response.ok) throw await responseError(response);
    const plan = await response.json();
    if (plan.provider !== provider.value || (plan.kind ?? "stocks") !== kind.value) {
      throw new Error("The requested bulk data source is unavailable. Refresh the page and try again.");
    }
    return plan;
  }

  const prepare = () => exclusive(async () => {
    job = await readState("job");
    if (job) {
      scopeOptions();
      return job.next === 0 ? "Use Update dates to apply the dates above to this saved job."
        : "Resume or clear the saved job below.";
    }
    const payload = draft();
    if (!payload.instruments.length) {
      if (kind.value === "nifty") throw new Error("Choose and add at least one NIFTY contract.");
      throw new Error(kind.value === "indices" ? "Choose at least one NSE spot index." : "Paste the NSE stock list first.");
    }
    const plan = await requestPlan(payload);
    const prepared = { plan, next: 0, tails: {} };
    await bulkTransaction(await database(), ["state"], "readwrite", (tx) => tx.objectStore("state").put(prepared, "job"));
    job = prepared;
    scopeOptions();
    return `Enter your ${broker().name} credentials, then start the batches.`;
  });

  updateDates.addEventListener("click", () => exclusive(async () => {
    job = await readState("job");
    if (job?.next !== 0) {
      return "Dates can be updated before any FYERS batches are saved.";
    }
    const previous = job.plan;
    const { fromDate, toDate } = draft();
    if (fromDate === previous.fromDate && toDate === previous.toDate) {
      return "Change the dates above, then choose Update dates.";
    }
    const { fromTime, toTime } = previous.spans[0];
    const plan = await requestPlan({
      kind: previous.kind, instruments: previous.instruments, interval: previous.interval, fromDate, toDate, fromTime, toTime,
    });
    const prepared = { ...job, plan };
    await bulkTransaction(await database(), ["state"], "readwrite", (tx) => {
      const state = tx.objectStore("state");
      const current = state.get("job");
      current.onsuccess = () => {
        if (current.result?.next !== 0 || JSON.stringify(current.result.plan) !== JSON.stringify(previous)) {
          tx.abort();
          return;
        }
        state.put(prepared, "job");
      };
    });
    job = prepared;
    scopeOptions();
    return "Dates updated. Click Start batches when ready.";
  }));

  pause.addEventListener("click", () => {
    stopRequested = true;
    wakePause?.();
    redraw("Pausing…");
  });

  async function saveBatch(parts) {
    const tails = { ...job.tails };
    for (const part of parts) {
      if (part.first && tails[part.key] && part.first <= tails[part.key]) {
        throw new Error(`Overlapping time ranges for ${part.key}. The batch was paused for review.`);
      }
      if (part.last) tails[part.key] = part.last;
    }
    const updated = { ...job, next: job.next + 1, tails };
    await bulkTransaction(await database(), ["state", "parts"], "readwrite", (tx) => {
      const state = tx.objectStore("state");
      const current = state.get("job");
      current.onsuccess = () => {
        if (current.result?.next !== job.next) {
          tx.abort();
          return;
        }
        for (const part of parts) tx.objectStore("parts").put(part);
        state.put(updated, "job");
      };
    });
    job = updated;
    redraw();
  }

  function postBulk(payload) {
    return fetch("/api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, bulk: true }),
    }).catch((error) => { throw networkFailure(error); });
  }

  function waitForBatch(deadline) {
    return new Promise((resolve) => {
      const timer = setTimeout(finish, Math.min(deadline - Date.now(), 2_000_000_000));
      function finish() {
        clearTimeout(timer);
        wakePause = null;
        resolve();
      }
      wakePause = finish;
    });
  }

  start.addEventListener("click", () => exclusive(async () => {
    job = await readState("job");
    if (!job) return "Prepare a bulk job first.";
    const plan = job.plan;
    const source = plan.provider;
    const prime = source === "fyers-prime";
    const settings = BULK_SOURCES[source];
    const credentials = {
      fyersAppId: document.getElementById("fyers-app").value.trim(),
      fyersAccessToken: document.getElementById("fyers-token").value.trim(),
    };
    if (Object.values(credentials).some((value) => !value)) {
      document.getElementById(credentials.fyersAppId ? "fyers-token" : "fyers-app").focus();
      return `Enter your ${settings.name} credentials to continue.`;
    }
    discardPreparedFile();
    let quota = await readState("quota", source, "stocks");
    let verifyPrime = prime;
    let reconnects = 0;
    const storeQuota = async () => {
      await bulkTransaction(await database(source, "stocks"), ["state"], "readwrite",
        (tx) => tx.objectStore("state").put(quota, "quota"));
    };
    const resetDay = (day) => {
      if (quota?.day !== day) {
        quota = { ...quota, day, calls: 0, expired: 0, rateLimits: 0, next: quota?.next ?? 0 };
      }
    };
    while (job.next < plan.batches && !stopRequested) {
      const day = today();
      resetDay(day);
      if (quota.next > Date.now()) {
        if (quota.cooldownUntil > Date.now()) {
          const retryTime = IST_CLOCK.format(quota.next);
          redraw(`${quota.waitMessage || "FYERS cooldown."} Retrying automatically at ${retryTime} IST.`);
        }
        await waitForBatch(quota.next);
        continue;
      }
      try {
        if (verifyPrime) {
          redraw("Checking FYERS Prime access…");
          const response = await postBulk({ provider: source, verifyPrime: true, ...credentials });
          if (!response.ok) throw await responseError(response);
          if ((await response.json()).prime !== true) throw new Error("FYERS Prime access could not be confirmed.");
          verifyPrime = false;
          reconnects = 0;
          if (!stopRequested) navigator.storage?.persist?.().catch(() => {});
          continue;
        }
        const task = bulkTask(plan, job.next);
        if (quota.calls + task.calls > settings.budget) {
          return `Paused at this browser’s daily ${settings.name} budget. Resume on a later day with a fresh token.`;
        }
        const expired = !prime && plan.kind === "nifty" && plan.interval !== "1day"
          ? task.instruments.filter((item) => item.expiry < day).length : 0;
        if ((quota.expired ?? 0) + expired > STANDARD_EXPIRED_BUDGET) {
          return "Paused at FYERS Standard’s 10 expired intraday calls per day. Resume on a later day.";
        }
        const spacing = Math.max(settings.spacing, quota.primeSpacing ?? 0) * task.calls;
        quota.calls += task.calls;
        quota.expired = (quota.expired ?? 0) + expired;
        quota.next = Date.now() + spacing;
        quota.cooldownUntil = 0;
        quota.waitMessage = "";
        await storeQuota();
        if (stopRequested) break;
        quota.next = Date.now() + spacing;
        redraw(`Fetching batch ${display.format(job.next + 1)}…`);
        const response = await postBulk({
          ...task.span, instruments: task.instruments, interval: plan.interval,
          provider: source, kind: plan.kind, ...credentials,
        });
        await saveBatch(await readBulkBatch(response, task, plan, job.next));
        reconnects = 0;
      } catch (error) {
        resetDay(today());
        if (error.retryAfter) {
          const limits = (quota.rateLimits ?? 0) + 1;
          quota.rateLimits = limits;
          const requestedRetry = Date.now() + error.retryAfter * 1000;
          quota.cooldownUntil = requestedRetry;
          quota.waitMessage = "FYERS rate limit.";
          if (prime) {
            quota.primeSpacing = Math.max(quota.primeSpacing ?? 0, settings.spacing * 2 ** Math.min(limits, 2));
            if (limits >= 3) {
              const nextDay = Date.parse(`${quota.day}T00:05:00+05:30`) + 86400000;
              quota.cooldownUntil = Math.max(requestedRetry, nextDay);
              quota.waitMessage = "FYERS has repeatedly rate-limited the job. Waiting until the next IST day.";
            } else {
              quota.cooldownUntil = Math.max(requestedRetry, Date.now() + (limits === 1 ? 90000 : 300000));
              quota.waitMessage = "FYERS rate limit. Slowing the download.";
            }
          }
        } else if (prime && error.transient) {
          const delay = Math.min(300000, 15000 * 2 ** Math.min(reconnects++, 5));
          quota.cooldownUntil = Date.now() + delay;
          quota.waitMessage = error.message;
        } else {
          throw error;
        }
        quota.next = Math.max(quota.next, quota.cooldownUntil);
        await storeQuota();
        if (!prime) throw error;
      }
    }
    return job.next === plan.batches ? "All batches are saved. Prepare the ZIP below."
      : "Paused. Your completed batches are saved in this browser.";
  }, { pausable: true }));

  scope.addEventListener("change", discardPreparedFile);
  save.addEventListener("click", () => exclusive(async () => {
    discardPreparedFile();
    job = await readState("job");
    if (!job?.next) return "Fetch at least one batch first.";
    const { plan } = job;
    const offset = scope.value === "all" ? null : Number(scope.value);
    const selection = offset === null ? plan.instruments : plan.instruments.slice(offset, offset + broker().zipGroup);
    const chunks = [];
    let bytes = 0;
    let files = 0;
    let empty = 0;
    const archive = new fflate.Zip((error, chunk) => {
      if (error) throw error;
      bytes += chunk.length;
      if (bytes > 1_000_000_000) throw new Error("ZIP is too large for the browser. Choose a smaller instrument group.");
      chunks.push(chunk);
    });
    const header = new TextEncoder().encode((plan.kind === "nifty" ? NIFTY_COLUMNS : BULK_COLUMNS) + "\r\n");
    for (const entry of selection) {
      const key = `${entry.exchange}_${entry.instrument}`;
      const records = await bulkTransaction(await database(), ["parts"], "readonly",
        (tx) => tx.objectStore("parts").index("instrument").getAll(key));
      if (!records.length) continue;
      if (!records.some((record) => record.count)) empty += 1;
      const file = new fflate.ZipDeflate(`${key}_${plan.interval}_${plan.fromDate}_${plan.toDate}.csv`, { level: 3 });
      archive.add(file);
      file.push(header);
      let last = "";
      for (const record of records) {
        if (record.first && last && record.first <= last) throw new Error(`Out-of-order saved batches for ${key}.`);
        if (record.last) last = record.last;
        const bytes = new Uint8Array(await record.rows.arrayBuffer());
        file.push(record.gzip ? fflate.gunzipSync(bytes) : bytes);
      }
      file.push(new Uint8Array(), true);
      files += 1;
      if (files % 20 === 0) redraw(`Packing ${display.format(files)} CSV files…`);
    }
    archive.end();
    if (!files) return "No saved files in that instrument group.";
    const partial = job.next < plan.batches ? "_partial" : "";
    const group = offset === null ? "" : `_instruments_${offset + 1}-${offset + selection.length}`;
    const market = plan.kind ? `_${plan.kind}` : "";
    fileLink.download = `${plan.provider}${market}_bulk_${plan.interval}_${plan.fromDate}_${plan.toDate}${group}${partial}.zip`;
    fileLink.href = URL.createObjectURL(new Blob(chunks, { type: "application/zip" }));
    fileLink.hidden = false;
    const emptyNote = empty ? ` ${display.format(empty)} contain only the CSV header.` : "";
    return `ZIP ready with ${display.format(files)} CSV ${files === 1 ? "file" : "files"}.${emptyNote}`;
  }));

  clear.addEventListener("click", () => exclusive(async () => {
    await bulkTransaction(await database(), ["state", "parts"], "readwrite", (tx) => {
      tx.objectStore("state").delete("job");
      tx.objectStore("parts").clear();
    });
    discardPreparedFile();
    job = null;
    scopeOptions();
    return "Saved batches cleared. You can prepare a new job.";
  }));

  async function loadSavedJob() {
    if (!("indexedDB" in window)) return;
    const version = ++loadVersion;
    const source = provider.value;
    const market = kind.value;
    try {
      const stored = await readState("job", source, market);
      if (working || version !== loadVersion || !stored) return;
      job = stored;
      scopeOptions();
      redraw("A saved bulk job is available.");
    } catch {
      notify("Bulk downloads need browser storage.", "error");
    }
  }

  function switchJob() {
    if (working) return;
    job = null;
    discardPreparedFile();
    scopeOptions();
    redraw();
    loadSavedJob();
  }
  provider.addEventListener("change", switchJob);
  kind.addEventListener("change", switchJob);
  loadSavedJob();
  return prepare;
}
