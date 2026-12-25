const $ = (id) => document.getElementById(id);
const form = $("export");
const exchange = $("exchange");
const instrument = $("instrument");
const suggestions = $("instruments");
const lookup = $("lookup");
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
function scheduleLookup() {
  clearTimeout(searchTimer);
  const version = ++searchVersion;
  const query = instrument.value.trim();
  suggestions.replaceChildren();
  lookup.textContent = "";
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
  submit.disabled = true;
  submit.textContent = "Fetching…";
  message("Requesting candles from Breeze. Larger exports may take a few minutes.");
  try {
    const response = await fetch("/api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    if (!response.ok) {
      const result = await response.json();
      throw new Error(result.error || "Download failed.");
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1]
      || "breeze-history.csv";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const count = Number(response.headers.get("X-Candle-Count"));
    message(`Downloaded ${numbers.format(count)} candles.`, "success");
  } catch (error) {
    message(error.message || "Download failed. Try again.", "error");
  } finally {
    submit.disabled = false;
    submit.textContent = "Download CSV";
  }
});
