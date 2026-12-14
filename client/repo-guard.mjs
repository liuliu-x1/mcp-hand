import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * Configurable repository write-guard (readonly repos, required skill-read gate, protected branches).
 * Configured via hand.config.json `repoGuard` section; disabled unless enabled=true and codeRepoRoot is set.
 */
export function createRepoGuard({ getConfig, audit }) {
  let skillReadInSession = false;

  function getGuardConfig() {
    const rg = getConfig()?.repoGuard || {};
    const codeRepoRoot = String(rg.codeRepoRoot || "").trim();
    return {
      enabled: Boolean(rg.enabled && codeRepoRoot),
      codeRepoRoot: codeRepoRoot ? path.resolve(codeRepoRoot) : "",
      skillMdPath: rg.skillMdPath ? path.resolve(String(rg.skillMdPath)) : "",
      readonlyRepos: new Set((Array.isArray(rg.readonlyRepos) ? rg.readonlyRepos : []).map((x) => String(x).trim().toLowerCase()).filter(Boolean)),
      protectedBranches: new Set((Array.isArray(rg.protectedBranches) ? rg.protectedBranches : ["master", "release", "release-head", "uat", "sit"]).map((x) => String(x).trim()).filter(Boolean))
    };
  }

  function isUnderDir(target, base) {
    const rel = path.relative(path.resolve(base), path.resolve(target));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  }

  function findGitRoot(targetPath, rootDir) {
    let cur = path.resolve(targetPath);
    try {
      if (fs.existsSync(cur) && fs.statSync(cur).isFile()) cur = path.dirname(cur);
    } catch {
      cur = path.dirname(cur);
    }
    const rootLow = rootDir.toLowerCase();
    while (cur.toLowerCase().startsWith(rootLow)) {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  function markFileRead(filePath) {
    const cfg = getGuardConfig();
    if (!cfg.enabled || !cfg.skillMdPath) return;
    if (path.resolve(filePath).toLowerCase() === cfg.skillMdPath.toLowerCase()) {
      skillReadInSession = true;
    }
  }

  function checkWrite(targetPath, toolName) {
    const cfg = getGuardConfig();
    if (!cfg.enabled) return null;

    const abs = path.resolve(targetPath);
    if (!isUnderDir(abs, cfg.codeRepoRoot)) return null;

    const rel = path.relative(cfg.codeRepoRoot, abs);
    const parts = rel.split(path.sep).filter(Boolean);
    const topDir = (parts[0] || "").toLowerCase();

    if (cfg.readonlyRepos.has(topDir)) {
      audit?.({ tool: toolName, blocked: "readonly_repo_blocked", path: abs });
      return {
        ok: false,
        error: "readonly_repo_blocked",
        message: `硬门禁拦截(${toolName})：「${parts[0]}」为只读参照库，严禁写入或提交。`
      };
    }

    const isRootHandoff = parts.length === 1 && parts[0].toLowerCase() === "handoff.md";
    if (cfg.skillMdPath && !isRootHandoff && !skillReadInSession) {
      audit?.({ tool: toolName, blocked: "skill_required", path: abs });
      return {
        ok: false,
        error: "skill_required",
        required_file: cfg.skillMdPath,
        message: `硬门禁拦截(${toolName})：当前会话尚未读取规范文件，禁止修改代码仓。请先调用 fs_read(path="${cfg.skillMdPath}") 阅读后再动码。`
      };
    }

    if (cfg.protectedBranches.size > 0) {
      const gitRoot = findGitRoot(abs, cfg.codeRepoRoot);
      if (gitRoot) {
        try {
          let branch = "";
          try {
            branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
              cwd: gitRoot,
              encoding: "utf8",
              timeout: 3000,
              windowsHide: true
            }).trim();
          } catch {
            branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
              cwd: gitRoot,
              encoding: "utf8",
              timeout: 3000,
              windowsHide: true
            }).trim();
          }
          if (cfg.protectedBranches.has(branch)) {
            audit?.({ tool: toolName, blocked: "protected_branch_blocked", path: abs, branch });
            return {
              ok: false,
              error: "protected_branch_blocked",
              branch,
              message: `硬门禁拦截(${toolName})：当前仓库处于保护分支「${branch}」，严禁直接写入或提交。`
            };
          }
        } catch {}
      }
    }

    return null;
  }

  return { markFileRead, checkWrite };
}
