"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const cycle = $("archive-cycle");
  const from = $("archive-from");
  const to = $("archive-to");
  const days = $("archive-days");
  const start = $("archive-start");
  const pause = $("archive-pause");
  const clear = $("archive-clear");
  const month = $("archive-month");
  const zipButton = $("archive-zip");
  const file = $("archive-file");
  const status = $("archive-status");
  const provider = "fyers-prime";
  const indiaDate = (timestamp) => new Date(timestamp).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  to.value = to.max = indiaDate(Date.now() - 86400000);
  from.max = to.max;
  const databases = new Map();
  let job, running = false, loading = true, paused = false, wake, version = 0;
  // Independent databases for the two archive cycles. Never open the stock database.
  function database() {
    if (!databases.has(cycle.value)) databases.set(cycle.value, openBulkDatabase("fyers-prime-atm-" + cycle.value));
    return databases.get(cycle.value);
  }
  async function read(store, key) {
    return bulkTransaction(await database(), [store], "readonly", tx => tx.objectStore(store).get(key));
  }
  async function persist(parts = []) {
    await bulkTransaction(await database(), ["state", "parts"], "readwrite", tx => {
      tx.objectStore("state").put(job, "job");
      for (const part of parts) tx.objectStore("parts").put(part);
    });
  }
  function resetFile() {
    if (file.hasAttribute("href")) URL.revokeObjectURL(file.href);
    file.removeAttribute("href");
    file.hidden = true;
  }
  function render(note) {
    const complete = job && job.nextYear > job.lastYear && job.next >= job.expiries.length;
    cycle.disabled = running;
    from.disabled = to.disabled = days.disabled = running || !!job;
    pause.disabled = !running || paused;
    start.disabled = loading || running || !!complete;
    clear.disabled = running || !job;
    start.textContent = job ? "Resume archive" : "Start archive";
    const progress = $("archive-progress");
    progress.hidden = !job;
    if (job) {
      progress.max = Math.max(1, job.expiries.length);
      progress.value = job.next;
      const excluded = (job.excluded ?? []).length;
      $("archive-summary").textContent = `${job.cycle} · ${job.from} to ${job.to} · ${job.days} calendar days per expiry · ${job.next} of ${job.expiries.length} expiries complete${excluded ? ` · ${excluded} verified as the other cycle` : ""}`;
    } else $("archive-summary").textContent = "";
    if (note) status.textContent = note;
    const months = [...new Set((job?.expiries ?? []).slice(0, job?.next ?? 0).map(expiry => expiry.slice(0,7)))];
    const previous = month.value;
    const expiries = (job?.expiries ?? []).slice(0, job?.next ?? 0);
    const choices = [...months, ...expiries];
    month.replaceChildren(...choices.map(value => new Option(value.length === 7 ? value + " (month)" : value + " (expiry)", value)));
    if (choices.includes(previous)) month.value = previous;
    month.disabled = zipButton.disabled = running || !months.length;
  }
  async function load() {
    loading = true;
    render();
    const selectedVersion = ++version;
    const stored = await read("state", "job");
    if (selectedVersion !== version) return;
    loading = false;
    job = stored;
    if (stored) {
      from.value = stored.from;
      to.value = stored.to;
      days.value = String(stored.days);
    }
    render(stored ? "Saved archive loaded." : "Choose an expiry range and start the archive.");
  }
  function wait(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(finish, Math.min(ms, 2000000000));
      function finish() { clearTimeout(timer); wake = null; resolve(); }
      wake = finish;
    });
  }
  const credentials = () => ({
    fyersAppId: $("fyers-app").value.trim(), fyersAccessToken: $("fyers-token").value.trim(),
  });
  async function post(path, payload) {
    const response = await fetch(path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, ...credentials(), ...payload }),
    }).catch(error => { throw networkFailure(error); });
    if (!response.ok) throw await responseError(response);
    return response;
  }
  async function run() {
    if (running || loading) return;
    running = true; paused = false; resetFile(); render("Checking saved archive…");
    try {
      if (!navigator.locks) throw new Error("Use a browser supporting Web Locks, such as Chrome.");
      await navigator.locks.request(BULK_LOCK, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error("A market data job is running in this browser. Pause it first or return when it finishes.");
        if (Object.values(credentials()).some(value => !value)) throw new Error("Sign in to FYERS Prime first.");
        job = await read("state", "job");
        if (!job) {
          if (from.value > to.value || from.value < "2020-01-01" || to.value >= indiaDate(Date.now())) {
            throw new Error("Choose an expiry range from 2020-01-01 through yesterday in IST.");
          }
          job = {cycle:cycle.value, from:from.value, to:to.value, days:Number(days.value),
            nextYear:Number(from.value.slice(0,4)), lastYear:Number(to.value.slice(0,4)),
            expiries:[], next:0, current:null, retryAt:0, strikes:0, transient:0, rateDay:"", rateHits:0,
            cycleDiscoveryVersion:2, discoveryFrom:from.value, excluded:[]};
          await persist();
        } else if (job.cycleDiscoveryVersion !== 2) {
          // Preserve the completed prefix and any partially downloaded expiry.
          // Re-discover candidates only from the first unfinished expiry onward.
          const unfinished = job.expiries[job.next];
          if (unfinished || job.nextYear <= job.lastYear) {
            job.discoveryFrom = unfinished ?? job.from;
            job.nextYear = Number(job.discoveryFrom.slice(0,4));
          }
          job.cycleDiscoveryVersion = 2;
          job.excluded = job.excluded ?? [];
          await persist();
        }
        let verified = false;
        while (!paused) {
          if (job.retryAt > Date.now()) {
            render("Waiting for FYERS cooldown. Automatic retry at " + new Date(job.retryAt).toLocaleString("en-IN", {timeZone:"Asia/Kolkata"}) + " IST.");
            await wait(job.retryAt - Date.now());
            continue;
          }
          try {
            if (!verified) {
              const response = await post("/api/download", {bulk:true,verifyPrime:true});
              if (!(await response.json()).prime) throw new Error("FYERS Prime access could not be confirmed.");
              verified = true;
              continue;
            }
            if (job.nextYear <= job.lastYear) {
              render("Finding " + job.cycle + " expiries for " + job.nextYear + "…");
              const response = await post("/api/nifty-contracts", {source:"expired",action:"expiries",year:job.nextYear});
              const rows = (await response.json()).expiries;
              // Verify all option candidates against the actual option symbols.
              const dates = rows.filter(row => row.cycle && row.date >= (job.discoveryFrom ?? job.from)
                && row.date <= job.to).map(row => row.date);
              const completed = job.expiries.slice(0,job.next);
              const known = new Set(completed);
              const excluded = new Set((job.excluded ?? []).map(row => row.expiry));
              const pending = [...new Set([...job.expiries.slice(job.next),...dates])]
                .filter(day => !known.has(day) && !excluded.has(day)).sort();
              job.expiries = [...completed,...pending];
              job.nextYear++;
              await persist();
              await wait(600);
              continue;
            }
            if (job.next >= job.expiries.length) break;
            const expiry = job.expiries[job.next];
            if (!job.current) {
              render("Resolving historical ATM for " + expiry + "…");
              const response = await post("/api/nifty-contracts", {action:"atm",source:"expired",expiry,cycle:job.cycle});
              const manifest = await response.json();
              if (manifest.expiry === expiry && manifest.cycle === job.cycle && manifest.excluded === true
                  && ["weekly","monthly"].includes(manifest.actual_cycle) && manifest.actual_cycle !== job.cycle) {
                job.excluded = [...(job.excluded ?? []), {expiry, actual_cycle:manifest.actual_cycle}];
                job.expiries.splice(job.next,1);
                await persist();
                render(`${expiry} verified as ${manifest.actual_cycle}; continuing the ${job.cycle} archive.`);
                await wait(1200);
                continue;
              }
              if (manifest.expiry !== expiry || manifest.cycle !== job.cycle || !manifest.contracts?.length) {
                throw new Error("FYERS returned an invalid ATM selection.");
              }
              job.current = {manifest, next:0, reports:[]};
              await persist();
              await wait(1200);
              continue;
            }
            const current = job.current;
            const entries = current.manifest.contracts.slice(current.next, current.next+4);
            const first = new Date(expiry+"T00:00:00Z");
            first.setUTCDate(first.getUTCDate() - job.days + 1);
            const lookbackStart = first.toISOString().slice(0,10);
            const span = {fromDate:lookbackStart < job.from ? job.from : lookbackStart,
              toDate:expiry,fromTime:"09:15:00",toTime:"15:30:00"};
            render(`${expiry} · ${current.next} of ${current.manifest.contracts.length} contracts saved · ATM ${current.manifest.atm}`);
            const response = await post("/api/download", {bulk:true,kind:"nifty",interval:"1minute",...span,instruments:entries});
            const parts = await readBulkBatch(response,{span,instruments:entries},{provider,interval:"1minute"},job.next);
            for (const part of parts) {
              const text = new TextDecoder().decode(fflate.gunzipSync(new Uint8Array(await part.rows.arrayBuffer())));
              const oiMissing = text.split("\n").filter(line => line.trim() && line.split(",")[9] === "").length;
              const report = {symbol:part.key, candles:part.count, missing_oi:oiMissing, first:part.first,last:part.last};
              current.reports.push(report);
              part.expiry = expiry;
              part.key = expiry + "/" + part.key;
            }
            current.next += entries.length;
            job.strikes += entries.length;
            job.transient = 0;
            if (current.next === current.manifest.contracts.length) {
              current.manifest.coverage = current.reports;
              current.manifest.fromDate = span.fromDate;
              current.manifest.toDate = expiry;
              const completed = current.manifest;
              job.next++;
              job.current = null;
              await bulkTransaction(await database(), ["state","parts"], "readwrite", tx => {
                const state = tx.objectStore("state");
                state.put(completed, "manifest:"+expiry);
                state.put(job,"job");
                for (const part of parts) tx.objectStore("parts").put(part);
              });
            } else await persist(parts);
            if (!paused) await wait(2000 * 2 ** Math.min(job.rateHits, 2));
          } catch (error) {
            if (!error.retryAfter && !error.transient) throw error;
            let delay;
            if (error.retryAfter) {
              const day = indiaDate(Date.now());
              if(job.rateDay !== day) { job.rateDay=day; job.rateHits=0; }
              job.rateHits++;
              delay = Math.max(error.retryAfter*1000, job.rateHits === 1 ? 90000 : 300000);
              if(job.rateHits >= 3) delay = Math.max(delay, Date.parse(day+"T00:05:00+05:30")+86400000-Date.now());
            } else delay = Math.min(300000, 15000 * 2 ** Math.min(job.transient++,5));
            job.retryAt = Date.now()+delay;
            await persist();
          }
        }
        render(paused ? "Paused. Completed batches are saved." : "Archive completed. Prepare a ZIP by month.");
      });
    } catch(error) { status.textContent = error.message || "Archive paused; saved progress is available."; }
    finally { running=false; render(); }
  }
  $("archive-form").addEventListener("submit", event => {event.preventDefault(); run();});
  pause.addEventListener("click", () => {paused=true; wake?.(); render("Pausing after the current request…");});
  cycle.addEventListener("change", () => { resetFile(); load().catch(error=>render(error.message)); });
  clear.addEventListener("click", async () => {
    if (running || !confirm("Clear only the selected ATM options archive?")) return;
    running = true; render();
    try {
      await navigator.locks.request(BULK_LOCK,{ifAvailable:true},async lock=>{
        if(!lock) throw new Error("Another download is active.");
        await bulkTransaction(await database(),["state","parts"],"readwrite",tx=>{
          tx.objectStore("state").clear();tx.objectStore("parts").clear();
        });
        job=null;resetFile();render("This archive was cleared.");
      });
    } catch(error) {render(error.message);}
    finally {running=false;render();}
  });
  month.addEventListener("change", resetFile);
  zipButton.addEventListener("click", async () => {
    if(running || !job) return;
    running=true; resetFile();render("Preparing monthly ZIP…");
    try {
      const chunks=[]; let size=0;
      const archive=new fflate.Zip((error,chunk)=>{
        if(error)throw error;
        size+=chunk.length;
        if(size>1_000_000_000)throw new Error("This month's archive exceeds 1 GB. Use a smaller history window.");
        chunks.push(chunk);
      });
      const manifests=[];
      const header=new TextEncoder().encode(NIFTY_COLUMNS+"\r\n");
      for(const expiry of job.expiries.slice(0,job.next).filter(day=>day.startsWith(month.value))) {
        const manifest=await read("state","manifest:"+expiry);
        if(!manifest)throw new Error("Missing completed expiry manifest.");
        manifests.push(manifest);
        for(const entry of manifest.contracts) {
          const key=expiry+"/NSE_"+entry.instrument;
          const records=await bulkTransaction(await database(),["parts"],"readonly",tx=>tx.objectStore("parts").index("instrument").getAll(key));
          if(records.length!==1)throw new Error("Unexpected saved file count for "+key);
          const csv=new fflate.ZipDeflate(expiry+"/"+entry.instrument+".csv",{level:3});
          archive.add(csv);csv.push(header);
          csv.push(fflate.gunzipSync(new Uint8Array(await records[0].rows.arrayBuffer())),true);
        }
      }
      const manifest=new fflate.ZipPassThrough("manifest.json");
      archive.add(manifest);
      manifest.push(new TextEncoder().encode(JSON.stringify({cycle:job.cycle,month:month.value,atm_reference:"NIFTY spot expiry-date daily close; retrospective selection",expiries:manifests,
        excluded:(job.excluded ?? []).filter(row => row.expiry.startsWith(month.value))},null,2)),true);
      archive.end();
      file.href=URL.createObjectURL(new Blob(chunks,{type:"application/zip"}));
      file.download=`nifty-atm-${job.cycle}-${month.value}.zip`;
      file.hidden=false;
      render("ZIP ready.");
    } catch(error) {render(error.message);}
    finally {running=false;render();}
  });
  load().catch(error=>render(error.message));
})();
