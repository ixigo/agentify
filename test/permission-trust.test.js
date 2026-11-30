import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isClaudeProjectTrusted, loadClaudePermissionRules } from "../src/core/cli-ctx.js";

async function fixture({ trusted }) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-trust-"));
  const home = path.join(base, "home");
  const project = path.join(base, "project");
  await fs.mkdir(path.join(home, ".claude"), { recursive: true });
  await fs.mkdir(path.join(project, ".claude"), { recursive: true });
  await fs.writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(npm run lint)"], deny: ["Bash(rm:*)"] } }));
  await fs.writeFile(path.join(project, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(npm test)"], ask: ["Bash(git push:*)"] } }));
  await fs.writeFile(path.join(project, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(pnpm build)"] } }));
  const projects = trusted ? { [base]: { hasTrustDialogAccepted: true } } : { [project]: { hasTrustDialogAccepted: false } };
  await fs.writeFile(path.join(home, ".claude.json"), JSON.stringify({ projects }));
  return { home, project };
}

test("trust gate: an untrusted project's allow rules are ignored, its deny/ask rules still count", async () => {
  const { home, project } = await fixture({ trusted: false });
  assert.equal(await isClaudeProjectTrusted(project, home), false);
  const rules = await loadClaudePermissionRules(project, home, { managedPaths: [] });
  assert.deepEqual(rules.allow, ["Bash(npm run lint)"]);
  assert.deepEqual(rules.deny, ["Bash(rm:*)"]);
  assert.deepEqual(rules.ask, ["Bash(git push:*)"]);
});

test("trust gate: a project trusted via an ancestor folder contributes its allow rules", async () => {
  const { home, project } = await fixture({ trusted: true });
  assert.equal(await isClaudeProjectTrusted(project, home), true);
  const rules = await loadClaudePermissionRules(project, home, { managedPaths: [] });
  assert.deepEqual(rules.allow, ["Bash(npm run lint)", "Bash(npm test)", "Bash(pnpm build)"]);
});

test("trust gate: managed settings contribute deny/ask but never allow", async () => {
  const { home, project } = await fixture({ trusted: true });
  const managed = path.join(home, "managed-settings.json");
  await fs.writeFile(managed, JSON.stringify({ permissions: { allow: ["Bash(curl:*)"], deny: ["Bash(npm test)"] } }));
  const rules = await loadClaudePermissionRules(project, home, { managedPaths: [managed] });
  assert.ok(!rules.allow.includes("Bash(curl:*)"));
  assert.ok(rules.deny.includes("Bash(npm test)"));
});

test("trust gate: missing ~/.claude.json means untrusted", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "agentify-trust-none-"));
  assert.equal(await isClaudeProjectTrusted(base, path.join(base, "nohome")), false);
});
