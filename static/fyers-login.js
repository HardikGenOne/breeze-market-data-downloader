"use strict";

(() => {
  const find = (id) => document.getElementById(id);
  const callback = new URL("/fyers/callback", location.origin);
  const statePattern = /^[0-9a-f]{64}$/;
  const channelFor = (state) => typeof BroadcastChannel === "function"
    ? new BroadcastChannel(`fyers-sign-in-${state}`) : null;
  const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

  function relayCallback() {
    const returned = new URL(location.href);
    const state = returned.searchParams.get("state");
    const code = returned.searchParams.get("auth_code");
    const status = find("fyers-callback-status");
    history.replaceState(null, "", callback.pathname);
    if (!statePattern.test(state ?? "")) {
      status.textContent = "FYERS did not return a matching sign-in. Return to the downloader and start again.";
      return;
    }
    const copy = find("fyers-copy-callback");
    const channel = channelFor(state);
    copy.hidden = false;
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(returned.href);
        status.textContent = "Callback URL copied. Paste it in the downloader’s Finish sign-in section.";
      } catch {
        const field = find("fyers-copy-value");
        field.value = returned.href;
        field.hidden = false;
        field.select();
      }
    });
    if (channel) {
      channel.onmessage = ({ data }) => {
        if (data?.type !== "received") return;
        channel.close();
        copy.hidden = true;
        find("fyers-copy-value").hidden = true;
        status.textContent = "Sign-in returned to the downloader. You can close this tab.";
        window.close();
      };
      channel.postMessage({ type: "result", state, code });
    }
    status.textContent = "Return to the downloader. If sign-in hasn’t completed, copy the callback URL.";
  }

  function connectLogin() {
    const button = find("fyers-login");
    const app = find("fyers-app");
    const secret = find("fyers-secret");
    const token = find("fyers-token");
    const status = find("fyers-login-status");
    const manual = find("fyers-login-manual");
    const manualUrl = find("fyers-callback-url");
    find("fyers-redirect").textContent = callback.href;
    let pending;
    let cachedHash;
    let generatedFor;

    function reset() {
      pending?.channel?.close();
      pending = null;
      manual.hidden = true;
      manualUrl.value = "";
    }

    async function finish(state, code) {
      const attempt = pending;
      if (!attempt || attempt.state !== state || attempt.appId !== app.value.trim()
          || attempt.expires < Date.now()) {
        status.textContent = "This callback does not match the current sign-in. Start sign-in again.";
        return;
      }
      if (attempt.exchanging) return;
      if (!code) {
        reset();
        status.textContent = "FYERS did not return an authorization code. Start sign-in again.";
        return;
      }
      attempt.exchanging = true;
      button.disabled = true;
      status.textContent = "Getting your FYERS access token…";
      try {
        const response = await fetch("/api/fyers-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ authCode: code, appIdHash: attempt.hash }),
        });
        const data = await response.json();
        if (!response.ok || typeof data?.access_token !== "string") {
          throw new Error(data?.error || "FYERS could not generate an access token.");
        }
        if (pending === attempt && app.value.trim() === attempt.appId) {
          token.value = data.access_token;
          generatedFor = attempt.appId;
          status.textContent = "Signed in. The FYERS access token is ready for downloads and comparisons.";
        }
      } catch (error) {
        if (pending === attempt) status.textContent = error.message || "FYERS sign-in failed. Try again.";
      } finally {
        if (pending === attempt) reset();
        button.disabled = false;
      }
    }

    button.addEventListener("click", async () => {
      const appId = app.value.trim();
      const secretId = secret.value.trim();
      if (!appId || (!secretId && cachedHash?.appId !== appId)) {
        status.textContent = "Enter the FYERS App ID and Secret ID.";
        (!appId ? app : secret).focus();
        return;
      }
      const popup = window.open("about:blank", "_blank");
      if (!popup) {
        status.textContent = "Allow pop-ups for this site, then click Sign in to FYERS again.";
        return;
      }
      popup.opener = null;
      reset();
      button.disabled = true;
      try {
        const state = toHex(crypto.getRandomValues(new Uint8Array(32)));
        if (secretId) {
          const encoded = new TextEncoder().encode(`${appId}:${secretId}`);
          const digest = await crypto.subtle.digest("SHA-256", encoded);
          encoded.fill(0);
          cachedHash = { appId, hash: toHex(new Uint8Array(digest)) };
          secret.value = "";
        }
        const channel = channelFor(state);
        pending = { appId, state, hash: cachedHash.hash, channel, expires: Date.now() + 600000 };
        if (channel) {
          channel.onmessage = ({ data }) => {
            if (data?.type !== "result" || data.state !== state) return;
            channel.postMessage({ type: "received" });
            finish(state, data.code);
          };
        }
        const login = new URL("https://api-t1.fyers.in/api/v3/generate-authcode");
        login.search = new URLSearchParams({ client_id: appId, redirect_uri: callback.href, response_type: "code", state });
        popup.location.replace(login.href);
        manual.hidden = false;
        status.textContent = "Complete login and 2FA in the FYERS tab, then return here.";
      } catch {
        popup.close();
        reset();
        status.textContent = "Could not start FYERS sign-in. Refresh this page and try again.";
      } finally {
        button.disabled = false;
      }
    });

    find("fyers-finish-login").addEventListener("click", () => {
      try {
        const url = new URL(manualUrl.value.trim());
        if (url.origin !== callback.origin || url.pathname !== callback.pathname) throw new Error();
        finish(url.searchParams.get("state"), url.searchParams.get("auth_code"));
      } catch {
        status.textContent = "Paste the full callback URL from the FYERS sign-in tab.";
      }
    });
    app.addEventListener("input", () => {
      if (generatedFor && app.value.trim() !== generatedFor) {
        token.value = "";
        generatedFor = null;
      }
    });
    token.addEventListener("input", () => { generatedFor = null; });
  }

  if (find("fyers-callback")) relayCallback();
  else if (find("fyers-login")) connectLogin();
})();
