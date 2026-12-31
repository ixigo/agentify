import http from "node:http";

// A small app in two versions: /good behaves, /bad has one deliberate bug for
// each thing the web tests look for. /private needs a login cookie.
const page = (body, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture</title>${head}</head><body>${body}</body></html>`;
const viewport = "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><style>button,input{min-height:28px}</style>";

const app = (good) => page(`
<h1>Items in the fixture store</h1>
${good ? "" : "<div id=\"wide\" style=\"width:900px\">Very wide banner</div>"}
<form id="add" ${good ? "" : "novalidate"}>
  <label>Name <input name="name" required></label>
  <label>Email <input name="email" type="email" required></label>
  <button>Add</button>
</form>
<div id="status"></div>
<ul id="list"></ul>
<script>
const list = document.querySelector("#list"), status = document.querySelector("#status");
const send = (method, url, body) => fetch(url, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
async function load() {
  ${good ? "status.textContent = 'Loading'; status.setAttribute('aria-busy', 'true');" : ""}
  ${good ? "try {" : ""}
  const response = await fetch("/api/${good ? "good" : "bad"}/items");
  ${good ? "if (!response.ok) throw new Error('HTTP');" : ""}
  const data = await response.json();
  list.replaceChildren(...data.items.map((item) => {
    const row = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = ${good ? "(item.name || 'Unnamed')" : "item.name.toUpperCase()"};
    const edit = document.createElement("button"), remove = document.createElement("button");
    edit.textContent = "Rename"; remove.textContent = "Delete";
    edit.onclick = async () => { await send("PUT", "/api/${good ? "good" : "bad"}/items/" + item.id, { name: item.name + " v2" }); load(); };
    remove.onclick = async () => { await send("DELETE", "/api/${good ? "good" : "bad"}/items/" + item.id); load(); };
    row.append(name, edit, remove);
    return row;
  }));
  ${good ? "status.textContent = ''; } catch { status.textContent = 'Something went wrong. Try again.'; } finally { status.removeAttribute('aria-busy'); }" : ""}
}
document.querySelector("#add").onsubmit = async (event) => {
  event.preventDefault();
  await send("POST", "/api/${good ? "good" : "bad"}/items", { name: event.target.name.value });
  load();
};
load();
</script>`, good ? viewport : "");

// Validation written in JavaScript: one form explains itself, one stays silent.
const custom = page(`
<h1>Forms with their own validation</h1>
<form id="linked" novalidate><label>City <input name="city" required aria-describedby="city-error"></label><span id="city-error"></span><button>Save</button></form>
<form id="secret"><label>Password: <input type="password" name="pw" required></label><button>Save</button></form>
<form id="tricky">
  <label>Mobile <input name="mobile" pattern="[0-9]{10}" placeholder="Mobile number" required></label>
  <label>Day <input name="day" value="31 Dec" oninput="if (!this.value) document.body.textContent = ''"></label>
  <button>Save</button>
</form>
<form id="local" novalidate><label>Nick <input name="nick" required></label><button>Save</button></form><p id="done"></p><p id="noise"></p>
<form id="silent" novalidate><label>Town <input name="town" required></label><button>Save</button></form>
<script>
for (const form of document.forms) form.onsubmit = (event) => {
  event.preventDefault();
  if (form.id === "local") return document.querySelector("#done").textContent = "Thanks, saved";
  if (form.id === "silent") document.querySelector("#noise").textContent = "Select a state";
  const field = form.elements[0];
  if (field.value) return fetch("/api/good/items", { method: "POST", body: "{}" });
  if (form.id === "linked") document.querySelector("#city-error").textContent = "City is required";
};
</script>`, viewport);

const otpLogin = page(`
<label>Mobile <input id="phone"></label><button id="send">Send OTP</button>
<label>Code <input id="code"></label><button id="verify">Verify</button>
<script>
const post = (url, body) => fetch(url, { method: "POST", body: JSON.stringify(body) });
send.onclick = () => post("/api/send-otp", { phone: phone.value });
// Slow on purpose: leaving the page too early would cancel the sign-in.
verify.onclick = () => setTimeout(async () => { if ((await post("/api/verify-otp", { code: code.value })).ok) location.href = "/members"; }, 300);
</script>`, viewport);

export async function startFixture() {
  let otp = "1111";
  const items = { good: [{ id: 1, name: "Seed" }], bad: [{ id: 1, name: "Seed" }] };
  const writes = [];
  let nextId = 2;
  // Cookies ignore the port, so a fixed name would leak between runs.
  const cookie = `fixture${Date.now()}=1`;
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url, "http://fixture");
    const html = (text, status = 200, headers = {}) => response.writeHead(status, { "content-type": "text/html", ...headers }).end(text);
    const api = /^\/api\/(good|bad)\/items(?:\/(\d+))?$/.exec(url.pathname);
    if (api) {
      const [, version, id] = api;
      if (request.method !== "GET") writes.push(`${request.method} ${url.pathname}`);
      const data = body ? JSON.parse(body) : {};
      if (request.method === "POST") items[version].push({ id: nextId++, name: data.name });
      // The bad version answers OK to an update and never saves it.
      if (request.method === "PUT" && version === "good") items[version].find((item) => item.id === Number(id)).name = data.name;
      if (request.method === "DELETE") items[version] = items[version].filter((item) => item.id !== Number(id));
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: items[version] }));
    }
    if (url.pathname === "/good") return html(app(true));
    if (url.pathname === "/bad") return html(app(false));
    if (url.pathname === "/custom") return html(custom);
    if (url.pathname === "/plain") return html(page("<h1>Nothing to test here</h1>", viewport));
    if (url.pathname === "/login") return html(page("<form><label>Password <input type=\"password\"></label><button>Sign in</button></form>", viewport));
    if (url.pathname === "/do-login") return html("", 302, { "set-cookie": `${cookie}; Path=/; Max-Age=120`, location: "/private" });
    const json = (data, status = 200, headers = {}) => response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(data));
    if (url.pathname === "/otp-login") return html(otpLogin);
    if (url.pathname === "/api/send-otp") {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      // The backend copy arrives late, so the old code is still there at first.
      setTimeout(() => { otp = code; }, 1500);
      if (JSON.parse(body).phone === "5550001") otp = code;
      return json({ code: 2000, otpExpiresIn: 1800, data: { otp: code } });
    }
    if (url.pathname === "/test/otp") return request.headers["x-api-key"] === "key-77" ? json({ result: { value: otp } }) : json({}, 403);
    if (url.pathname === "/api/verify-otp") return JSON.parse(body).code === otp ? json({}, 200, { "set-cookie": `${cookie}; Path=/; Max-Age=120` }) : json({}, 401);
    if (url.pathname === "/members") {
      return (request.headers.cookie || "").includes(cookie) ? html(page("<h1>Members area</h1>", viewport)) : html("", 302, { location: "/otp-login" });
    }
    if (url.pathname === "/private") {
      return (request.headers.cookie || "").includes(cookie) ? html(page("<h1>Private area</h1>", viewport)) : html("", 302, { location: "/login" });
    }
    return html(page("<h1>Not found</h1>"), 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    writes,
    items,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
