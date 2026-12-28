"use strict";

function createNiftyPicker({ kind, provider, today, fromDate, toDate, yesterday }) {
  const find = (id) => document.getElementById(id);
  const product = find("nifty-product");
  const source = find("nifty-source");
  const year = find("nifty-year");
  const cycle = find("nifty-cycle");
  const expiry = find("nifty-expiry");
  const strike = find("nifty-strike");
  const side = find("nifty-side");
  const load = find("nifty-load");
  const add = find("nifty-add");
  const clear = find("nifty-clear");
  const expiryDay = find("nifty-expiry-day");
  const status = find("nifty-status");
  const list = find("nifty-selected");
  const selected = new Map();
  const loadedContracts = new Map();
  let expiryRows = [];
  let revision = 0;
  let contractRevision = 0;
  let sourceLoaded = false;

  const archived = () => source.value === "expired";
  const options = () => product.value === "options";
  const contractsForExpiry = () => loadedContracts.get(expiry.value) ?? [];

  function currentSelection() {
    return contractsForExpiry().filter((item) => item.product === product.value
      && (!options() || (strike.value && (strike.value === "all" || item.strike === strike.value)
        && (!side.value || item.side === side.value))));
  }

  function updateActions() {
    add.disabled = !currentSelection().length;
    clear.disabled = selected.size === 0 && !currentSelection().length;
    expiryDay.disabled = !expiry.value || expiry.value > yesterday;
  }

  function renderSelection() {
    list.replaceChildren();
    for (const item of selected.values()) {
      const text = item.product === "futures" ? `${item.expiry} FUT` : `${item.expiry} ${item.strike} ${item.side}`;
      const chip = document.createElement("li");
      const label = document.createElement("span");
      const remove = document.createElement("button");
      label.textContent = text;
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `Remove ${text}`);
      remove.addEventListener("click", () => {
        selected.delete(item.instrument);
        renderSelection();
        expiry.focus();
      });
      chip.append(label, remove);
      list.append(chip);
    }
    list.hidden = !selected.size;
    updateActions();
  }

  function renderStrikes() {
    const previous = strike.value;
    const strikes = [...new Set(contractsForExpiry().filter((item) => item.product === "options"
      && (!side.value || item.side === side.value)).map((item) => item.strike))].sort((a, b) => Number(a) - Number(b));
    strike.replaceChildren(new Option("Choose strike", ""));
    if (strikes.length) {
      strike.add(new Option("All strikes", "all"));
      for (const value of strikes) strike.add(new Option(value, value));
    }
    if (previous === "all" || strikes.includes(previous)) strike.value = previous;
    strike.disabled = !strikes.length;
    if (!strikes.length) strike.value = "";
    updateActions();
  }

  function showExpiries() {
    const previous = expiry.value;
    const rows = expiryRows.filter((item) => options()
      ? item.cycle && (!cycle.value || cycle.value === item.cycle) : item.futures);
    expiry.replaceChildren(new Option("Choose expiry", ""), ...rows.map((item) =>
      new Option(options() ? `${item.date} · ${item.cycle}` : item.date, item.date)));
    expiry.disabled = !rows.length;
    if (rows.some((item) => item.date === previous)) expiry.value = previous;
    else strike.value = "";
    renderStrikes();
    return rows.length;
  }

  function refreshFields() {
    const current = Number(today.slice(0, 4));
    const earliest = provider.value === "fyers-prime" ? 2018 : current - 2;
    const previous = Number(year.value);
    year.replaceChildren(...Array.from({ length: current - earliest + 1 }, (_, index) =>
      new Option(String(current - index), String(current - index))));
    year.value = String(previous >= earliest && previous <= current ? previous : current);
    find("nifty-year-label").hidden = !archived();
    find("nifty-cycle-label").hidden = !options();
    find("nifty-option-fields").hidden = !options();
  }

  async function lookup(action, extra = {}) {
    const payload = { provider: provider.value, source: source.value, action, ...extra };
    if (archived()) {
      payload.fyersAppId = find("fyers-app").value.trim();
      payload.fyersAccessToken = find("fyers-token").value.trim();
      if (!payload.fyersAppId || !payload.fyersAccessToken) {
        throw new Error("Sign in to FYERS first to load expired contracts.");
      }
    }
    const response = await fetch("/api/nifty-contracts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw await responseError(response);
    return response.json();
  }

  function resetLists() {
    revision += 1;
    contractRevision += 1;
    load.disabled = false;
    expiryRows = [];
    sourceLoaded = false;
    loadedContracts.clear();
    showExpiries();
    status.textContent = "Load expiry dates for your selected contract type.";
  }

  async function loadExpiries() {
    resetLists();
    const version = revision;
    load.disabled = true;
    status.textContent = "Loading NIFTY expiries…";
    try {
      const result = await lookup("expiries", archived() ? { year: Number(year.value) } : {});
      if (version !== revision) return;
      expiryRows = result.expiries;
      sourceLoaded = true;
      status.textContent = showExpiries() ? "Choose an expiry." : "No expiries found for this selection.";
    } catch (error) {
      if (version === revision) status.textContent = error.message;
    } finally {
      if (version === revision) load.disabled = false;
    }
  }

  async function loadContracts() {
    const day = expiry.value;
    const version = ++contractRevision;
    strike.value = "";
    renderStrikes();
    if (!day) return;
    try {
      if (!loadedContracts.has(day)) {
        status.textContent = "Loading NIFTY contracts…";
        const result = await lookup("contracts", { expiry: day });
        if (version !== contractRevision) return;
        loadedContracts.set(day, result.contracts);
      }
      renderStrikes();
      status.textContent = options() ? "Choose a strike and option side, then add the contracts."
        : "Add this futures contract or prepare the download.";
    } catch (error) {
      if (version === contractRevision) status.textContent = error.message;
    }
  }

  load.addEventListener("click", loadExpiries);
  source.addEventListener("change", () => { refreshFields(); resetLists(); });
  year.addEventListener("change", resetLists);
  provider.addEventListener("change", () => { refreshFields(); resetLists(); });
  kind.addEventListener("change", () => {
    if (kind.value === "nifty" && !archived() && !sourceLoaded && !load.disabled) loadExpiries();
  });
  for (const field of [product, cycle]) {
    field.addEventListener("change", () => {
      refreshFields();
      if (sourceLoaded) {
        status.textContent = showExpiries() ? "Choose an expiry." : "No expiries found for this selection.";
        loadContracts();
      }
    });
  }
  expiry.addEventListener("change", loadContracts);
  strike.addEventListener("change", updateActions);
  side.addEventListener("change", renderStrikes);
  expiryDay.addEventListener("click", () => {
    if (expiry.value && expiry.value <= yesterday) fromDate.value = toDate.value = expiry.value;
  });
  add.addEventListener("click", () => {
    for (const item of currentSelection()) selected.set(item.instrument, item);
    expiry.value = strike.value = "";
    contractRevision += 1;
    renderStrikes();
    renderSelection();
    status.textContent = "Choose another expiry or prepare the download.";
  });
  clear.addEventListener("click", () => {
    selected.clear();
    expiry.value = strike.value = "";
    contractRevision += 1;
    renderStrikes();
    renderSelection();
  });
  refreshFields();
  resetLists();

  return { contracts: () => [...new Map(
    [...selected, ...currentSelection().map((item) => [item.instrument, item])],
  ).values()] };
}
