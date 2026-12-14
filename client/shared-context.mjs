import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_PHASES = [
  { key: "P1", name: "拉未解决缺陷" },
  { key: "P2", name: "补全复现信息" },
  { key: "P3", name: "多市场复现" },
  { key: "P4", name: "代码定位" },
  { key: "P5", name: "根因定性" },
  { key: "P6", name: "双栈TDD修复" },
  { key: "P7", name: "联调验证与回归" },
  { key: "P8", name: "归档与沉淀" }
];

/**
 * Cross-agent shared context & progress store (e.g. ~/.claude/defect-loop-progress/progress.json).
 * Supports optimistic locking via expected_version and /api/context HTTP endpoints.
 */
export function createSharedContextManager({ getConfig, getVersion, getConnected, nowIso = () => new Date().toISOString() }) {
  function isEnabled() {
    const sc = getConfig()?.sharedContext;
    return sc ? sc.enabled !== false : true;
  }

  function getProgressFile() {
    const custom = String(getConfig()?.sharedContext?.progressFile || "").trim();
    return custom ? path.resolve(custom) : path.join(os.homedir(), ".claude", "defect-loop-progress", "progress.json");
  }

  const phases = DEFAULT_PHASES;
  const phaseKeys = phases.map((p) => p.key);

  function defaultContext() {
    return { repo: "", base_branch: "", worktree: "", key_decisions: [], blockers: [], next_step: "", artifacts: [], handoff_note: "" };
  }

  function normalizeSession(sess) {
    const s = sess && typeof sess === "object" ? sess : {};
    if (!s.title) s.title = "";
    if (!s.created_at) s.created_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    if (!s.updated_at) s.updated_at = s.created_at;
    if (typeof s.active_agent !== "string") s.active_agent = "";
    if (!s.phase_states || typeof s.phase_states !== "object") s.phase_states = {};
    for (const p of phases) {
      if (!s.phase_states[p.key]) s.phase_states[p.key] = "pending";
    }
    const baseCtx = defaultContext();
    if (!s.context || typeof s.context !== "object") s.context = baseCtx;
    for (const [k, v] of Object.entries(baseCtx)) {
      if (s.context[k] === undefined || s.context[k] === null) s.context[k] = Array.isArray(v) ? [] : v;
    }
    if (!Array.isArray(s.events)) s.events = [];
    return s;
  }

  function readState() {
    let data = { version: 0, updated_at: "", updated_by: "", active_session: "", sessions: {} };
    const file = getProgressFile();
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object") data = parsed;
      }
    } catch {}
    if (typeof data.version !== "number") data.version = 0;
    if (!data.sessions || typeof data.sessions !== "object") data.sessions = {};
    for (const sid of Object.keys(data.sessions)) {
      data.sessions[sid] = normalizeSession(data.sessions[sid]);
    }
    if (!data.active_session && Object.keys(data.sessions).length) {
      const entries = Object.entries(data.sessions);
      entries.sort((a, b) => String(b[1].updated_at || b[1].created_at || "").localeCompare(String(a[1].updated_at || a[1].created_at || "")));
      data.active_session = entries[0][0];
    }
    return data;
  }

  function saveState(data, opts = {}) {
    const { expectedVersion, updatedBy } = opts;
    if (expectedVersion !== undefined && expectedVersion !== null) {
      const cur = readState().version;
      if (Number(expectedVersion) !== cur) {
        return { ok: false, error: "version_conflict", expected_version: Number(expectedVersion), actual_version: cur };
      }
    }
    const file = getProgressFile();
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    data.version = Number(data.version || 0) + 1;
    data.updated_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    if (updatedBy) data.updated_by = String(updatedBy);
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
    return { ok: true, version: data.version };
  }

  function buildSummary(data = readState(), requestedSid = "", limit = 5) {
    const sid = (requestedSid && data.sessions[requestedSid]) ? requestedSid : (data.active_session || "");
    if (!sid || !data.sessions[sid]) {
      return { active_session: null, version: data.version || 0, updated_at: data.updated_at || "", updated_by: data.updated_by || "" };
    }
    const sess = normalizeSession(data.sessions[sid]);
    const done = phaseKeys.filter((k) => sess.phase_states[k] === "done");
    const in_progress = phaseKeys.filter((k) => sess.phase_states[k] === "in_progress");
    const blocked = phaseKeys.filter((k) => sess.phase_states[k] === "blocked");
    return {
      active_session: sid,
      title: sess.title || "",
      active_agent: sess.active_agent || data.updated_by || "",
      version: data.version || 0,
      updated_at: sess.updated_at || data.updated_at || "",
      updated_by: data.updated_by || "",
      phase_summary: { done, in_progress, blocked },
      phase_states: sess.phase_states,
      context: sess.context,
      recent_events: sess.events.slice(-Math.max(1, limit))
    };
  }

  function appendUnique(arr, val, cap = 12) {
    const s = String(val || "").trim();
    if (!s) return;
    const idx = arr.indexOf(s);
    if (idx >= 0) arr.splice(idx, 1);
    arr.push(s);
    if (arr.length > cap) arr.splice(0, arr.length - cap);
  }

  function syncCtlReport(title, text, agent = "gemini") {
    if (!isEnabled()) return;
    try {
      const data = readState();
      const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      const sid = data.active_session || "active";
      if (!data.sessions[sid]) {
        data.sessions[sid] = normalizeSession({ title: title || "默认会话", created_at: now, updated_at: now, active_agent: agent });
        data.active_session = sid;
      }
      const sess = normalizeSession(data.sessions[sid]);
      sess.active_agent = agent;
      sess.updated_at = now;
      const summaryLine = String(title ? `${title}: ${text}` : text).replace(/\s+/g, " ").trim().slice(0, 300);
      const phaseMatch = summaryLine.match(/\b(P[1-8])\b/);
      const phase = phaseMatch ? phaseMatch[1] : "P1";
      sess.events.push({ ts: now, agent, phase, event: "report", summary: summaryLine, evidence: "", synced: true });
      if (sess.events.length > 80) sess.events = sess.events.slice(-80);
      for (const line of String(text || "").split(/\r?\n/)) {
        const m = line.match(/^\s*(NEXT|BLOCKER|DECISION|REPO|BRANCH|WORKTREE)\s*[:：]\s*(.+)$/i);
        if (!m) continue;
        const key = m[1].toUpperCase();
        const val = m[2].trim();
        if (key === "NEXT") sess.context.next_step = val;
        else if (key === "BLOCKER") appendUnique(sess.context.blockers, val);
        else if (key === "DECISION") appendUnique(sess.context.key_decisions, val);
        else if (key === "REPO") sess.context.repo = val;
        else if (key === "BRANCH") sess.context.base_branch = val;
        else if (key === "WORKTREE") sess.context.worktree = val;
      }
      data.sessions[sid] = sess;
      saveState(data, { updatedBy: agent });
    } catch {}
  }

  function syncCtlTodo(items, agent = "gemini") {
    if (!isEnabled()) return;
    try {
      if (!Array.isArray(items) || !items.length) return;
      const data = readState();
      const sid = data.active_session;
      if (!sid || !data.sessions[sid]) return;
      const sess = normalizeSession(data.sessions[sid]);
      for (const it of items) {
        const m = String(it?.text || "").match(/^(P[1-8])\b/);
        if (!m) continue;
        const p = m[1];
        if (it.done) sess.phase_states[p] = "done";
        else if (sess.phase_states[p] === "pending") sess.phase_states[p] = "in_progress";
      }
      sess.updated_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      data.sessions[sid] = sess;
      saveState(data, { updatedBy: agent });
    } catch {}
  }

  async function handleHttp(pathname, method, url, readReqJson, sendJson, res, req, panelHooks = {}) {
    if (pathname === "/api/context" && method === "GET") {
      const sid = String(url.searchParams.get("session") || "").trim();
      const data = readState();
      sendJson(res, 200, {
        ok: true,
        version: getVersion(),
        connected: getConnected(),
        shared_context: buildSummary(data, sid)
      });
      return true;
    }

    if (pathname === "/api/context/update" && method === "POST") {
      try {
        const body = await readReqJson(req);
        const data = readState();
        const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
        const agent = String(body.agent || "unknown").trim();
        const sid = String(body.session || data.active_session || "active").trim();
        if (!data.sessions[sid]) {
          data.sessions[sid] = normalizeSession({
            title: String(body.title || sid),
            created_at: now,
            updated_at: now,
            active_agent: agent
          });
        }
        const sess = normalizeSession(data.sessions[sid]);
        if (body.title) sess.title = String(body.title);
        if (agent) sess.active_agent = agent;

        if (body.phase && phaseKeys.includes(body.phase) && body.event) {
          if (body.event === "enter") sess.phase_states[body.phase] = "in_progress";
          else if (body.event === "done") sess.phase_states[body.phase] = "done";
          else if (body.event === "blocked") sess.phase_states[body.phase] = "blocked";
          sess.events.push({
            ts: now,
            agent,
            phase: body.phase,
            event: String(body.event),
            summary: String(body.summary || ""),
            evidence: String(body.evidence || ""),
            synced: true
          });
          if (sess.events.length > 80) sess.events = sess.events.slice(-80);
        }

        if (body.context_patch && typeof body.context_patch === "object") {
          const cp = body.context_patch;
          if (typeof cp.repo === "string") sess.context.repo = cp.repo;
          if (typeof cp.base_branch === "string") sess.context.base_branch = cp.base_branch;
          if (typeof cp.worktree === "string") sess.context.worktree = cp.worktree;
          if (typeof cp.next_step === "string") sess.context.next_step = cp.next_step;
          if (typeof cp.handoff_note === "string") sess.context.handoff_note = cp.handoff_note;
          if (Array.isArray(cp.key_decisions)) cp.key_decisions.forEach((v) => appendUnique(sess.context.key_decisions, v));
          if (Array.isArray(cp.blockers)) cp.blockers.forEach((v) => appendUnique(sess.context.blockers, v));
          if (cp.clear_blockers) sess.context.blockers = [];
          if (Array.isArray(cp.artifacts)) cp.artifacts.forEach((v) => appendUnique(sess.context.artifacts, v));
        }

        sess.updated_at = now;
        data.active_session = sid;
        const saved = saveState(data, { expectedVersion: body.expected_version, updatedBy: agent });
        if (!saved.ok) {
          sendJson(res, 409, saved);
          return true;
        }

        if (body.sync_panel !== false) {
          if (Array.isArray(body.todos) && panelHooks.setTodos) {
            panelHooks.setTodos(body.todos.slice(0, 50));
          }
          if (body.report && body.report.text && panelHooks.addReport) {
            panelHooks.addReport({
              ts: nowIso(),
              title: String(body.report.title || `跨端同步 · ${sess.title}`).slice(0, 80),
              text: String(body.report.text).slice(0, 1000)
            });
          }
          panelHooks.saveProgress?.();
        }

        sendJson(res, 200, {
          ok: true,
          version: saved.version,
          shared_context: buildSummary(data, sid)
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return true;
    }

    return false;
  }

  return { readState, buildSummary, syncCtlReport, syncCtlTodo, handleHttp };
}
