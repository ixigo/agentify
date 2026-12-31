const row = () => page.getByRole("listitem").filter({ hasText: new RegExp(marker, "i") });
await step("create", async () => {
  await page.getByLabel("Name").fill(marker);
  await page.getByLabel("Email").fill("agentify@example.com");
  await page.getByRole("button", { name: "Add" }).click();
  await row().waitFor();
});
cleanup("test item", async () => {
  await reload();
  if (await row().count()) {
    await row().getByRole("button", { name: "Delete" }).click();
    await row().waitFor({ state: "detached" });
  }
});
await step("read after reload", async () => {
  await reload();
  check(await row().count() === 1, "the new item is gone after a reload");
});
await step("update", async () => {
  await row().getByRole("button", { name: "Rename" }).click();
  await page.waitForTimeout(300);
  await reload();
  check(/v2/i.test(await row().innerText()), "the new name was not saved");
});
await step("delete", async () => {
  await row().getByRole("button", { name: "Delete" }).click();
  await row().waitFor({ state: "detached" });
  await reload();
  check(await row().count() === 0, "the item came back after a reload");
});
