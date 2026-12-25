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
let highlighted = -1;
const selected = [];
const listHint = "Paste a list separated by commas or new lines.";

function pendingInstruments() {
  return instrument.value.split(/[,\r\n]+/)
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => ({ instrument: name, exchange: exchange.value }));
}

function entryKey(item) {
  return `${item.exchange}:${item.instrument.toUpperCase().replace(/\s+/g, " ")}`;
}

function entriesForDownload() {
  const entries = new Map();
  for (const item of [...selected, ...pendingInstruments()]) {
    const key = entryKey(item);
    if (!entries.has(key)) entries.set(key, item);
  }
  return [...entries.values()];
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

function activeToken() {
  const { value, selectionStart: caret } = instrument;
  const start = value.slice(0, caret).search(/[^,\r\n]*$/);
  const nextSeparator = value.slice(caret).search(/[,\r\n]/);
  const end = nextSeparator === -1 ? value.length : caret + nextSeparator;
  return { start, end, query: value.slice(start, end).trim() };
}

function closeSuggestions() {
  clearTimeout(searchTimer);
  searchVersion += 1;
  highlighted = -1;
  suggestions.replaceChildren();
  suggestions.hidden = true;
  instrument.setAttribute("aria-expanded", "false");
  instrument.removeAttribute("aria-activedescendant");
}

function updateEditor() {
  add.disabled = !pendingInstruments().length;
  updateDownloadButton();
}

function chooseSuggestion(item, token) {
  const symbol = /[,\r\n]/.test(item.symbol) ? item.code : item.symbol;
  const separator = instrument.value[token.start - 1] === "," ? " " : "";
  instrument.setRangeText(separator + symbol, token.start, token.end, "end");
  closeSuggestions();
  updateEditor();
  lookup.textContent = `${item.name} · Breeze code ${item.code}`;
}

function showSuggestions(items, token) {
  const used = new Set(entriesForDownload().map(entryKey));
  for (const item of items) {
    if (!token.query && [item.symbol, item.code, item.name]
      .some((instrument) => used.has(entryKey({ instrument, exchange: item.exchange })))) continue;

    const option = document.createElement("li");
    option.id = `instrument-option-${suggestions.children.length}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    const symbol = document.createElement("strong");
    symbol.textContent = item.symbol;
    const name = document.createElement("span");
    name.textContent = `${item.name} · ${item.code}`;
    option.append(symbol, name);
    option.addEventListener("mousedown", (event) => event.preventDefault());
    option.addEventListener("click", () => chooseSuggestion(item, token));
    suggestions.append(option);
  }
  suggestions.hidden = !suggestions.children.length;
  instrument.setAttribute("aria-expanded", String(!suggestions.hidden));
}

function scheduleLookup() {
  closeSuggestions();
  updateEditor();
  lookup.textContent = listHint;
  if (document.activeElement !== instrument) return;

  const token = activeToken();
  const { query } = token;
  if (!query && !token.start) return;
  const version = searchVersion;
  searchTimer = setTimeout(async () => {
    const params = new URLSearchParams({ q: query, exchange: exchange.value });
    try {
      const response = await fetch(`/api/instruments?${params}`);
      const result = await response.json();
      if (version !== searchVersion) return;
      if (!response.ok) throw new Error(result.error);
      showSuggestions(result, token);
      if (query && !result.length) {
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
instrument.addEventListener("focus", scheduleLookup);
instrument.addEventListener("click", scheduleLookup);
instrument.addEventListener("blur", closeSuggestions);
exchange.addEventListener("change", scheduleLookup);
add.addEventListener("click", () => {
  selected.splice(0, selected.length, ...entriesForDownload());
  instrument.value = "";
  scheduleLookup();
  renderSelection();
  instrument.focus();
});
instrument.addEventListener("keydown", (event) => {
  if (event.isComposing || suggestions.hidden) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeSuggestions();
  } else if (event.key === "Enter" && highlighted >= 0) {
    event.preventDefault();
    suggestions.children[highlighted].click();
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    suggestions.children[highlighted]?.setAttribute("aria-selected", "false");
    const length = suggestions.children.length;
    const offset = event.key === "ArrowDown" ? 1 : -1;
    highlighted = highlighted < 0 && offset < 0 ? length - 1 : (highlighted + offset + length) % length;
    const option = suggestions.children[highlighted];
    option.setAttribute("aria-selected", "true");
    instrument.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  }
});
instrument.addEventListener("keyup", (event) => {
  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) scheduleLookup();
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
