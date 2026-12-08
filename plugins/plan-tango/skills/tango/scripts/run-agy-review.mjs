#!/usr/bin/env node
// Wrapper that runs an isolated read-only Claude or Gemini review via `agy -p`
// (Antigravity CLI) using the same params.json input and structured JSON
// output contract as plan-tango's `run-codex-review.mjs`.
//
// Usage:
//   node run-agy-review.mjs <abs-path-to-params.json> [--verbose-output]
//
// Defaults (when params.settings.model is omitted or belongs to another family):
//   reviewer="claude" (or omitted): claude-sonnet-5-5-high
//   reviewer="gemini":              gemini-4-neon-high
//   timeout: 15m (overridable via PLAN_TANGO_AGY_TIMEOUT env, e.g. "10m")

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERDICT_PARSER =
  process.env.PLAN_TANGO_VERDICT_PARSER ||
  path.join(SCRIPT_DIR, "parse-codex-verdict.mjs");

const DEFAULT_MODELS = Object.freeze({
  claude: "claude-sonnet-5-5-high",
  gemini: "gemini-4-neon-high",
});

const MODEL_FAMILY_RE = Object.freeze({
  claude: /^claude-/i,
  gemini: /^gemini-/i,
});

const DEFAULT_TIMEOUT =
  process.env.PLAN_TANGO_AGY_TIMEOUT ||
  process.env.PLAN_TANGO_CLAUDE_TIMEOUT ||
  "15m";

// Windows CreateProcessW command-line limit is 32,767 chars; fall back to a
// short pointer prompt that tells agy to read iterN.prompt.md via read_file.
const MAX_INLINE_PROMPT_CHARS = 24000;

const VERBOSE_OUTPUT =
  process.env.PLAN_TANGO_WRAPPER_VERBOSE === "1" ||
  process.argv.includes("--verbose-output");

function tail(buf, max) {
  if (!buf) return "";
  return buf.length <= max ? buf : buf.slice(buf.length - max);
}

function head(buf, max) {
  if (!buf) return "";
  return buf.length <= max ? buf : buf.slice(0, max);
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function emitError(reason, reviewer, extra = {}) {
  emit({
    verdict: "ERROR",
    reason,
    reviewer: reviewer || "claude",
    ...extra,
    parsed_at: new Date().toISOString(),
  });
}

function resolveReviewerAndModel(settings) {
  const s = settings || {};
  const reviewer = s.reviewer === "gemini" ? "gemini" : "claude";
  const rawModel = typeof s.model === "string" ? s.model.trim() : "";
  const familyRe = MODEL_FAMILY_RE[reviewer];
  const model = rawModel && familyRe.test(rawModel) ? rawModel : DEFAULT_MODELS[reviewer];
  return { reviewer, model };
}

function buildPromptArg(promptText, promptFile) {
  if (promptText.length <= MAX_INLINE_PROMPT_CHARS) {
    return promptText;
  }
  const normPath = promptFile.replace(/\\/g, "/");
  return (
    `Read the full review instructions and plan from "${normPath}" using read_file ` +
    `and follow every instruction strictly. Output only the raw ALLOW:/BLOCK: verdict text.`
  );
}

function buildAgyArgs(params, promptArg, { resumeThreadId }) {
  const { reviewer, model } = resolveReviewerAndModel(params.settings);
  const args = [
    "--model",
    model,
    "--mode",
    "plan",
    "--sandbox",
    "--output-format",
    "json",
    "--print-timeout",
    DEFAULT_TIMEOUT,
  ];
  if (resumeThreadId) {
    args.push("--resume", resumeThreadId);
  }
  // Attach prompt directly to -p= so agy never mistakes another flag for the prompt.
  args.push(`-p=${promptArg}`);
  return { args, reviewer, model };
}

function runAgy(args, repoRoot) {
  return new Promise((resolve) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const started = Date.now();
    let child;
    try {
      child = spawn("agy", args, {
        cwd: repoRoot,
        env: process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ kind: "spawn_failed", error: String(err) });
      return;
    }
    child.stdout.on("data", (d) => {
      stdoutBuf += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderrBuf += d.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({ kind: "spawn_failed", error: String(err), stderrBuf });
    });
    child.on("close", (code) => {
      const seconds = Number(((Date.now() - started) / 1000).toFixed(2));
      resolve({
        kind: "exited",
        exit_code: code,
        stdoutBuf,
        stderrBuf,
        seconds,
      });
    });
  });
}

function runChildJson(scriptPath, scriptArgs, stdinPayload) {
  return new Promise((resolve) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    let child;
    try {
      child = spawn(process.execPath, [scriptPath, ...scriptArgs], {
        env: process.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, error: String(err) });
      return;
    }
    child.stdout.on("data", (d) => {
      stdoutBuf += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderrBuf += d.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({ ok: false, error: String(err), stderrBuf });
    });
    child.on("close", (code) => {
      resolve({
        ok: code === 0,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        exit_code: code,
      });
    });
    try {
      child.stdin.end(typeof stdinPayload === "string" ? stdinPayload : "", "utf8");
    } catch {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    }
  });
}

function parseAgyJson(stdoutBuf) {
  const trimmed = (stdoutBuf || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fallback: scan lines from the end in case agy printed a warning line first.
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line.startsWith("{") && line.endsWith("}")) {
        try {
          return JSON.parse(line);
        } catch {
          // continue scanning
        }
      }
    }
    return null;
  }
}

function isLostSession(stderrBuf, parsedJson) {
  const haystack = [stderrBuf || "", parsedJson?.error || ""].join("\n");
  if (!haystack.trim()) return false;
  const patterns = [
    /conversation\s+.*not\s+found/i,
    /session\s+not\s+found/i,
    /no\s+such\s+(conversation|session)/i,
    /failed\s+to\s+resume/i,
    /invalid\s+conversation/i,
  ];
  return patterns.some((re) => re.test(haystack));
}

async function main() {
  const positionals = process.argv.slice(2).filter((a) => a !== "--verbose-output");
  const paramsPath = positionals[0];
  if (!paramsPath) {
    emitError("params_missing", "claude");
    return;
  }
  if (!existsSync(paramsPath)) {
    emitError("params_unreadable", "claude", { path: paramsPath, note: "file does not exist" });
    return;
  }
  let params;
  try {
    params = JSON.parse(readFileSync(paramsPath, "utf8"));
  } catch (err) {
    emitError("params_invalid_json", "claude", { path: paramsPath, parse_error: String(err) });
    return;
  }
  const { reviewer } = resolveReviewerAndModel(params.settings);
  for (const required of ["prompt_file", "repo_root", "output_last_message_file"]) {
    if (!params[required] || typeof params[required] !== "string") {
      emitError("params_invalid_json", reviewer, { path: paramsPath, missing_field: required });
      return;
    }
  }
  if (!existsSync(VERDICT_PARSER)) {
    emitError("verdict_parser_missing", reviewer, { path: VERDICT_PARSER });
    return;
  }

  let promptText;
  try {
    promptText = readFileSync(params.prompt_file, "utf8");
  } catch (err) {
    emitError("prompt_unreadable", reviewer, { path: params.prompt_file, error: String(err) });
    return;
  }

  try {
    writeFileSync(params.output_last_message_file, "", "utf8");
  } catch (err) {
    emitError("wrapper_exception", reviewer, {
      message: `cannot create empty output_last_message_file: ${err}`,
      path: params.output_last_message_file,
    });
    return;
  }

  const promptArg = buildPromptArg(promptText, params.prompt_file);
  const wantResume =
    params.thread_mode === "continue" &&
    typeof params.resume_thread_id === "string" &&
    params.resume_thread_id.length > 0;

  let built = buildAgyArgs(params, promptArg, {
    resumeThreadId: wantResume ? params.resume_thread_id : null,
  });
  let result = await runAgy(built.args, params.repo_root);
  let fallbackToFresh = false;
  let parsed = result.kind === "exited" ? parseAgyJson(result.stdoutBuf) : null;

  if (
    result.kind === "exited" &&
    wantResume &&
    (result.exit_code !== 0 || parsed?.status === "ERROR") &&
    isLostSession(result.stderrBuf, parsed)
  ) {
    process.stderr.write(
      `[plan-tango/run-agy-review] lost conversation ${params.resume_thread_id}, falling back to fresh\n`
    );
    fallbackToFresh = true;
    built = buildAgyArgs(params, promptArg, { resumeThreadId: null });
    result = await runAgy(built.args, params.repo_root);
    parsed = result.kind === "exited" ? parseAgyJson(result.stdoutBuf) : null;
  }

  if (result.kind === "spawn_failed") {
    emitError("agy_spawn_failed", built.reviewer, {
      exit_code: -1,
      stderr_tail: tail(result.stderrBuf || "", 2048),
      spawn_error: result.error,
      model: built.model,
      fallback_to_fresh: fallbackToFresh,
    });
    return;
  }

  const { stdoutBuf, stderrBuf, seconds, exit_code: exitCode } = result;

  if (exitCode !== 0 || (parsed && parsed.status && parsed.status !== "SUCCESS")) {
    emitError("agy_nonzero_exit", built.reviewer, {
      exit_code: exitCode,
      stderr_tail: tail(stderrBuf || parsed?.error || "", 2048),
      raw_stdout: head(stdoutBuf, 4096),
      codex_seconds: seconds,
      model: built.model,
      fallback_to_fresh: fallbackToFresh,
    });
    return;
  }

  const sessionId = parsed?.conversation_id || null;
  const lastMessage = typeof parsed?.response === "string" ? parsed.response : "";

  if (!lastMessage.trim()) {
    emitError("agy_empty_output", built.reviewer, {
      stderr_tail: tail(stderrBuf, 2048),
      codex_seconds: seconds,
      session_id: sessionId,
      model: built.model,
      fallback_to_fresh: fallbackToFresh,
      raw_output_excerpt: head(stdoutBuf, 1024),
    });
    return;
  }

  try {
    writeFileSync(params.output_last_message_file, lastMessage, "utf8");
  } catch (err) {
    emitError("wrapper_exception", built.reviewer, {
      message: `cannot write output_last_message_file: ${err}`,
      path: params.output_last_message_file,
      session_id: sessionId,
      fallback_to_fresh: fallbackToFresh,
    });
    return;
  }

  const verdictResult = await runChildJson(VERDICT_PARSER, ["--from-text"], lastMessage);
  if (!verdictResult.ok) {
    emitError("wrapper_exception", built.reviewer, {
      message: "verdict parser invocation failed",
      stack: head(verdictResult.stderr || verdictResult.error || "", 1024),
      session_id: sessionId,
      fallback_to_fresh: fallbackToFresh,
    });
    return;
  }

  let parserOut;
  try {
    parserOut = JSON.parse(verdictResult.stdout);
  } catch (err) {
    emitError("wrapper_exception", built.reviewer, {
      message: "verdict parser stdout was not valid JSON",
      stack: head(verdictResult.stdout, 1024),
      parse_error: String(err),
      session_id: sessionId,
      fallback_to_fresh: fallbackToFresh,
    });
    return;
  }

  parserOut.reviewer = built.reviewer;
  parserOut.model = built.model;
  parserOut.session_id = sessionId;
  parserOut.fallback_to_fresh = fallbackToFresh;
  parserOut.last_message_path = params.output_last_message_file;
  parserOut.codex_seconds = seconds;
  parserOut.codex_stderr_tail = tail(stderrBuf, 1024);
  parserOut.exit_code = exitCode;
  if (parsed?.usage) {
    parserOut.usage = parsed.usage;
  }

  const isCleanVerdict = parserOut.verdict === "ALLOW" || parserOut.verdict === "BLOCK";
  if (isCleanVerdict && !VERBOSE_OUTPUT) {
    delete parserOut.raw_final_message;
  } else {
    parserOut.raw_output_excerpt = head(stdoutBuf, 1024);
  }
  if (!Array.isArray(parserOut.warnings)) {
    parserOut.warnings = parserOut.parse_warnings || [];
  }
  emit(parserOut);
}

main().catch((err) => {
  emitError("wrapper_exception", "claude", {
    message: String(err?.message || err),
    stack: String(err?.stack || "").slice(0, 1024),
  });
});
