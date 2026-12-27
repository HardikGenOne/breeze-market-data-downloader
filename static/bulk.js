"use strict";

const BULK_COLUMNS = "timestamp_ist,exchange,breeze_code,timeframe,open,high,low,close,volume,open_interest";
const BULK_DAY_BUDGET = 5000;
const BULK_LOCK = "breeze-bulk-export";

function openBulkDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("breeze-bulk-downloads", 1);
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
      const start = index * span.group;
      const instruments = plan.instruments.slice(start, start + span.group);
      const { fromDate, toDate, fromTime, toTime } = span;
      return { span: { fromDate, toDate, fromTime, toTime }, instruments, calls: span.calls * instruments.length + 1 };
    }
    index -= span.batches;
  }
  throw new Error("The saved bulk plan is incomplete.");
}

async function responseError(response) {
  const result = await response.json().catch(() => ({}));
  return new Error(result.error || `Request failed (HTTP ${response.status}).`);
}

function parseBulkCsv(bytes, entry, span, interval, batch) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const headerEnd = text.indexOf("\n");
  if (headerEnd === -1 || text.slice(0, headerEnd).trimEnd() !== BULK_COLUMNS) {
    throw new Error("Breeze batch returned an unexpected CSV format.");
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
    if (fields.length !== 10 || exchange !== entry.exchange || instrument !== entry.instrument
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
    rows: new Blob([text.slice(headerEnd + 1)]),
  };
}

async function readBulkBatch(response, task, plan, index) {
  if (!response.ok) throw await responseError(response);
  const bytes = new Uint8Array(await response.arrayBuffer());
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
  return parts;
}

function createBulkDownload({ draft, today, notify }) {
  const panel = document.getElementById("bulk-panel");
  const summary = document.getElementById("bulk-summary");
  const progress = document.getElementById("bulk-progress");
  const start = document.getElementById("bulk-start");
  const pause = document.getElementById("bulk-pause");
  const save = document.getElementById("bulk-save");
  const clear = document.getElementById("bulk-clear");
  const scope = document.getElementById("bulk-scope");
  const open = document.getElementById("bulk-open");
  const fileLink = document.getElementById("bulk-file");
  const display = new Intl.NumberFormat("en-IN");
  let databasePromise;
  let job = null;
  let working = false;
  let stopRequested = false;
  let canPause = false;
  let wakePause;
  const database = () => databasePromise ??= openBulkDatabase();

  async function readState(key) {
    return bulkTransaction(await database(), ["state"], "readonly", (tx) => tx.objectStore("state").get(key));
  }

  function discardPreparedFile() {
    if (fileLink.hasAttribute("href")) URL.revokeObjectURL(fileLink.href);
    fileLink.removeAttribute("href");
    fileLink.hidden = true;
  }

  function redraw(note = "") {
    open.disabled = working;
    panel.hidden = !job && !working && !note;
    start.disabled = working || !job || job.next >= job.plan.batches;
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
        `About ${display.format(plan.calls)} Breeze calls including sign-ins.`,
        plan.calls > BULK_DAY_BUDGET ? "Expect to resume on later days." : "",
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
    scope.replaceChildren(new Option("All instruments", "all"));
    const count = job?.plan.instruments.length ?? 0;
    for (let offset = 0; count > 50 && offset < count; offset += 50) {
      scope.add(new Option(`Instruments ${offset + 1}–${Math.min(offset + 50, count)}`, String(offset)));
    }
    scope.closest("label").hidden = count <= 50;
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

  open.addEventListener("click", () => exclusive(async () => {
    job = await readState("job");
    if (job) {
      scopeOptions();
      return "Resume or clear the saved job below.";
    }
    const payload = draft();
    if (!payload.instruments.length) throw new Error("Paste the stock or index list first.");
    redraw("Checking instruments and estimating Breeze requests…");
    const response = await fetch("/api/bulk-plan", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    if (!response.ok) throw await responseError(response);
    const plan = await response.json();
    job = { plan, next: 0, tails: {} };
    await bulkTransaction(await database(), ["state"], "readwrite", (tx) => tx.objectStore("state").put(job, "job"));
    scopeOptions();
    return "Enter your Breeze credentials, then start the batches.";
  }));

  pause.addEventListener("click", () => {
    stopRequested = true;
    wakePause?.();
    redraw("Pausing after the current batch…");
  });

  start.addEventListener("click", () => exclusive(async () => {
    job = await readState("job");
    if (!job) return "Prepare a bulk job first.";
    const appKey = document.getElementById("appKey").value.trim();
    const loginToken = document.getElementById("loginToken").value.trim();
    if (!appKey || !loginToken) return "Enter your Breeze app key and API session token to continue.";
    discardPreparedFile();
    let quota = await readState("quota");
    while (job.next < job.plan.batches && !stopRequested) {
      const day = today();
      if (quota?.day !== day) quota = { day, calls: 0, next: quota?.next ?? 0 };
      const task = bulkTask(job.plan, job.next);
      if (quota.calls + task.calls > BULK_DAY_BUDGET) {
        return "Paused at this browser’s daily Breeze budget. Resume on a later day with a fresh session token.";
      }
      if (quota.next > Date.now()) {
        await new Promise((resolve) => {
          const timer = setTimeout(finish, quota.next - Date.now());
          function finish() {
            clearTimeout(timer);
            wakePause = null;
            resolve();
          }
          wakePause = finish;
        });
        if (stopRequested) break;
      }
      redraw(`Fetching batch ${display.format(job.next + 1)}…`);
      quota = { day, calls: quota.calls + task.calls, next: Date.now() + 750 * task.calls };
      await bulkTransaction(await database(), ["state"], "readwrite", (tx) => tx.objectStore("state").put(quota, "quota"));
      const response = await fetch("/api/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...task.span, instruments: task.instruments, interval: job.plan.interval,
          bulk: true, appKey, loginToken }),
      });
      const parts = await readBulkBatch(response, task, job.plan, job.next);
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
    return job.next === job.plan.batches ? "All batches are saved. Prepare the ZIP below."
      : "Paused. Your completed batches are saved in this browser.";
  }, { pausable: true }));

  save.addEventListener("click", () => exclusive(async () => {
    job = await readState("job");
    if (!job?.next) return "Fetch at least one batch first.";
    discardPreparedFile();
    const { plan } = job;
    const offset = scope.value === "all" ? null : Number(scope.value);
    const selection = offset === null ? plan.instruments : plan.instruments.slice(offset, offset + 50);
    const chunks = [];
    let bytes = 0;
    let files = 0;
    const archive = new fflate.Zip((error, chunk) => {
      if (error) throw error;
      bytes += chunk.length;
      if (bytes > 1_000_000_000) throw new Error("ZIP is too large for the browser. Choose a smaller instrument group.");
      chunks.push(chunk);
    });
    const header = new TextEncoder().encode(BULK_COLUMNS + "\r\n");
    for (const entry of selection) {
      const key = `${entry.exchange}_${entry.instrument}`;
      const records = await bulkTransaction(await database(), ["parts"], "readonly",
        (tx) => tx.objectStore("parts").index("instrument").getAll(key));
      if (!records.length) continue;
      const file = new fflate.ZipDeflate(`${key}_${plan.interval}_${plan.fromDate}_${plan.toDate}.csv`, { level: 3 });
      archive.add(file);
      file.push(header);
      let last = "";
      for (const record of records) {
        if (record.first && last && record.first <= last) throw new Error(`Out-of-order saved batches for ${key}.`);
        if (record.last) last = record.last;
        file.push(new Uint8Array(await record.rows.arrayBuffer()));
      }
      file.push(new Uint8Array(), true);
      files += 1;
      if (files % 20 === 0) redraw(`Packing ${display.format(files)} CSV files…`);
    }
    archive.end();
    if (!files) return "No saved files in that instrument group.";
    const partial = job.next < plan.batches ? "_partial" : "";
    const group = offset === null ? "" : `_instruments_${offset + 1}-${offset + selection.length}`;
    fileLink.download = `breeze_bulk_${plan.interval}_${plan.fromDate}_${plan.toDate}${group}${partial}.zip`;
    fileLink.href = URL.createObjectURL(new Blob(chunks, { type: "application/zip" }));
    fileLink.hidden = false;
    return `ZIP ready with ${display.format(files)} CSV ${files === 1 ? "file" : "files"}.`;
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

  if ("indexedDB" in window) {
    readState("job").then((stored) => {
      if (working || !stored) return;
      job = stored;
      scopeOptions();
      redraw("A saved bulk job is available.");
    }).catch(() => { notify("Bulk downloads need browser storage.", "error"); });
  }
}
