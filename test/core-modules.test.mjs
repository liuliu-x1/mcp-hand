import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createRelayTaskManager } from "../client/relay-tasks.mjs";
import { createSharedContextManager } from "../client/shared-context.mjs";
import { createRepoGuard } from "../client/repo-guard.mjs";

test("relay-tasks: priority sorting, dependencies, lease TTL auto-release, delete & clear", () => {
  let list = [];
  let saved = 0;
  let clock = 1_700_000_000_000;
  const rt = createRelayTaskManager({
    getList: () => list,
    setList: (n) => { list = n; },
    save: () => { saved++; },
    leaseTtlMs: 10_000,
    nowMs: () => clock,
    nowIso: () => new Date(clock).toISOString()
  });

  const tLow = rt.handleTool("relay_post_task", { title: "low", description: "d1", priority: "low" }).result;
  const tHigh = rt.handleTool("relay_post_task", { title: "high", description: "d2", priority: "high", depends_on: [tLow.id] }).result;

  const listed = rt.handleTool("relay_list_tasks", {}).result;
  assert.equal(listed[0].id, tHigh.id);

  // Dependency check blocks claiming tHigh before tLow is done
  const blocked = rt.handleTool("relay_claim_task", { task_id: tHigh.id, claimed_by: "trae" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "blocked_by_dependency");

  // Claim tLow and let lease expire
  assert.equal(rt.handleTool("relay_claim_task", { task_id: tLow.id, claimed_by: "trae" }).result.status, "in_progress");
  clock += 20_000;
  const afterLease = rt.handleTool("relay_list_tasks", {}).result.find((x) => x.id === tLow.id);
  assert.equal(afterLease.status, "pending");
  assert.equal(afterLease.claimed_by, null);

  // Complete tLow, then tHigh can be claimed and submitted
  assert.equal(rt.handleTool("relay_claim_task", { task_id: tLow.id, claimed_by: "trae" }).ok, true);
  assert.equal(rt.handleTool("relay_submit_result", { task_id: tLow.id, status: "done", result: "ok" }).result.status, "done");
  assert.equal(rt.handleTool("relay_claim_task", { task_id: tHigh.id, claimed_by: "claude" }).result.status, "in_progress");
  assert.equal(rt.handleTool("relay_submit_result", { task_id: tHigh.id, status: "done", result: "ok" }).result.status, "done");

  const cleared = rt.handleTool("relay_clear_tasks", { status: "done" });
  assert.equal(cleared.result.deleted, 2);
  assert.ok(saved > 0);
});

test("shared-context: syncCtlReport, syncCtlTodo, and optimistic locking", async () => {
  const tmpFile = path.join(os.tmpdir(), `mcp-hand-sc-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    const sc = createSharedContextManager({
      getConfig: () => ({ sharedContext: { enabled: true, progressFile: tmpFile } }),
      getVersion: () => "1.0.15",
      getConnected: () => true
    });

    sc.syncCtlReport("P4 代码定位", "NEXT: 修复校验\nDECISION: 抽离独立模块", "gemini");
    sc.syncCtlTodo([{ text: "P4 代码定位", done: true }, { text: "P5 根因定性", done: false }], "gemini");

    const sum = sc.buildSummary();
    assert.equal(sum.context.next_step, "修复校验");
    assert.deepEqual(sum.context.key_decisions, ["抽离独立模块"]);
    assert.equal(sum.phase_states.P4, "done");
    assert.equal(sum.phase_states.P5, "in_progress");

    // Optimistic lock conflict test via HTTP handler
    let statusCode = 0;
    let payload = null;
    await sc.handleHttp(
      "/api/context/update",
      "POST",
      new URL("http://127.0.0.1/api/context/update"),
      async () => ({ agent: "agy", expected_version: 999, title: "conflict" }),
      (_res, code, obj) => { statusCode = code; payload = obj; },
      {},
      {}
    );
    assert.equal(statusCode, 409);
    assert.equal(payload.error, "version_conflict");
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test("repo-guard: readonly repo, skill read gate, HANDOFF exemption, and protected branch", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-hand-rg-"));
  try {
    const skillPath = path.join(tmpRoot, "SKILL.md");
    fs.writeFileSync(skillPath, "# skill\n", "utf8");

    const appRepo = path.join(tmpRoot, "app");
    fs.mkdirSync(appRepo, { recursive: true });
    execFileSync("git", ["init", "-b", "master"], { cwd: appRepo, stdio: "ignore", windowsHide: true });

    const rg = createRepoGuard({
      getConfig: () => ({
        repoGuard: {
          enabled: true,
          codeRepoRoot: tmpRoot,
          skillMdPath: skillPath,
          readonlyRepos: ["godp-core"],
          protectedBranches: ["master", "release"]
        }
      })
    });

    assert.equal(rg.checkWrite(path.join(tmpRoot, "godp-core", "a.js"), "fs_write").error, "readonly_repo_blocked");
    assert.equal(rg.checkWrite(path.join(tmpRoot, "HANDOFF.md"), "fs_write"), null);
    assert.equal(rg.checkWrite(path.join(appRepo, "src.js"), "fs_write").error, "skill_required");

    rg.markFileRead(skillPath);
    assert.equal(rg.checkWrite(path.join(appRepo, "src.js"), "fs_write").error, "protected_branch_blocked");

    execFileSync("git", ["checkout", "-b", "feat/test"], { cwd: appRepo, stdio: "ignore", windowsHide: true });
    assert.equal(rg.checkWrite(path.join(appRepo, "src.js"), "fs_write"), null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
