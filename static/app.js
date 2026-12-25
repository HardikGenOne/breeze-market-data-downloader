const $ = (id) => document.getElementById(id);
const form = $("export");
const exchange = $("exchange");
const instrument = $("instrument");
const suggestions = $("instruments");
const lookup = $("lookup");
const added = $("selected-instruments");
const add = $("add-instrument");
const interval = $("interval");
const startDate = $("fromDate");
const endDate = $("toDate");
const submit = $("download");
const status = $("status");
const numbers = new Intl.NumberFormat("en-IN");

const timeInIndia = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
});
function indiaDate(day) {
  const parts = Object.fromEntries(timeInIndia.formatToParts(day).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
const today = indiaDate(new Date());
startDate.max = endDate.max = today;
startDate.value = indiaDate(new Date(Date.now() - 6 * 86400000));
endDate.value = today;

let searchTimer;
let searchVersion = 0;
const selected = [];

function pendingInstrument() {
  const name = instrument.value.trim();
  return name ? { instrument: name, exchange: exchange.value } : null;
}

function isSelected(item) {
  return selected.some((entry) => entry.exchange === item.exchange
    && entry.instrument.toUpperCase() === item.instrument.toUpperCase());
}

function entriesForDownload() {
  const pending = pendingInstrument();
  return pending && !isSelected(pending) ? [...selected, pending] : [...selected];
}

function updateDownloadButton() {
  if (!submit.disabled) {
    submit.textContent = entriesForDownload().length > 1 ? "Download ZIP" : "Download CSV";
  }
}

function renderSelection() {
  added.replaceChildren();
  for (const [index, item] of selected.entries()) {
    const chip = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = `${item.exchange} · ${item.instrument}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${item.instrument} (${item.exchange})`);
    remove.addEventListener("click", () => {
      selected.splice(index, 1);
      renderSelection();
      instrument.focus();
    });
    chip.append(name, remove);
    added.append(chip);
  }
  added.hidden = selected.length === 0;
  updateDownloadButton();
}

function scheduleLookup() {
  clearTimeout(searchTimer);
  const version = ++searchVersion;
  const query = instrument.value.trim();
  suggestions.replaceChildren();
  lookup.textContent = "";
  add.disabled = !query;
  updateDownloadButton();
  if (query.length < 2) return;
  searchTimer = setTimeout(async () => {
    const params = new URLSearchParams({ q: query, exchange: exchange.value });
    try {
      const response = await fetch(`/api/instruments?${params}`);
      const result = await response.json();
      if (version !== searchVersion) return;
      if (!response.ok) throw new Error(result.error);
      for (const item of result) {
        const option = document.createElement("option");
        option.value = item.symbol;
        option.label = `${item.name} · ${item.code}`;
        suggestions.append(option);
      }
      if (result.length === 1 || result[0]?.symbol.toUpperCase() === query.toUpperCase()) {
        const item = result[0];
        lookup.textContent = `${item.name} · Breeze code ${item.code}`;
      } else if (!result.length) {
        lookup.textContent = "No matches. You can enter a Breeze code directly.";
      }
    } catch (error) {
      if (version === searchVersion) {
        lookup.textContent = error.message || "Instrument search is unavailable.";
      }
    }
  }, 220);
}
instrument.addEventListener("input", scheduleLookup);
exchange.addEventListener("change", scheduleLookup);
add.addEventListener("click", () => {
  const item = pendingInstrument();
  if (!item) return;
  if (!isSelected(item)) selected.push(item);
  instrument.value = "";
  scheduleLookup();
  renderSelection();
  instrument.focus();
});
instrument.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    add.click();
  }
});

interval.addEventListener("change", () => {
  const daily = interval.value === "1day";
  $("hours").hidden = daily;
  $("hours").disabled = daily;
});

function message(text, state = "") {
  status.textContent = text;
  status.className = state;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  const entries = entriesForDownload();
  if (!entries.length) {
    message("Enter at least one stock or index.", "error");
    instrument.focus();
    return;
  }
  submit.disabled = true;
  submit.textContent = "Fetching…";
  message("Requesting candles from Breeze. Larger exports may take a few minutes.");
  try {
    const payload = Object.fromEntries(new FormData(form));
    payload.instruments = entries;
    const response = await fetch("/api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const result = await response.json();
      throw new Error(result.error || "Download failed.");
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1]
      || (entries.length > 1 ? "breeze-history.zip" : "breeze-history.csv");
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const count = Number(response.headers.get("X-Candle-Count"));
    const files = Number(response.headers.get("X-Instrument-Count"));
    const empty = Number(response.headers.get("X-Empty-Instrument-Count"));
    const summary = entries.length > 1 ? ` across ${numbers.format(files)} CSV files` : "";
    const missing = empty ? ` Breeze returned no candles for ${numbers.format(empty)} of those files.` : "";
    message(`Downloaded ${numbers.format(count)} candles${summary}.${missing}`, "success");
  } catch (error) {
    message(error.message || "Download failed. Try again.", "error");
  } finally {
    submit.disabled = false;
    updateDownloadButton();
  }
});
