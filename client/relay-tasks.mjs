import crypto from "node:crypto";

const PRIORITY_WEIGHT = { high: 3, normal: 2, low: 1 };
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000;

/**
 * Multi-agent relay task queue manager (MCP tools + Web UI HTTP endpoints).
 * Supports lease TTL auto-release, task priority, and dependency checks.
 */
export function createRelayTaskManager({
  getList,
  setList,
  save,
  maxItems = 200,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  nowIso = () => new Date().toISOString(),
  nowMs = () => Date.now()
}) {
  function reapExpiredLeases() {
    if (!leaseTtlMs || leaseTtlMs <= 0) return false;
    const list = getList();
    const cutoff = nowMs() - leaseTtlMs;
    let changed = false;
    for (const t of list) {
      if (t.status !== "in_progress") continue;
      const ts = Date.parse(t.updated_at || t.created_at || "");
      if (Number.isFinite(ts) && ts < cutoff) {
        t.status = "pending";
        t.claimed_by = null;
        t.result = "[lease_expired] 超时未提交，已自动释放回待认领队列";
        t.updated_at = nowIso();
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  function postTask(input = {}, defaultTarget = "any", defaultCreator = "mcp") {
    reapExpiredLeases();
    const title = String(input.title || "").trim();
    const description = String(input.description || "").trim();
    if (!title || !description) {
      return { ok: false, error: "invalid_args", message: "title 和 description 不能为空" };
    }
    const prio = ["high", "normal", "low"].includes(String(input.priority || "").toLowerCase())
      ? String(input.priority).toLowerCase()
      : "normal";
    const dependsOn = Array.isArray(input.depends_on)
      ? input.depends_on.map((x) => String(x).trim()).filter(Boolean)
      : [];
    const now = nowIso();
    const item = {
      id: crypto.randomUUID().slice(0, 8),
      title: title.slice(0, 120),
      description: description.slice(0, 4000),
      target_agent: String(input.target_agent || defaultTarget).trim() || defaultTarget,
      created_by: String(input.created_by || defaultCreator).trim() || defaultCreator,
      workspace: input.workspace ? String(input.workspace) : null,
      priority: prio,
      depends_on: dependsOn,
      status: "pending",
      claimed_by: null,
      result: null,
      changed_files: [],
      created_at: now,
      updated_at: now,
    };
    const next = [item, ...getList()].slice(0, maxItems);
    setList(next);
    save();
    return { ok: true, result: item };
  }

  function listTasks(args = {}) {
    reapExpiredLeases();
    const st = args.status ? String(args.status) : null;
    const target = args.target_agent ? String(args.target_agent) : null;
    const list = getList()
      .filter((t) => (!st || t.status === st) && (!target || t.target_agent === target || t.target_agent === "any"))
      .sort((a, b) => (PRIORITY_WEIGHT[b.priority] || 2) - (PRIORITY_WEIGHT[a.priority] || 2));
    return { ok: true, result: list };
  }

  function claimTask(args = {}) {
    reapExpiredLeases();
    const id = String(args.task_id || args.id || "").trim();
    const list = getList();
    const item = list.find((t) => t.id === id);
    if (!item) return { ok: false, error: "not_found", message: `未找到任务 ${id}` };
    if (item.status !== "pending") {
      return { ok: false, error: "cannot_claim", message: `任务 ${id} 当前状态为 ${item.status}，无法认领` };
    }
    if (Array.isArray(item.depends_on) && item.depends_on.length > 0) {
      const unmet = item.depends_on.filter((depId) => {
        const dep = list.find((t) => t.id === depId);
        return !dep || dep.status !== "done";
      });
      if (unmet.length > 0) {
        return { ok: false, error: "blocked_by_dependency", message: `前置任务未完成: ${unmet.join(", ")}` };
      }
    }
    item.status = "in_progress";
    item.claimed_by = String(args.claimed_by || "trae").trim() || "trae";
    item.updated_at = nowIso();
    save();
    return { ok: true, result: item };
  }

  function releaseTask(args = {}, { allowAnyStatus = false } = {}) {
    const id = String(args.task_id || args.id || "").trim();
    const item = getList().find((t) => t.id === id);
    if (!item) return { ok: false, error: "not_found", message: `未找到任务 ${id}` };
    if (!allowAnyStatus && item.status !== "in_progress") {
      return { ok: false, error: "cannot_release", message: `任务 ${id} 当前状态为 ${item.status}` };
    }
    item.status = "pending";
    item.claimed_by = null;
    if (args.reason) item.result = `[released] ${String(args.reason)}`;
    item.updated_at = nowIso();
    save();
    return { ok: true, result: item };
  }

  function submitResult(args = {}) {
    const id = String(args.task_id || args.id || "").trim();
    const item = getList().find((t) => t.id === id);
    if (!item) return { ok: false, error: "not_found", message: `未找到任务 ${id}` };
    item.status = args.status === "failed" ? "failed" : "done";
    item.claimed_by = item.claimed_by || String(args.submitted_by || "trae");
    item.result = String(args.result || "");
    item.changed_files = Array.isArray(args.changed_files) ? args.changed_files.map((x) => String(x)) : [];
    item.updated_at = nowIso();
    save();
    return { ok: true, result: item };
  }

  function deleteTask(args = {}) {
    if (Array.isArray(args.ids)) {
      const idSet = new Set(args.ids.map((x) => String(x).trim()).filter(Boolean));
      const list = getList();
      const before = list.length;
      const next = list.filter((t) => !idSet.has(t.id));
      setList(next);
      save();
      return { ok: true, result: { deletedCount: before - next.length } };
    }
    const id = String(args.task_id || args.id || "").trim();
    const list = getList();
    const idx = list.findIndex((t) => t.id === id);
    if (idx < 0) return { ok: false, error: "not_found", message: `未找到任务 ${id}` };
    const [removed] = list.splice(idx, 1);
    setList(list);
    save();
    return { ok: true, result: { id: removed.id, deletedCount: 1 } };
  }

  function clearTasks(status = "done") {
    const st = String(status || "done");
    const list = getList();
    const before = list.length;
    const next = st === "all" ? [] : list.filter((t) => t.status !== st);
    setList(next);
    save();
    return { ok: true, result: { deleted: before - next.length, status: st } };
  }

  function handleTool(tool, args = {}) {
    switch (tool) {
      case "relay_post_task": return postTask(args, "any", "mcp");
      case "relay_list_tasks": return listTasks(args);
      case "relay_claim_task": return claimTask(args);
      case "relay_release_task": return releaseTask(args, { allowAnyStatus: false });
      case "relay_submit_result": return submitResult(args);
      case "relay_clear_tasks": return clearTasks(args.status);
      default: return null;
    }
  }

  async function handleHttp(pathname, method, readReqJson, sendJson, res, req) {
    if (method !== "POST") return false;
    if (pathname === "/api/relay/post") {
      const body = await readReqJson(req);
      const out = postTask({ ...body, created_by: "console" }, "trae", "console");
      if (!out.ok) return sendJson(res, 400, { ok: false, error: "标题和描述不能为空" }), true;
      return sendJson(res, 200, { ok: true, task: out.result }), true;
    }
    if (pathname === "/api/relay/claim") {
      const body = await readReqJson(req);
      const out = claimTask(body);
      const code = out.ok ? 200 : (out.error === "not_found" ? 404 : 400);
      return sendJson(res, code, out.ok ? { ok: true, task: out.result } : out), true;
    }
    if (pathname === "/api/relay/submit") {
      const body = await readReqJson(req);
      const out = submitResult(body);
      return sendJson(res, out.ok ? 200 : 404, out.ok ? { ok: true, task: out.result } : out), true;
    }
    if (pathname === "/api/relay/release") {
      const body = await readReqJson(req);
      const out = releaseTask(body, { allowAnyStatus: true });
      if (!out.ok) return sendJson(res, 404, { ok: false, error: "任务不存在" }), true;
      return sendJson(res, 200, { ok: true, task: out.result }), true;
    }
    if (pathname === "/api/relay/delete") {
      const body = await readReqJson(req);
      const out = deleteTask(body);
      return sendJson(res, out.ok ? 200 : 404, out.ok ? { ok: true, deleted: out.result.id || null, deletedCount: out.result.deletedCount } : out), true;
    }
    if (pathname === "/api/relay/clear") {
      const body = await readReqJson(req);
      const out = clearTasks(body.status);
      return sendJson(res, 200, { ok: true, deleted: out.result.deleted }), true;
    }
    return false;
  }

  return { handleTool, handleHttp, reapExpiredLeases };
}
