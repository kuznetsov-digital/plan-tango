#!/usr/bin/env node
// Resolve absolute executable paths for `agy`, `codex`, and `git` strictly from
// absolute PATH directories (never from CWD / repo_root, never via `where`
// or `shell: true`) to prevent CWE-427 CWD binary hijacking on Windows.

import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const IS_WIN = process.platform === "win32";

function canonicalizePath(p) {
  let resolved;
  try {
    resolved = realpathSync(p);
  } catch {
    resolved = path.resolve(p);
  }
  const parsed = path.parse(resolved);
  const trimmed =
    resolved !== parsed.root ? resolved.replace(/[\\/]+$/, "") : resolved;
  return IS_WIN ? trimmed.toLowerCase() : trimmed;
}

const HOME_NORM = canonicalizePath(homedir());

function findEnclosingGitRoot(startDir) {
  let cur = canonicalizePath(startDir);
  while (true) {
    const parsed = path.parse(cur);
    const rootNorm = IS_WIN ? parsed.root.toLowerCase() : parsed.root;
    const prefix = cur.endsWith(path.sep) ? cur : cur + path.sep;
    if (cur === rootNorm || cur === HOME_NORM || HOME_NORM.startsWith(prefix)) {
      return null;
    }
    try {
      if (existsSync(path.join(cur, ".git"))) {
        return cur;
      }
    } catch {
      // ignore unreadable parent directories while walking up
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function normalizeBlockedDirs(excludeDirs) {
  const seen = new Set();
  const out = [];
  const addDir = (rawDir) => {
    if (typeof rawDir !== "string" || !rawDir.trim()) return;
    const norm = canonicalizePath(rawDir.trim());
    if (seen.has(norm)) return;
    seen.add(norm);
    const parsed = path.parse(norm);
    const rootNorm = IS_WIN ? parsed.root.toLowerCase() : parsed.root;
    const isRoot = norm === rootNorm;
    const prefix = norm.endsWith(path.sep) ? norm : norm + path.sep;
    // If CWD/repoRoot is $HOME or an ancestor of $HOME (e.g. C:\Users\Admin or C:\),
    // block only binaries directly inside that directory, not per-user CLI installs
    // nested under AppData, ~/.local/bin, ~/.nvm, etc.
    const exactOnly =
      isRoot || norm === HOME_NORM || HOME_NORM.startsWith(prefix);
    out.push({ norm, exactOnly, prefix });
  };
  for (const dir of excludeDirs || []) {
    addDir(dir);
    if (typeof dir === "string" && dir.trim()) {
      const gitRoot = findEnclosingGitRoot(dir.trim());
      if (gitRoot) addDir(gitRoot);
    }
  }
  return out;
}

function isBlockedDir(dirPath, blockedDirs) {
  if (!blockedDirs.length) return false;
  const cand = canonicalizePath(dirPath);
  for (const blocked of blockedDirs) {
    if (cand === blocked.norm) return true;
    if (!blocked.exactOnly && cand.startsWith(blocked.prefix)) return true;
  }
  return false;
}

function isBlockedFile(filePath, blockedDirs) {
  if (!blockedDirs.length) return false;
  const cand = canonicalizePath(filePath);
  const candDir = canonicalizePath(path.dirname(cand));
  for (const blocked of blockedDirs) {
    if (cand === blocked.norm) return true;
    if (blocked.exactOnly) {
      if (candDir === blocked.norm) return true;
    } else if (cand.startsWith(blocked.prefix)) {
      return true;
    }
  }
  return false;
}

function getSafePathDirs(blockedDirs) {
  const rawPath = process.env.PATH || process.env.Path || "";
  const dirs = [];
  for (const entry of rawPath.split(path.delimiter)) {
    const cleaned = entry.trim().replace(/^"+|"+$/g, "").trim();
    if (!cleaned || !path.isAbsolute(cleaned)) continue;
    if (isBlockedDir(cleaned, blockedDirs)) continue;
    dirs.push(cleaned);
  }
  return dirs;
}

function isRunnableFile(filePath, blockedDirs) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (!IS_WIN) accessSync(filePath, constants.X_OK);
    return !isBlockedFile(filePath, blockedDirs);
  } catch {
    return false;
  }
}

function resolveDirectExecutable(baseName, excludeDirs = []) {
  const blocked = normalizeBlockedDirs(excludeDirs);
  const pathDirs = getSafePathDirs(blocked);
  const names = IS_WIN ? [`${baseName}.exe`, `${baseName}.com`] : [baseName];
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isRunnableFile(candidate, blocked)) {
        return {
          command: candidate,
          prefixArgs: [],
          source: IS_WIN ? "path_exe" : "direct_posix",
        };
      }
    }
  }
  return null;
}

export function resolveAgyCommand(excludeDirs = []) {
  return resolveDirectExecutable("agy", excludeDirs);
}

export function resolveGitCommand(excludeDirs = []) {
  return resolveDirectExecutable("git", excludeDirs);
}

export function resolveCodexCommand(excludeDirs = []) {
  const blocked = normalizeBlockedDirs(excludeDirs);
  const pathDirs = getSafePathDirs(blocked);

  for (const dir of pathDirs) {
    if (IS_WIN) {
      for (const exe of ["codex.exe", "codex.com"]) {
        const candidate = path.join(dir, exe);
        if (isRunnableFile(candidate, blocked)) {
          return { command: candidate, prefixArgs: [], source: "path_exe" };
        }
      }
      const shimNames = ["codex.cmd", "codex.ps1", "codex"];
      if (shimNames.some((n) => isRunnableFile(path.join(dir, n), blocked))) {
        const jsEntry = path.join(
          dir,
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js"
        );
        if (isRunnableFile(jsEntry, blocked)) {
          return {
            command: process.execPath,
            prefixArgs: [jsEntry],
            source: "node_via_shim_dir",
          };
        }
      }
    } else {
      const candidate = path.join(dir, "codex");
      if (isRunnableFile(candidate, blocked)) {
        return { command: candidate, prefixArgs: [], source: "direct_posix" };
      }
    }
  }

  if (IS_WIN && process.env.APPDATA && path.isAbsolute(process.env.APPDATA)) {
    const jsEntry = path.join(
      process.env.APPDATA,
      "npm",
      "node_modules",
      "@openai",
      "codex",
      "bin",
      "codex.js"
    );
    if (isRunnableFile(jsEntry, blocked)) {
      return {
        command: process.execPath,
        prefixArgs: [jsEntry],
        source: "node_via_appdata",
      };
    }
  }

  return null;
}
