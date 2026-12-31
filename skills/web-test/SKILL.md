---
name: web-test
description: Test a running web app by URL in a real Chrome - responsive layout (web only, mobile only, or both), form validation, API failures and modified API responses, and create/read/update/delete flows, including sites that need sign-in. Use when the user asks to test an app URL, check it on mobile or desktop, test CRUD, test form validation, or test how the UI handles changed API responses.
---

# Web Test

Pick the command that matches the request:

| Request | Command |
| --- | --- |
| Test the app, no detail given | `agentify web-test <url>` |
| Responsive | `agentify responsive-test <url>` |
| Desktop / web only | `agentify responsive-test <url> --web` |
| Mobile only | `agentify responsive-test <url> --mobile` |
| Form validation | `agentify form-test <url>` |
| API errors, slow or empty data | `agentify api-test <url>` |
| Specific API responses | `agentify api-test <url> --run <file>` |
| Create, read, update, delete | `agentify crud-test <url>`, then `--run <file>` |

Add `--json` for structured output. Exit codes: 0 passed, 1 problems found, 2 could not test. Never report exit 2 as a pass.

## Sign-in

On "Sign-in needed":

1. Run the command it prints, adding `--profile <app-name>`.
2. Ask the user to sign in in the window that opened, and wait for them to say they are done.
3. Run the test again with the same `--profile`.

Never ask for a password or one-time code in the chat, and never write one into a file.

### OTP or scripted sign-in

Use this when a test account exists and its code comes back from an API. If the code only arrives by SMS or email, use the steps above: the user types it.

```js
// login.js
await page.getByLabel("Mobile").fill(env("PHONE")); // AGENTIFY_LOGIN_PHONE
const code = await otp({
  send: () => page.getByRole("button", { name: "Send OTP" }).click(),
  from: "**/api/send-otp", // the page's own call returns the code
  // or a backend API:
  // from: { url: "https://staging.example.com/test/otp?phone=" + env("PHONE"), headers: { "x-api-key": env("KEY") } },
  // pick: (data) => data.result.code, // when the field is not called otp
});
await page.getByLabel("OTP").fill(code);
await page.getByRole("button", { name: "Verify" }).click();
```

Run `agentify web-test <url> --login --run login.js --profile <app-name>`, then test with the same `--profile`.

- Ask the user to set the `AGENTIFY_LOGIN_*` variables themselves. Use only a test account on a test environment.
- Sending an OTP can send a real SMS. Do not retry in a loop.
- If the page also opens without signing in, end the script with `check(...)` on something only a signed-in user sees; otherwise the login is reported as not confirmed (exit 2).
- If an API returns the code on a production site, tell the user: anyone could sign in as that phone number.

## CRUD

1. Run `agentify crud-test <url>` to see the buttons, fields, links and API calls. If the app's source is in this repo, read the page component too.
2. Write a scenario to a scratch file. It is the body of an async function:

```js
await step("create", async () => {
  await page.getByLabel("Name").fill(marker);
  await page.getByRole("button", { name: "Add" }).click();
  await page.getByText(marker).waitFor();
});
cleanup("test item", async () => {
  await reload();
  const row = page.getByRole("listitem").filter({ hasText: marker });
  if (await row.count()) await row.getByRole("button", { name: "Delete" }).click();
});
await step("read after reload", async () => {
  await reload();
  check(await page.getByText(marker).count() === 1, "the new item is gone after a reload");
});
await step("update", async () => { /* edit it, reload, check the new value */ });
await step("delete", async () => { /* delete it, reload, check it is gone */ });
```

3. Run it: `agentify crud-test <url> --run <file>`.

Rules:

- Put `marker` in every record you create, and edit or delete only records that contain it.
- Reload before checking. Text that appears without a reload may never have been saved.
- Start step names with create, read, update and delete, so missing ones are reported.
- Do not add `--allow-writes` unless the user has said the site is a safe place to change data. Never complete a payment.
- Code runs in a sandbox: no `require`, `fs`, `fetch` or `URL`. Use `page.evaluate` for DOM access.

## Changed API responses

```js
await step("missing price", async () => {
  await mock("**/api/items", { edit: (data) => { data.items[0].price = null; return data; } });
  await reload();
  check(await page.getByText("Price unavailable").isVisible(), "no fallback for a missing price");
});
await step("payment failed", async () => {
  await mock("**/api/pay", { status: 402, json: { error: "declined" } });
  await reload();
  // act, then check
});
```

`mock` accepts `status`, `json`, `body`, `contentType`, `delay` (ms), `abort: true`, or `edit(realResponse)`. Mocks are removed after each step.

## Reporting

- Lead with failures. For each, give the page, the case, what happened, and the screenshot path.
- `warn` findings need a look before you call them bugs. Open the screenshot when layout is in question.
- Say what was not tested, and name any leftover test records.
- A form finding means the page sent bad input. The server may still reject it; check the server code if it is available.
