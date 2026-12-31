// Programs that run inside `webcmd browser run`.
//
// Every function here is serialized with toString() and executed in webcmd's
// QuickJS sandbox, so it may only use its arguments, the other functions in
// this file, and the sandbox globals. No imports, no Node, no module constants.

// webcmd's sandbox has no Buffer, which Playwright's route.continue() and
// route.fulfill() need. Without this, every intercepted request hangs.
function installBuffer() {
  if (typeof Buffer !== "undefined") return;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  class SandboxBuffer extends Uint8Array {
    static from(value, encoding) {
      if (typeof value !== "string") return new SandboxBuffer(value);
      if (encoding !== "base64") return new SandboxBuffer(new TextEncoder().encode(value));
      const bytes = [];
      let bits = 0;
      let count = 0;
      for (const char of value.replace(/=+$/, "")) {
        bits = ((bits << 6) | alphabet.indexOf(char)) & 0xffff;
        count += 6;
        if (count >= 8) {
          count -= 8;
          bytes.push((bits >> count) & 255);
        }
      }
      return new SandboxBuffer(bytes);
    }
    static isBuffer(value) { return value instanceof SandboxBuffer; }
    static byteLength(value) { return SandboxBuffer.from(value).length; }
    toString(encoding) {
      if (encoding !== "base64") return new TextDecoder().decode(this);
      let text = "";
      for (let i = 0; i < this.length; i += 3) {
        const chunk = (this[i] << 16) | ((this[i + 1] || 0) << 8) | (this[i + 2] || 0);
        text += alphabet[(chunk >> 18) & 63] + alphabet[(chunk >> 12) & 63]
          + (i + 1 < this.length ? alphabet[(chunk >> 6) & 63] : "=")
          + (i + 2 < this.length ? alphabet[chunk & 63] : "=");
      }
      return text;
    }
  }
  globalThis.Buffer = SandboxBuffer;
}

function hostOf(url) {
  return (/^[a-z]+:\/\/(?:[^/@]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(url)?.[1] || "").toLowerCase();
}

function stripQuery(url) {
  return url.replace(/[?#].*$/, "");
}

function isLocalHost(host) {
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127(\.\d+){3}$/.test(host);
}

// shortcut: "same site" is the last two host labels, so every *.co.in host
// looks related; switch to a public-suffix list if that misreports a real app.
function sameSite(left, right) {
  const site = (host) => (isLocalHost(host) ? "local" : /^[\d.]+$/.test(host) ? host : host.split(".").slice(-2).join("."));
  return site(hostOf(left)) === site(hostOf(right));
}

function isRead(method) {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

function looksLikeLogin(url) {
  return /[/.](\w+-)?(log-?in|sign-?in|otp|sso|oauth2?|auth)([/.?#]|$)/i.test(url);
}

async function settle(page) {
  await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
}

// First load of the target. Refuses to go on when we are not on the page the
// user asked for: testing a sign-in wall or an error page would look like a pass.
async function openTarget(page, url) {
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await settle(page);
  const landed = page.url();
  const status = response ? response.status() : 200;
  const password = await page.locator("input[type=password]:visible").count() > 0;
  const moved = stripQuery(landed) !== stripQuery(url);
  if (status === 401 || (moved && !looksLikeLogin(url) && (password || looksLikeLogin(landed)))) {
    throw new Error(`AGENTIFY_LOGIN_REQUIRED ${stripQuery(landed)}`);
  }
  if (status >= 400) throw new Error(`AGENTIFY_BAD_PAGE The page returned HTTP ${status}`);
  // webcmd redacts result keys that contain "password", so avoid that word here.
  return { landed: stripQuery(landed), asksSignIn: password && !looksLikeLogin(url) };
}

async function responsiveProgram({ page, params }) {
  const findings = [];
  const add = (level, width, check, detail) => findings.push({ level, check, where: `${width}px`, detail });
  let target;
  for (const [index, width] of params.widths.entries()) {
    await page.setViewportSize({ width, height: width < 768 ? 800 : 900 });
    // Load again at each width: many apps choose their layout once, at startup.
    if (index === 0) target = await openTarget(page, params.url);
    else {
      await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await settle(page);
    }
    const seen = await page.evaluate((touch) => {
      const name = (el) => {
        const id = el.id ? `#${el.id}` : "";
        const cls = typeof el.className === "string" && el.className.trim() ? `.${el.className.trim().split(/\s+/)[0]}` : "";
        const text = (el.getAttribute("aria-label") || el.innerText || "").trim().replace(/\s+/g, " ").slice(0, 30);
        return `${el.tagName.toLowerCase()}${id || cls}${text ? ` "${text}"` : ""}`;
      };
      const view = document.documentElement.clientWidth;
      const out = { overflow: document.documentElement.scrollWidth - view, wide: [], clipped: [], small: [] };
      const meta = document.querySelector("meta[name=viewport]");
      out.viewportMeta = Boolean(meta && /width\s*=\s*device-width/i.test(meta.content));
      const scrollsSideways = (el) => {
        for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
          if (/auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
        }
        return false;
      };
      for (const el of document.body.querySelectorAll("*")) {
        const box = el.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) continue;
        const style = getComputedStyle(el);
        if (style.visibility === "hidden" || style.opacity === "0") continue;
        // Fully off-screen elements are usually closed drawers, so only
        // elements that cross the edge count.
        if (box.left < view && box.right > view + 1 && !scrollsSideways(el)
          && !out.wide.some((item) => item.el.contains(el))) out.wide.push({ el, by: Math.round(box.right - view) });
        const ownText = [...el.childNodes].some((node) => node.nodeType === 3 && node.data.trim());
        if (ownText && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 1
          && /hidden|clip/.test(style.overflowX) && style.textOverflow !== "ellipsis") out.clipped.push(name(el));
        if (touch && el.matches("a[href],button,input:not([type=hidden]),select,textarea,[role=button]")
          && style.display !== "inline" && (box.width < 24 || box.height < 24)
          // A small checkbox inside a big label is fine: the label is the target.
          && !(el.closest("label") && el.closest("label").getBoundingClientRect().height >= 24)) {
          out.small.push(`${name(el)} ${Math.round(box.width)}x${Math.round(box.height)}`);
        }
      }
      out.wide = out.wide.slice(0, 5).map((item) => `${name(item.el)} (+${item.by}px)`);
      out.clipped = out.clipped.slice(0, 5);
      out.smallCount = out.small.length;
      out.small = out.small.slice(0, 5);
      return out;
    }, width <= 768);
    if (width < 768 && !seen.viewportMeta) add("fail", width, "viewport-meta", "No width=device-width viewport tag, so phones show the zoomed-out desktop page");
    if (seen.overflow > 1) add("fail", width, "sideways-scroll", `Page is ${seen.overflow}px too wide. Widest: ${seen.wide.join(", ") || "unknown"}`);
    else if (seen.wide.length) add("warn", width, "cut-off", `Crosses the screen edge: ${seen.wide.join(", ")}`);
    if (seen.clipped.length) add("warn", width, "clipped-text", seen.clipped.join(", "));
    if (seen.small.length) add("warn", width, "small-tap-target", `${seen.smallCount} under 24px: ${seen.small.join(", ")}`);
    await page.screenshot({ path: `${width}.png`, fullPage: true });
  }
  return { ...target, findings, checked: params.widths.length };
}

async function formProgram({ page, params }) {
  const findings = [];
  const cases = [];
  const target = await openTarget(page, params.url);
  let armed = false;
  let sent = [];
  // Normal page-load traffic passes (GraphQL reads are POSTs). Once a case
  // starts submitting, writes and navigations stop here and never reach a server.
  await page.route("**/*", async (route) => {
    const request = route.request();
    const leaving = request.isNavigationRequest();
    if (armed && (!isRead(request.method()) || leaving)) {
      if (request.resourceType() !== "ping" && (leaving || sameSite(request.url(), params.url))) {
        sent.push(`${request.method()} ${stripQuery(request.url())}`);
      }
      return route.abort();
    }
    return route.continue();
  });
  const fieldSelector = "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]):not([type=file]),select,textarea";
  const reload = async () => {
    armed = false;
    await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await settle(page);
  };
  const forms = await page.locator("form").evaluateAll((nodes, selector) => nodes.map((form, index) => ({
    index,
    name: form.getAttribute("aria-label") || form.id || form.getAttribute("name") || `form ${index + 1}`,
    visible: form.getClientRects().length > 0,
    noValidate: form.noValidate,
    fields: [...form.querySelectorAll(selector)].map((el, position) => ({
      position,
      visible: el.getClientRects().length > 0 && !el.disabled && !el.readOnly,
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute("type") || el.tagName).toLowerCase(),
      name: (el.labels?.[0]?.innerText || el.getAttribute("aria-label") || el.name || el.id || `field ${position + 1}`).trim().slice(0, 40),
      group: el.name,
      required: el.required || el.getAttribute("aria-required") === "true" || /\*\s*$/.test(el.labels?.[0]?.innerText || ""),
      min: el.min || "",
      max: el.max || "",
      minLength: el.minLength ?? -1,
      pattern: el.pattern || "",
      placeholder: el.placeholder || "",
      option: el.tagName === "SELECT" ? [...el.options].find((option) => option.value && !option.disabled)?.value || "" : "",
    })).filter((field) => field.visible),
  })).filter((form) => form.visible && form.fields.length), fieldSelector);

  const fitsPattern = (field, text) => {
    try {
      return new RegExp(`^(?:${field.pattern})$`).test(text);
    } catch {
      return false;
    }
  };
  const validValue = (field) => {
    if (field.pattern) {
      const samples = ["Agentify test", "Agentify", "agentify@example.com", "9876543210", "Agentify#12345", "123456", "12345", "1234", "123", "1", "AB", "ABCDE1234F", field.placeholder];
      const match = samples.find((text) => text.length >= field.minLength && fitsPattern(field, text));
      if (match) return match;
    }
    const low = field.min !== "" ? field.min : null;
    switch (field.type) {
      case "email": return "agentify@example.com";
      case "url": return "https://example.com";
      case "tel": return "9876543210";
      case "number": case "range": return String(low ?? (field.max !== "" ? field.max : 1));
      case "date": return low ?? (field.max || "2030-01-15");
      case "time": return low ?? "10:00";
      case "month": return low ?? "2030-01";
      case "week": return low ?? "2030-W03";
      case "datetime-local": return low ?? "2030-01-15T10:00";
      case "color": return "#336699";
      case "password": return "Agentify#12345";
      default: {
        return "Agentify test".padEnd(field.minLength, "x");
      }
    }
  };
  const invalidValues = (field) => {
    const list = [];
    if (field.required) list.push({ label: "left empty", value: "" });
    if (field.type === "email") list.push({ label: "not an email", value: "not-an-email" });
    if (field.type === "url") list.push({ label: "not a URL", value: "not a url" });
    if (field.type === "tel") list.push({ label: "letters in phone", value: "abcdef", advisory: !field.pattern });
    if (field.type === "number" && field.min !== "") list.push({ label: `below min ${field.min}`, value: String(Number(field.min) - 1) });
    if (field.type === "number" && field.max !== "") list.push({ label: `above max ${field.max}`, value: String(Number(field.max) + 1) });
    if (field.minLength > 1) list.push({ label: `shorter than ${field.minLength}`, value: "x".repeat(field.minLength - 1) });
    if (field.pattern && !fitsPattern(field, "~")) list.push({ label: "breaks the pattern", value: "~" });
    return list;
  };
  const put = async (scope, field, value) => {
    const control = scope.locator(fieldSelector).nth(field.position);
    if (field.type === "checkbox") return control.setChecked(value !== "");
    if (field.type === "radio") return value === "" ? undefined : control.check();
    if (field.tag === "select") return control.selectOption(value === "" ? "" : field.option);
    if (field.type === "range" || field.type === "color") return undefined;
    // Real typing fires the events JS validators listen to. Playwright cannot
    // type into date/time pickers, so those use fill().
    if (value !== "" && ["text", "email", "tel", "url", "password", "textarea", "search"].includes(field.type)) {
      await control.fill("");
      await control.pressSequentially(value);
      return undefined;
    }
    return control.fill(value);
  };
  const visibleText = () => page.evaluate(() => document.body.innerText.split("\n").map((line) => line.trim()).filter(Boolean));

  // `usual` is text that also appears after a valid submit, so it is no error.
  const attempt = async (form, bad, usual = []) => {
    await reload();
    const scope = page.locator("form").nth(form.index);
    const usedRadios = new Set();
    for (const field of form.fields) {
      if (field.type === "radio") {
        if (usedRadios.has(field.group)) continue;
        usedRadios.add(field.group);
      }
      const isBad = Boolean(bad && field.position === bad.field.position);
      const typed = !["checkbox", "radio"].includes(field.type) && field.tag !== "select";
      // A value the page filled in itself is already valid; leave it alone.
      if (!isBad && typed && await scope.locator(fieldSelector).nth(field.position).inputValue()) continue;
      try {
        await put(scope, field, isBad ? bad.value : validValue(field));
      } catch (error) {
        const reason = await scope.count() ? String(error.message).split("\n")[0] : "the form disappeared from the page";
        throw new Error(`Could not fill "${field.name}": ${reason}`, { cause: error });
      }
    }
    const before = await visibleText();
    sent = [];
    armed = true;
    const button = scope.locator("button[type=submit],input[type=submit],input[type=image],button:not([type])").first();
    const hasButton = await button.count() > 0;
    const disabled = hasButton && await button.isDisabled();
    if (!disabled) {
      if (hasButton) await button.click({ noWaitAfter: true });
      else await scope.locator(fieldSelector).nth(form.fields[form.fields.length - 1].position).press("Enter");
    }
    let fresh = [];
    for (let waited = 0; waited < 800; waited += 100) {
      await page.waitForTimeout(100);
      fresh = (await visibleText()).filter((line) => !before.includes(line) && !usual.includes(line));
      if (sent.length) break;
      if (fresh.length) {
        await page.waitForTimeout(150);
        break;
      }
    }
    const requests = [...sent];
    const state = requests.length || !bad ? null : await scope.locator(fieldSelector).nth(bad.field.position).evaluate((el) => {
      const ids = `${el.getAttribute("aria-errormessage") || ""} ${el.getAttribute("aria-describedby") || ""}`.trim().split(/\s+/).filter(Boolean);
      return {
        nativeInvalid: !el.validity.valid,
        noValidate: el.form ? el.form.noValidate : true,
        linked: ids.map((id) => document.getElementById(id)?.innerText?.trim() || "").join(" ").trim(),
      };
    });
    armed = false;
    return { requests, disabled, fresh, state };
  };

  for (const form of forms) {
    let baseline;
    try {
      baseline = await attempt(form, null);
    } catch (error) {
      findings.push({ level: "warn", check: "could-not-fill", where: form.name, detail: String(error.message).split("\n")[0] });
      cases.push({ form: form.name, case: "all valid", outcome: "could not run" });
      continue;
    }
    // Some forms finish in the page without a request; a success message counts.
    const success = baseline.requests.length ? null : baseline.fresh.find((line) => /thank|success|submitted|saved|created|added/i.test(line));
    const works = baseline.requests.length > 0 || Boolean(success);
    cases.push({ form: form.name, case: "all valid", outcome: works ? "sent" : "not sent" });
    if (!works) {
      findings.push({ level: "warn", check: "valid-not-sent", where: form.name, detail: `Sample valid values were not submitted${baseline.fresh.length ? `; page said: ${baseline.fresh.slice(0, 2).join(" / ")}` : ""}. Checks that rely on the app's own validation are inconclusive for this form` });
    }
    const usual = baseline.fresh.filter((line) => line !== success);
    const bads = form.fields.flatMap((field) => invalidValues(field)
      .filter(() => field.type !== "radio" && !(field.tag === "select" && !field.option))
      .map((item) => ({ ...item, field })));
    if (!bads.length) {
      findings.push({ level: "warn", check: "no-rules", where: form.name, detail: "No required fields or limits are declared, so there was nothing to break" });
    }
    if (bads.length > params.maxCases) {
      findings.push({ level: "warn", check: "not-all-tested", where: form.name, detail: `Ran ${params.maxCases} of ${bads.length} invalid-input cases` });
    }
    for (const bad of bads.slice(0, params.maxCases)) {
      // Not "Password: ...": webcmd redacts whatever follows "password:".
      const label = `${bad.field.name.replace(/[:=]\s*$/, "")} (${bad.label})`;
      let result;
      try {
        result = await attempt(form, bad, usual);
      } catch (error) {
        cases.push({ form: form.name, case: label, outcome: "could not run" });
        findings.push({ level: "warn", check: "could-not-run", where: `${form.name} > ${label}`, detail: String(error.message).split("\n")[0] });
        continue;
      }
      const add = (level, check, detail) => findings.push({ level, check, where: `${form.name} > ${label}`, detail });
      let outcome = "blocked";
      if (result.requests.length) {
        outcome = "sent";
        add(bad.advisory ? "warn" : "fail", "invalid-sent", `Bad input was sent (${result.requests[0]}). The server may still reject it; the page did not`);
      } else if (success && result.fresh.includes(success)) {
        outcome = "sent";
        add(bad.advisory ? "warn" : "fail", "invalid-accepted", `Bad input was accepted: the page said "${success.slice(0, 80)}"`);
      } else if (result.state.nativeInvalid && !result.state.noValidate) {
        // The browser blocks this and shows its own message on the field.
      } else if (!works) {
        outcome = "inconclusive";
      } else if (!result.fresh.length && !result.state.linked) {
        add("fail", "no-error-shown", result.disabled ? "Submit stays disabled with no explanation" : "Submit does nothing and shows no message");
      } else if (!result.state.linked) {
        add("warn", "error-not-linked", `Message "${(result.fresh[0] || "").slice(0, 80)}" is not tied to the field with aria-describedby, so screen readers miss it`);
      }
      cases.push({ form: form.name, case: label, outcome });
    }
  }
  return { ...target, findings, cases, checked: cases.filter((item) => item.case !== "all valid" && ["sent", "blocked"].includes(item.outcome)).length };
}

async function apiObserveProgram({ page, params }) {
  const calls = new Map();
  const reads = [];
  page.on("response", (response) => {
    const request = response.request();
    if (!["xhr", "fetch"].includes(request.resourceType()) || !sameSite(request.url(), params.url)) return;
    const url = stripQuery(request.url());
    const key = `${request.method()} ${url}`;
    if (request.method() === "OPTIONS" || calls.has(key)) return;
    const call = { method: request.method(), url, status: response.status(), json: false };
    calls.set(key, call);
    reads.push(response.text().then((text) => { JSON.parse(text); call.json = true; }).catch(() => {}));
  });
  const target = await openTarget(page, params.url);
  await Promise.all(reads);
  return { ...target, calls: [...calls.values()] };
}

async function apiFaultProgram({ page, params }) {
  const { url, call, faults } = params;
  const findings = [];
  const cases = [];
  let errors = [];
  page.on("pageerror", (error) => errors.push(String(error.message || error)));
  const look = () => page.evaluate(() => {
    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    const text = document.body.innerText.trim();
    return {
      text,
      loading: [...document.querySelectorAll("[aria-busy=true],[role=progressbar],[class*=spinner i],[class*=skeleton i],[class*=loading i],[class*=loader i]")].some(visible) || /^\s*loading\b/im.test(text),
      alert: [...document.querySelectorAll("[role=alert]")].some((el) => visible(el) && el.innerText.trim()),
      pictures: document.querySelectorAll("img,svg,canvas,video").length,
    };
  });
  const load = async () => {
    errors = [];
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  };
  await load();
  await settle(page);
  const normal = await look();
  const normalErrors = new Set(errors);
  const saysError = /error|wrong|fail|unable|could ?n[o']t|cannot|can't|try again|retry|unavailable|offline|problem|denied|unauthori[sz]ed|expired|sign in|log in/i;
  const emptyArrays = (value) => (Array.isArray(value) ? [] : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, emptyArrays(item)])) : value);
  const nullLeaves = (value) => (Array.isArray(value) ? value.map(nullLeaves) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, nullLeaves(item)])) : null);

  for (const fault of faults) {
    let hits = 0;
    let changed = true;
    let handlerError = "";
    const handler = async (route) => {
      const request = route.request();
      if (request.method() !== call.method || stripQuery(request.url()) !== call.url) return route.fallback();
      hits += 1;
      try {
        if (fault === "offline") return await route.abort();
        if (fault === "500" || fault === "401") {
          const origin = request.headers().origin;
          return await route.fulfill({
            status: Number(fault),
            contentType: "application/json",
            headers: origin ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true" } : {},
            body: JSON.stringify({ error: `agentify simulated ${fault}` }),
          });
        }
        if (fault === "slow") {
          await page.waitForTimeout(2500);
          return await route.continue();
        }
        const response = await route.fetch();
        const original = await response.json();
        const edited = fault === "empty" ? emptyArrays(original) : nullLeaves(original);
        changed = JSON.stringify(edited) !== JSON.stringify(original);
        return await route.fulfill({ response, json: edited });
      } catch (error) {
        handlerError = String(error.message || error).split("\n")[0];
        return route.abort().catch(() => {});
      }
    };
    await page.route("**/*", handler);
    const where = `${call.method} ${call.url} > ${fault}`;
    const add = (level, check, detail) => findings.push({ level, check, where, detail });
    let pending = null;
    await load();
    if (fault === "slow") {
      await page.waitForTimeout(1000);
      pending = await look();
      await page.waitForTimeout(2000);
    }
    await settle(page);
    const now = await look();
    await page.unroute("**/*", handler);
    if (!hits || !changed || handlerError) {
      cases.push({ call: `${call.method} ${call.url}`, case: fault, outcome: "not tested" });
      if (handlerError || !hits) add("warn", "not-tested", handlerError || "The page did not make this call again");
      continue;
    }
    const before = findings.length;
    const crashes = errors.filter((message) => !normalErrors.has(message));
    if (crashes.length) add("fail", "crash", `Uncaught error: ${crashes[0].slice(0, 160)}`);
    if (now.text.length < 20 && normal.text.length >= 20 && now.pictures === 0) add("fail", "blank-page", "The page went blank");
    if (now.loading && !normal.loading) add("fail", "stuck-loading", "Still shows a loading state after the response");
    if (["500", "401", "offline"].includes(fault) && findings.length === before) {
      const fresh = now.text.split("\n").filter((line) => line.trim() && !normal.text.includes(line.trim()));
      const redirected = stripQuery(page.url()) !== stripQuery(url) && looksLikeLogin(page.url());
      if (!redirected && !now.alert && !fresh.some((line) => saysError.test(line))) add("warn", "silent-failure", "No visible error message");
    }
    if (fault === "slow" && !pending.loading) add("warn", "no-loading-state", "Nothing shows that data is loading");
    const failed = findings.length > before;
    if (failed) await page.screenshot({ path: `api-${params.index}-${fault}.png` });
    cases.push({ call: `${call.method} ${call.url}`, case: fault, outcome: failed ? "problem" : "handled" });
  }
  return { findings, cases };
}

async function inspectProgram({ page, params }) {
  const calls = new Set();
  page.on("request", (request) => {
    if (["xhr", "fetch"].includes(request.resourceType()) && sameSite(request.url(), params.url)) calls.add(`${request.method()} ${stripQuery(request.url())}`);
  });
  const target = await openTarget(page, params.url);
  // Names only, never field values: a signed-in page can hold private data.
  const page_ = await page.evaluate(() => {
    const visible = (el) => el.getClientRects().length > 0;
    const label = (el) => (el.getAttribute("aria-label") || el.labels?.[0]?.innerText || el.innerText || el.placeholder || el.name || "").trim().replace(/\s+/g, " ").slice(0, 60);
    const unique = (list) => [...new Set(list.filter(Boolean))].slice(0, 40);
    return {
      title: document.title,
      buttons: unique([...document.querySelectorAll("button,[role=button],input[type=submit]")].filter(visible).map((el) => label(el) || el.value)),
      links: unique([...document.querySelectorAll("a[href]")].filter(visible).map(label)),
      fields: unique([...document.querySelectorAll("input:not([type=hidden]):not([type=submit]),select,textarea")].filter(visible).map((el) => `${label(el)} (${(el.type || el.tagName).toLowerCase()})`)),
      lists: { tableRows: document.querySelectorAll("tbody tr").length, listItems: document.querySelectorAll("li").length },
    };
  });
  return { ...target, inventory: { ...page_, apiCalls: [...calls] } };
}

// Runs a scenario written by the agent. `scenario` receives the helpers below.
async function scenarioProgram({ page, context, params, scenario }) {
  const findings = [];
  const cases = [];
  const cleanups = [];
  const blocked = new Set();
  const marker = params.marker;
  if (!params.allowWrites) {
    // Checked per request, not per page: a localhost app can call a live API.
    await context.route("**/*", (route) => {
      const request = route.request();
      if (isRead(request.method()) || isLocalHost(hostOf(request.url()))) return route.continue();
      blocked.add(`${request.method()} ${stripQuery(request.url())}`);
      return route.abort();
    });
  }
  const target = await openTarget(page, params.url);
  const reload = async () => {
    await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await settle(page);
  };
  const check = (condition, message) => {
    if (!condition) throw new Error(message || "Check failed");
  };
  let mocks = [];
  const mock = async (pattern, answer) => {
    const handler = async (route) => {
      if (answer.delay) await page.waitForTimeout(answer.delay);
      if (answer.abort) return route.abort();
      if (answer.edit) {
        const response = await route.fetch();
        const original = await response.json();
        return route.fulfill({ response, json: (await answer.edit(original)) ?? original });
      }
      const origin = route.request().headers().origin;
      return route.fulfill({
        status: answer.status || 200,
        contentType: answer.contentType || "application/json",
        headers: origin ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true" } : {},
        body: answer.body ?? JSON.stringify(answer.json ?? {}),
      });
    };
    mocks.push([pattern, handler]);
    await page.route(pattern, handler);
  };
  let stopped = false;
  const step = async (name, run) => {
    if (stopped) {
      cases.push({ case: name, outcome: "skipped" });
      return;
    }
    try {
      await run();
      cases.push({ case: name, outcome: "passed" });
    } catch (error) {
      cases.push({ case: name, outcome: "failed" });
      findings.push({ level: "fail", check: "step-failed", where: name, detail: String(error.message || error).split("\n").slice(0, 3).join(" ").slice(0, 300) });
      await page.screenshot({ path: `failed-${cases.length}.png` }).catch(() => {});
      // CRUD steps build on each other; API cases are independent.
      stopped = params.stopOnFailure;
    }
    if (!params.stopOnFailure) {
      for (const [pattern, handler] of mocks) await page.unroute(pattern, handler);
      mocks = [];
    }
  };
  const cleanup = (name, run) => cleanups.push({ name, run });
  try {
    await scenario({ page, context, url: params.url, marker, step, check, mock, reload, cleanup });
  } catch (error) {
    findings.push({ level: "fail", check: "scenario-error", where: "scenario", detail: String(error.message || error).slice(0, 300) });
  }
  const leftovers = [];
  for (const item of cleanups.reverse()) {
    try {
      await item.run();
    } catch (error) {
      leftovers.push(item.name);
      findings.push({ level: "warn", check: "not-cleaned-up", where: item.name, detail: `Look for "${marker}": ${String(error.message || error).split("\n")[0]}` });
    }
  }
  return { ...target, marker, findings, cases, leftovers, blockedWrites: [...blocked], checked: cases.filter((item) => item.outcome !== "skipped").length };
}

// The one-time code in an API answer. Exact key names only: "otpExpiresIn: 1800"
// also looks like a code.
function findOtp(data) {
  const found = new Set();
  const walk = (value, key) => {
    if (value && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) walk(item, Array.isArray(value) ? key : name);
    } else if (/^(login_?)?(otp|otp_?(code|value)|one_?time_?(code|password)|verification_?code)$/i.test(key) && /^\d{4,8}$/.test(String(value))) {
      found.add(String(value));
    }
  };
  walk(data, "");
  if (found.size > 1) throw new Error("The API answer holds several codes; choose one with pick: (data) => ...");
  return [...found][0] || null;
}

// Runs a login script written by the agent, then checks that it signed in.
async function loginProgram({ page, context, params, scenario }) {
  const secrets = Object.values(params.env);
  let walled = false;
  let checked = false;
  try {
    await openTarget(page, params.url);
  } catch (error) {
    if (!/AGENTIFY_LOGIN_REQUIRED/.test(error.message)) throw error;
    walled = true;
  }
  const env = (name) => {
    if (!params.env[name]) throw new Error(`Set the environment variable AGENTIFY_LOGIN_${name}`);
    return params.env[name];
  };
  const check = (condition, message) => {
    if (!condition) throw new Error(message || "Check failed");
    checked = true;
  };
  const read = async (response, pick) => {
    if (response.status() >= 400) throw new Error(`The OTP API returned HTTP ${response.status()}`);
    const text = await response.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      // Plain text: only `pick` can read it.
    }
    const code = pick ? await pick(data) : findOtp(data);
    if (!code) throw new Error("No code in the OTP API answer; choose it with pick: (data) => ...");
    secrets.push(String(code));
    return String(code);
  };
  // `from` is a URL pattern of a call the page makes, or { url, method, headers, data } to call ourselves.
  const otp = async ({ send, from, pick }) => {
    if (typeof from === "string") {
      const [response] = await Promise.all([page.waitForResponse(from, { timeout: 30000 }), send()]);
      return read(response, pick);
    }
    const { url, ...options } = from;
    const ask = async () => read(await context.request.fetch(url, options), pick);
    const old = await ask().catch(() => null);
    await send();
    let problem;
    for (let second = 0; second < 30; second += 1) {
      try {
        const code = await ask();
        // The previous code can linger; one that never changes is a fixed test code.
        if (code !== old || second >= 10) return code;
      } catch (error) {
        problem = error;
      }
      await page.waitForTimeout(1000);
    }
    throw problem;
  };
  const active = new Set();
  let last = Date.now();
  page.on("request", (request) => { active.add(request); last = Date.now(); });
  for (const event of ["requestfinished", "requestfailed"]) page.on(event, (request) => { active.delete(request); last = Date.now(); });
  try {
    await scenario({ page, context, url: params.url, check, env, otp });
  } catch (error) {
    let message = String(error.message || error).split("\n")[0];
    for (const secret of secrets) message = message.split(secret).join("***");
    // No `cause`: the original message can hold the code or a key.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`AGENTIFY_BAD_PAGE The login script failed on ${stripQuery(page.url())}: ${message}`);
  }
  // Leaving the page now would cancel a sign-in request still on its way.
  last = Date.now();
  for (let waited = 0; waited < 15000 && (active.size || Date.now() - last < 1000); waited += 200) await page.waitForTimeout(200);
  try {
    await openTarget(page, params.url);
  } catch (error) {
    if (!/AGENTIFY_LOGIN_REQUIRED/.test(error.message)) throw error;
    throw new Error("AGENTIFY_BAD_PAGE The login script finished, but the site still asks for sign-in", { cause: error });
  }
  return { confirmed: walled || checked };
}

const HELPERS = [installBuffer, hostOf, stripQuery, isLocalHost, sameSite, isRead, looksLikeLogin, settle, openTarget, findOtp];

export function buildProgram(program, params, scenarioSource = null) {
  return [
    ...HELPERS.map(String),
    String(program),
    "installBuffer();",
    "page.setDefaultTimeout(10000);",
    `const params = ${JSON.stringify(params)};`,
    scenarioSource === null
      ? "const scenario = null;"
      : `const scenario = async ({ page, context, url, marker, step, check, mock, reload, cleanup, env, otp }) => {\n${scenarioSource}\n};`,
    `return await ${program.name}({ page, context, params, scenario });`,
  ].join("\n");
}

export {
  apiFaultProgram, apiObserveProgram, findOtp, formProgram, hostOf, inspectProgram, installBuffer,
  isLocalHost, loginProgram, looksLikeLogin, responsiveProgram, sameSite, scenarioProgram, stripQuery,
};
