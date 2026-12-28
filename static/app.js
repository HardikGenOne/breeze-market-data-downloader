const $ = (id) => document.getElementById(id);
const form = $("export");
const dataSource = $("bulk-provider");
const exchange = $("exchange");
const instrument = $("instrument");
const suggestions = $("instruments");
const lookup = $("lookup");
const added = $("selected-instruments");
const add = $("add-instrument");
const clearInstruments = $("clear-instruments");
const product = $("product");
const expirySource = $("expiry-source");
const expiryCycle = $("expiry-cycle");
const expiry = $("expiry");
const manualExpiry = $("manual-expiry");
const optionSide = $("option-side");
const strike = $("strike");
const includeGreeks = $("include-greeks");
const riskFree = $("risk-free-rate");
const dividendYield = $("dividend-yield");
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
const yesterday = indiaDate(new Date(Date.now() - 86400000));
startDate.max = endDate.max = today;
startDate.value = indiaDate(new Date(Date.now() - 6 * 86400000));
endDate.value = today;

let searchTimer;
let searchVersion = 0;
let highlighted = -1;
const contractCatalogs = new Map();
const loadingCatalogs = new Set();
let derivativeDraft = false;
const selected = [];
const listHint = "Paste a list separated by commas or new lines.";

function pendingInstruments() {
  if (product.value !== "cash") {
    if (!derivativeDraft || contractInputError()) return [];
    return [{
      product: product.value,
      expiry: expiryDate(),
      side: product.value === "options" ? optionSide.value : "",
      strike: product.value === "options" ? strike.value.trim() : "",
      exchange: "NFO",
      instrument: "NIFTY",
    }];
  }
  return instrument.value.split(/[,\r\n]+/)
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => ({ instrument: name, exchange: exchange.value }));
}

function entryKey(item) {
  if (item.product && item.product !== "cash") {
    return [item.product, item.expiry, item.side, Number(item.strike)].join(":");
  }
  return `${item.exchange}:${item.instrument.toUpperCase().replace(/\s+/g, " ")}`;
}

function selectionLabel(item) {
  if (item.product === "futures") return `NIFTY FUT · ${item.expiry}`;
  if (item.product === "options") return `NIFTY · ${item.expiry} · ${item.strike} ${item.side}`;
  return `${item.exchange} · ${item.instrument}`;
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
  if (submit.disabled) return;
  submit.textContent = isFyers(dataSource.value) ? "Prepare FYERS download"
    : entriesForDownload().length > 1 ? "Download ZIP" : "Download CSV";
}

function updateGreeksFields() {
  const hasOptions = product.value === "options" || selected.some((item) => item.product === "options");
  const daily = interval.value === "1day";
  $("greeks-fields").hidden = !hasOptions;
  includeGreeks.disabled = !hasOptions || daily;
  const useRates = !includeGreeks.disabled && includeGreeks.checked;
  $("greeks-rates").hidden = !useRates;
  riskFree.disabled = dividendYield.disabled = !useRates;
  riskFree.required = dividendYield.required = useRates;
  $("greeks-hint").textContent = daily ? "Greeks require an intraday timeframe."
    : "Uses matching intraday spot and option closes. Rates are fixed for this export.";
}

function renderSelection() {
  added.replaceChildren();
  for (const [index, item] of selected.entries()) {
    const chip = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = selectionLabel(item);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${selectionLabel(item)}`);
    remove.addEventListener("click", () => {
      selected.splice(index, 1);
      renderSelection();
      (product.value === "cash" ? instrument : expiry).focus();
    });
    chip.append(name, remove);
    added.append(chip);
  }
  added.hidden = selected.length === 0;
  updateEditor();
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
  clearInstruments.disabled = !(selected.length || instrument.value || derivativeDraft);
  updateDownloadButton();
  updateGreeksFields();
}

function expiryDate() {
  return expiry.value === "manual" ? manualExpiry.value : expiry.value;
}

function contractInputError() {
  if (!expiryDate()) return "Choose a NIFTY contract expiry.";
  if (product.value === "futures") return "";
  if (!optionSide.value) return "Choose CE or PE for the NIFTY option.";
  const value = strike.value.trim();
  if (!/^[0-9]{1,8}(?:\.[0-9]{1,4})?$/.test(value) || Number(value) <= 0) {
    return "Enter a positive NIFTY option strike price.";
  }
  return "";
}

function updateContractFields() {
  $("manual-expiry-field").hidden = expiry.value !== "manual";
  const archive = expirySource.value === "historical";
  const catalog = contractCatalogs.get(expirySource.value);
  const series = catalog?.options[expiryDate()];
  const strikes = (archive ? series?.strikes : series)?.[optionSide.value] ?? [];
  $("strike-list").replaceChildren(...strikes.map((value) => new Option(value)));
  updateEditor();
}

function showExpiryChoices() {
  const previous = expiry.value;
  const archive = expirySource.value === "historical";
  const options = product.value === "options";
  $("expiry-cycle-field").hidden = !(archive && options);
  const catalog = contractCatalogs.get(expirySource.value);
  const dates = options ? Object.keys(catalog?.options ?? {})
    .filter((date) => !archive || catalog.options[date].cycle === expiryCycle.value) : catalog?.futures ?? [];
  expiry.replaceChildren(new Option("Choose expiry", ""), ...dates.map((date) => new Option(date)),
    new Option("Enter an expiry date", "manual"));
  expiry.value = previous === "manual" || dates.includes(previous) ? previous : "";
  updateContractFields();
}

function catalogHint(source, data) {
  if (source !== "historical") return "Add contracts to combine them in one ZIP.";
  if (data.unavailable_weeks) {
    return "Some NSE reports were unavailable. Use a manual expiry for any missing contract.";
  }
  return "Strikes are from NSE expiry-day reports. Add contracts to combine them in one ZIP.";
}

async function loadContracts() {
  if (isFyers(dataSource.value)) {
    lookup.textContent = "FYERS downloads support NSE stocks.";
    return;
  }
  const source = expirySource.value;
  if (contractCatalogs.has(source)) {
    lookup.textContent = catalogHint(source, contractCatalogs.get(source));
    return;
  }
  lookup.textContent = source === "historical" ? "Loading historical NSE expiries…" : "Loading listed NIFTY expiries…";
  if (loadingCatalogs.has(source)) return;
  loadingCatalogs.add(source);
  try {
    const response = await fetch(source === "historical" ? "/api/contracts?history=1" : "/api/contracts");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    contractCatalogs.set(source, data);
    if (!isFyers(dataSource.value) && product.value !== "cash" && expirySource.value === source) {
      showExpiryChoices();
      lookup.textContent = catalogHint(source, data);
    }
  } catch (error) {
    if (!isFyers(dataSource.value) && product.value !== "cash" && expirySource.value === source) {
      lookup.textContent = error.message || "Could not load listed contracts. You can enter the expiry manually.";
    }
  } finally {
    loadingCatalogs.delete(source);
  }
}

product.addEventListener("change", () => {
  closeSuggestions();
  const cash = product.value === "cash";
  $("cash-fields").hidden = !cash;
  $("contract-fields").hidden = cash;
  $("option-fields").hidden = product.value !== "options";
  derivativeDraft = false;
  expiry.value = manualExpiry.value = optionSide.value = strike.value = "";
  if (cash) {
    scheduleLookup();
  } else {
    showExpiryChoices();
    loadContracts();
  }
});

for (const field of [expirySource, expiryCycle]) {
  field.addEventListener("change", () => {
    derivativeDraft = false;
    expiry.value = manualExpiry.value = strike.value = "";
    showExpiryChoices();
    loadContracts();
  });
}
for (const field of [expiry, manualExpiry, optionSide]) {
  field.addEventListener("change", () => {
    derivativeDraft = true;
    updateContractFields();
  });
}
strike.addEventListener("input", () => {
  derivativeDraft = true;
  updateEditor();
});

function chooseSuggestion(item, token) {
  const fyers = isFyers(dataSource.value);
  const symbol = fyers || /[,\r\n]/.test(item.symbol) ? item.code : item.symbol;
  const separator = instrument.value[token.start - 1] === "," ? " " : "";
  instrument.setRangeText(separator + symbol, token.start, token.end, "end");
  closeSuggestions();
  updateEditor();
  lookup.textContent = fyers ? `${item.name} · NSE:${item.code}` : `${item.name} · Breeze code ${item.code}`;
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
  const provider = dataSource.value;
  if (isFyers(provider) && (product.value !== "cash" || exchange.value !== "NSE")) {
    lookup.textContent = "FYERS downloads support NSE stocks.";
    return;
  }
  if (document.activeElement !== instrument) return;

  const token = activeToken();
  const { query } = token;
  if (!query && !token.start) return;
  const version = searchVersion;
  searchTimer = setTimeout(async () => {
    const params = new URLSearchParams({ q: query, exchange: exchange.value, provider });
    try {
      const response = await fetch(`/api/instruments?${params}`);
      const result = await response.json();
      if (version !== searchVersion) return;
      if (!response.ok) throw new Error(result.error);
      showSuggestions(result, token);
      if (query && !result.length) {
        lookup.textContent = isFyers(provider) ? "No matching FYERS stocks." : "No matches. You can enter a Breeze code directly.";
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
  if (!pendingInstruments().length) return;
  selected.splice(0, selected.length, ...entriesForDownload());
  if (product.value === "cash") {
    instrument.value = "";
    scheduleLookup();
    instrument.focus();
  } else {
    derivativeDraft = false;
    strike.value = "";
    if (product.value === "futures") expiry.value = manualExpiry.value = "";
    updateContractFields();
    (product.value === "options" ? strike : expiry).focus();
  }
  renderSelection();
});
clearInstruments.addEventListener("click", () => {
  selected.length = 0;
  instrument.value = "";
  derivativeDraft = false;
  expiry.value = manualExpiry.value = optionSide.value = strike.value = "";
  if (product.value === "cash") {
    scheduleLookup();
    instrument.focus();
  } else {
    closeSuggestions();
    updateContractFields();
    expiry.focus();
  }
  renderSelection();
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
  updateGreeksFields();
});
includeGreeks.addEventListener("change", updateGreeksFields);

function message(text, state = "") {
  status.textContent = text;
  status.className = state;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submit.disabled || dataSource.disabled) return;
  if (isFyers(dataSource.value)) {
    await prepareBulkDownload();
    return;
  }
  if (product.value !== "cash" && (derivativeDraft || !selected.length)) {
    const error = contractInputError();
    if (error) {
      message(error, "error");
      return;
    }
  }
  const entries = entriesForDownload();
  if (!entries.length) {
    message("Enter at least one stock or index.", "error");
    instrument.focus();
    return;
  }
  dataSource.disabled = submit.disabled = true;
  submit.textContent = "Fetching…";
  message("Requesting candles from Breeze. Larger exports may take a few minutes.");
  try {
    const payload = Object.fromEntries(new FormData(form));
    payload.provider = "breeze";
    payload.instruments = entries;
    if (!includeGreeks.disabled && includeGreeks.checked) {
      payload.includeGreeks = true;
      payload.riskFreeRate = riskFree.value;
      payload.dividendYield = dividendYield.value;
    }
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
    const summary = entries.length > 1 ? ` across ${numbers.format(files)} CSV ${files === 1 ? "file" : "files"}` : "";
    const missing = empty ? ` Breeze returned no candles for ${numbers.format(empty)} of those files.` : "";
    const optionRows = Number(response.headers.get("X-Option-Row-Count"));
    const greekRows = Number(response.headers.get("X-Greeks-Row-Count"));
    const greekSummary = optionRows ? ` Greeks calculated for ${numbers.format(greekRows)} of ${numbers.format(optionRows)} option ${optionRows === 1 ? "candle" : "candles"}.` : "";
    message(`Downloaded ${numbers.format(count)} ${count === 1 ? "candle" : "candles"}${summary}.${missing}${greekSummary}`, "success");
  } catch (error) {
    const limit = error.message?.includes("too many Breeze requests");
    const cash = entries.every((item) => !item.product || item.product === "cash");
    message(limit && cash ? "This selection is too large for one request. Choose Bulk download."
      : error.message || "Download failed. Try again.", "error");
  } finally {
    dataSource.disabled = submit.disabled = false;
    updateDownloadButton();
  }
});

const prepareBulkDownload = createBulkDownload({
  draft: () => ({
    instruments: entriesForDownload(),
    interval: interval.value,
    fromDate: startDate.value,
    toDate: endDate.value,
    fromTime: $("fromTime").value,
    toTime: $("toTime").value,
  }),
  today: () => indiaDate(new Date()),
  notify: message,
  canWork: () => !submit.disabled,
});

function updateSource() {
  const fyers = isFyers(dataSource.value);
  $("market-source").textContent = dataSource.selectedOptions[0].textContent;
  $("bulk-open").hidden = fyers;
  submit.formNoValidate = fyers;
  endDate.max = fyers ? yesterday : today;
  if (fyers && endDate.value > endDate.max) endDate.value = endDate.max;
  if (fyers) $("fyers-credentials").open = true;
  message(fyers ? "FYERS downloads use completed days and can be paused and resumed."
    : "CSV includes open interest when Breeze supplies it.");
  scheduleLookup();
  if (product.value !== "cash") loadContracts();
}

dataSource.addEventListener("change", updateSource);
updateSource();

const compare = $("compare");
const compareFrom = $("compare-from");
const compareTo = $("compare-to");
const compareRun = $("compare-run");
const compareFile = $("compare-file");
const compareStatus = $("compare-status");
compareFrom.max = compareTo.max = yesterday;
compareFrom.value = indiaDate(new Date(Date.now() - 7 * 86400000));
compareTo.value = yesterday;

compare.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (compareRun.disabled) return;
  const breezeKey = $("appKey");
  const breezeToken = $("loginToken");
  if (!breezeKey.reportValidity() || !breezeToken.reportValidity()) return;
  const fyersApp = $("fyers-app");
  const fyersToken = $("fyers-token");
  if (!fyersApp.value.trim() || !fyersToken.value.trim()) {
    $("fyers-credentials").open = true;
    (!fyersApp.value.trim() ? fyersApp : fyersToken).focus();
    compareStatus.textContent = "Enter the FYERS App ID and access token above.";
    return;
  }
  if (compareFile.hasAttribute("href")) URL.revokeObjectURL(compareFile.href);
  compareFile.removeAttribute("href");
  compareFile.hidden = true;
  compareRun.disabled = true;
  compareStatus.textContent = "Fetching and comparing both feeds…";
  try {
    const payload = {
      ...Object.fromEntries(new FormData(compare)),
      appKey: breezeKey.value,
      loginToken: breezeToken.value,
      fyersAppId: fyersApp.value,
      fyersAccessToken: fyersToken.value,
    };
    const response = await fetch("/api/compare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw await responseError(response);
    const summary = JSON.parse(response.headers.get("X-Comparison-Summary"));
    const archive = await response.blob();
    compareFile.href = URL.createObjectURL(archive);
    compareFile.hidden = false;
    compareStatus.textContent = summary.breeze_candles || summary.fyers_candles
      ? [
        `${numbers.format(summary.match)} exact matches`,
        `${numbers.format(summary.different)} with differences`,
        `${numbers.format(summary.incomplete)} incomplete`,
        `${numbers.format(summary.breeze_only)} Breeze only`,
        `${numbers.format(summary.fyers_only)} FYERS only`,
      ].join(" · ")
      : "Neither feed returned candles for this sample.";
  } catch (error) {
    compareStatus.textContent = error.message || "Comparison failed. Try again.";
  } finally {
    compareRun.disabled = false;
  }
});
