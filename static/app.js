"use strict";

const $ = (id) => document.getElementById(id);
const form = $("export");
const provider = $("bulk-provider");
const kind = $("market-kind");
const instrument = $("instrument");
const suggestions = $("instruments");
const lookup = $("lookup");
const added = $("selected-instruments");
const add = $("add-instrument");
const clear = $("clear-instruments");
const interval = $("interval");
const startDate = $("fromDate");
const endDate = $("toDate");
const status = $("status");

const timeInIndia = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
});

function indiaDate(day) {
  const parts = Object.fromEntries(timeInIndia.formatToParts(day).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

const today = indiaDate(new Date());
const yesterday = indiaDate(new Date(Date.now() - 86400000));
startDate.max = endDate.max = yesterday;
startDate.value = indiaDate(new Date(Date.now() - 6 * 86400000));
endDate.value = yesterday;

let searchTimer;
let searchVersion = 0;
let highlighted = -1;
const cashDrafts = {
  stocks: { input: "", selected: [] },
  indices: { input: "", selected: [] },
};
let cashKind = kind.value === "indices" ? "indices" : "stocks";
const selectedSymbols = () => cashDrafts[cashKind].selected;
const listHint = "Paste a list separated by commas or new lines.";
const earliestIndexDate = $("indices-start");

function pendingSymbols() {
  return instrument.value.split(/[,\r\n]+/).map((name) => name.trim()).filter(Boolean);
}

function symbolKey(name) {
  return name.toUpperCase().replace(/\s+/g, " ").replace(/^NSE:/, "");
}

function symbolsForDownload() {
  const symbols = new Map();
  for (const name of [...selectedSymbols(), ...pendingSymbols()]) {
    const key = symbolKey(name);
    if (!symbols.has(key)) symbols.set(key, name);
  }
  return [...symbols.values()];
}

function updateButtons() {
  add.disabled = pendingSymbols().length === 0;
  clear.disabled = selectedSymbols().length === 0 && instrument.value.length === 0;
}

function renderSelection() {
  const selected = selectedSymbols();
  added.replaceChildren();
  for (const [index, item] of selected.entries()) {
    const chip = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = item;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${item}`);
    remove.addEventListener("click", () => {
      selected.splice(index, 1);
      renderSelection();
      instrument.focus();
    });
    chip.append(name, remove);
    added.append(chip);
  }
  added.hidden = selected.length === 0;
  updateButtons();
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

function chooseSuggestion(item, token) {
  const separator = instrument.value[token.start - 1] === "," ? " " : "";
  instrument.setRangeText(separator + item.code, token.start, token.end, "end");
  closeSuggestions();
  updateButtons();
  lookup.textContent = `${item.name} · NSE:${item.code}`;
}

function showSuggestions(items, token) {
  const used = new Set(symbolsForDownload().map(symbolKey));
  for (const item of items) {
    if (!token.query && [item.symbol, item.code, item.name].some((name) => used.has(symbolKey(name)))) continue;
    const option = document.createElement("li");
    option.id = `instrument-option-${suggestions.children.length}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    const symbol = document.createElement("strong");
    symbol.textContent = cashKind === "indices" ? item.name : item.symbol;
    const name = document.createElement("span");
    name.textContent = cashKind === "indices" ? `NSE:${item.code}` : `${item.name} · ${item.code}`;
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
  updateButtons();
  lookup.textContent = cashKind === "indices" ? "Click the field to browse indices, or type a name." : listHint;
  if (document.activeElement !== instrument) return;
  const token = activeToken();
  if (!token.query && !token.start && cashKind !== "indices") return;
  const version = searchVersion;
  searchTimer = setTimeout(async () => {
    const params = new URLSearchParams({ q: token.query, provider: provider.value, kind: cashKind });
    try {
      const response = await fetch(`/api/instruments?${params}`);
      const result = await response.json();
      if (version !== searchVersion) return;
      if (!response.ok) throw new Error(result.error);
      showSuggestions(result, token);
      if (token.query && !result.length) lookup.textContent = "No matching FYERS symbols.";
    } catch (error) {
      if (version === searchVersion) lookup.textContent = error.message || "Symbol search is unavailable.";
    }
  }, 220);
}

for (const event of ["input", "focus", "click"]) instrument.addEventListener(event, scheduleLookup);
instrument.addEventListener("blur", closeSuggestions);
provider.addEventListener("change", scheduleLookup);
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

add.addEventListener("click", () => {
  const selected = selectedSymbols();
  selected.splice(0, selected.length, ...symbolsForDownload());
  instrument.value = "";
  scheduleLookup();
  renderSelection();
  instrument.focus();
});

clear.addEventListener("click", () => {
  selectedSymbols().length = 0;
  instrument.value = "";
  scheduleLookup();
  renderSelection();
  instrument.focus();
});

interval.addEventListener("change", () => {
  const daily = interval.value === "1day";
  $("hours").hidden = $("hours").disabled = daily;
  updateIndexDate();
});

const prepare = createBulkDownload({
  kind,
  draft: () => ({
    instruments: kind.value === "nifty" ? nifty.contracts()
      : symbolsForDownload().map((name) => ({ instrument: name, exchange: "NSE" })),
    kind: kind.value,
    interval: interval.value,
    fromDate: startDate.value,
    toDate: endDate.value,
    fromTime: $("fromTime").value,
    toTime: $("toTime").value,
  }),
  today: () => indiaDate(new Date()),
  notify: (text, state) => {
    status.textContent = text;
    status.className = state;
  },
});

const nifty = createNiftyPicker({
  kind, provider, today, fromDate: startDate, toDate: endDate, yesterday,
});

kind.addEventListener("change", () => {
  $("stock-fields").hidden = kind.value === "nifty";
  $("nifty-fields").hidden = kind.value !== "nifty";
  closeSuggestions();
  if (kind.value !== "nifty") {
    cashDrafts[cashKind].input = instrument.value;
    cashKind = kind.value;
    instrument.value = cashDrafts[cashKind].input;
    const indices = cashKind === "indices";
    $("instrument-label").textContent = indices ? "NSE spot indices" : "NSE stocks";
    instrument.placeholder = indices ? "NIFTY 50, BANKNIFTY, India VIX, NIFTY IT" : "SBIN, RELIANCE, INFY";
    suggestions.setAttribute("aria-label", indices ? "Index suggestions" : "Stock suggestions");
    added.setAttribute("aria-label", indices ? "Indices added to this download" : "Stocks added to this download");
    renderSelection();
    scheduleLookup();
  }
  updateIndexDate();
});

function updateIndexDate() {
  earliestIndexDate.hidden = kind.value !== "indices" || provider.value !== "fyers-prime" || interval.value === "1day";
}

provider.addEventListener("change", updateIndexDate);
earliestIndexDate.addEventListener("click", () => { startDate.value = "2017-12-04"; });
kind.dispatchEvent(new Event("change"));

form.addEventListener("submit", (event) => {
  event.preventDefault();
  prepare();
});
