await step("renamed item", async () => {
  await mock("**/api/good/items", { edit: (data) => { data.items[0].name = "Changed by test"; return data; } });
  await reload();
  check(await page.getByText("Changed by test").isVisible(), "the changed response did not reach the page");
});
await step("mock is gone in the next step", async () => {
  await reload();
  check(await page.getByText("Changed by test").count() === 0, "the mock leaked");
});
await step("server error", async () => {
  await mock("**/api/good/items", { status: 503 });
  await reload();
  check(await page.getByText("Something went wrong").isVisible(), "no error message");
});
