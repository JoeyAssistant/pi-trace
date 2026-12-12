/**
 * pi-trace: lightweight local trace viewer for pi sessions.
 * https://github.com/JoeyAssistant/pi-trace
 *
 * Records every LLM call (full input messages + output + usage + TTFT) and
 * tool call (args + result preview + duration) to ~/.pi/traces/<session>.jsonl,
 * then serves a single-page viewer at http://127.0.0.1:8787/<session>.
 *
 * Install: pi install https://github.com/JoeyAssistant/pi-trace   then /reload
 *
 * Usage:  /trace          open viewer for the current session
 *         /trace show     print the viewer URL for the current session (no browser)
 *         /trace off|on   stop / resume recording (persisted in ~/.pi/traces/.disabled)
 *         /trace stop     stop the viewer server
 *
 * The session list is a page in the viewer itself: "‹ sessions" in the page header.
 *
 * Env:    PI_TRACE=0            disable recording (and /trace on)
 *         PI_TRACE_DIR          trace dir (default ~/.pi/traces)
 *         PI_TRACE_PORT         viewer port (default 8787)
 *         PI_TRACE_HOST         bind address (default 127.0.0.1; 0.0.0.0 = LAN)
 *         PI_TRACE_TOKEN        if set, pages/requests must carry ?k=<token>
 *         PI_TRACE_IDLE_MIN     auto-close the viewer server after N idle minutes (default 30, 0 = never)
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const ENABLED = process.env.PI_TRACE !== "0";
const TRACE_DIR = process.env.PI_TRACE_DIR || join(homedir(), ".pi", "traces");
const DISABLED_FLAG = join(TRACE_DIR, ".disabled"); // /trace off creates it, /trace on removes it
let recording = ENABLED && !existsSync(DISABLED_FLAG);
const PORT = Number(process.env.PI_TRACE_PORT || 8787);
const HERE = dirname(fileURLToPath(import.meta.url));
const PREVIEW_CHARS = 1500;

// ---------- per-session recording state ----------
let file = "";
let sessionId = "";
const seen = new Set<string>(); // message ids already written
let runCount = 0;
let llmCount = 0;
let run: any = null;
let nextRunMeta: { prompt?: string; sys?: string } | null = null;
let turn = -1;
let pendingLlm: string | null = null; // context captured, waiting for assistant message_start
let activeLlm: string | null = null; // assistant message streaming
let firstToken = false;
let lastLlm: string | null = null;

function now() {
  return Date.now();
}

function modelStr(ctx: ExtensionContext) {
  const m: any = ctx.model;
  return m ? `${m.provider}/${m.id}` : undefined;
}

function init(ctx: ExtensionContext) {
  const id = String(ctx.sessionManager.getSessionId() || "ephemeral");
  if (file && sessionId === id) return;
  sessionId = id;
  const safe = id.replace(/[^\w-]/g, "_");
  mkdirSync(TRACE_DIR, { recursive: true });
  file = join(TRACE_DIR, `${safe}.jsonl`);
  if (!existsSync(file)) return;
  // Rebuild dedup set + counters so ids stay unique across /reload and resume.
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r.t === "m") seen.add(r.id);
      else if (r.t === "run") runCount = Math.max(runCount, r.n || 0);
      else if (r.t === "llm") llmCount = Math.max(llmCount, r.n || 0);
    } catch {}
  }
}

function write(rec: any) {
  if (!recording) return;
  appendFileSync(file, JSON.stringify(rec) + "\n");
}

function writeMsg(msg: any): string {
  const json = JSON.stringify(msg);
  const id = createHash("md5").update(json).digest("hex").slice(0, 12);
  if (!seen.has(id)) {
    seen.add(id);
    write({ t: "m", id, msg });
  }
  return id;
}

function preview(result: any): string {
  let s: string;
  try {
    // pi tool results: { content: TextContent[], structuredContent?, details? } — show the text, not the envelope
    if (result && typeof result === "object" && Array.isArray(result.content)) {
      s = result.content.map((b: any) => (b?.type === "text" ? b.text : `[${b?.type}]`)).join("\n");
      const sc = result.structuredContent ?? result.details;
      if (sc && typeof sc === "object") {
        const x: string[] = [];
        if (sc.exit_code != null) x.push(`exit ${sc.exit_code}`);
        if (sc.truncated) x.push("truncated");
        if (x.length) s += `\n[${x.join(", ")}]`;
      }
    } else {
      s = typeof result === "string" ? result : JSON.stringify(result, null, 1);
    }
  } catch {
    s = String(result);
  }
  return s.length > PREVIEW_CHARS ? s.slice(0, PREVIEW_CHARS) + `\n… (+${s.length - PREVIEW_CHARS} chars)` : s;
}

// ---------- viewer server ----------
const HOST = process.env.PI_TRACE_HOST || "127.0.0.1"; // set to 0.0.0.0 to allow other machines on the network
const TOKEN = process.env.PI_TRACE_TOKEN || "";         // optional: requests must carry ?k=<token>
const IDLE_MIN = Number(process.env.PI_TRACE_IDLE_MIN ?? 30); // auto-close after this many minutes without requests (0 = never)
let server: any = null;
let idleTimer: any = null;

function safeId(p: string): string | null {
  const m = p.match(/^\/([\w-]+)(\.jsonl)?$/);
  return m ? m[1] : null;
}

async function listSessions(): Promise<any[]> {
  const { readdir, stat, readFile } = await import("node:fs/promises");
  let names: string[] = [];
  try {
    names = (await readdir(TRACE_DIR)).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const p = join(TRACE_DIR, n);
    const st = await stat(p);
    const head = await readFile(p, "utf8").then((s) => s.slice(0, 200_000));
    let prompt: string | undefined, name: string | undefined, cwd: string | undefined, model: string | undefined, runs = 0;
    for (const line of head.split("\n")) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (r.t === "session") { name = r.name; cwd = r.cwd; model = r.model ?? model; }
        if (r.t === "model") model = r.model;
        if (r.t === "run") { runs++; if (!prompt && r.prompt) prompt = r.prompt; }
      } catch {}
    }
    out.push({ id: n.slice(0, -6), name, cwd, model, runs, prompt, mtime: st.mtimeMs, size: st.size });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

function baseUrl(): string {
  if (HOST === "127.0.0.1" || HOST === "localhost") return `http://127.0.0.1:${PORT}`;
  // pick the first LAN IPv4 address for display
  const lan = Object.values(networkInterfaces()).flat().find((i: any) => i && i.family === "IPv4" && !i.internal)?.address;
  return `http://${lan || HOST}:${PORT}`;
}

function ensureServer(): Promise<void> {
  return new Promise((resolve) => {
    if (server) return resolve();
    const s = createServer(async (req, res) => {
      bumpIdle();
      try {
        const url = new URL(req.url || "/", "http://x");
        if (TOKEN && url.searchParams.get("k") !== TOKEN) { res.writeHead(403); return res.end("forbidden"); }
        const path = decodeURIComponent(url.pathname);
        if (path === "/api/sessions") {
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          return res.end(JSON.stringify(await listSessions()));
        }
        if (path === "/" || path === "/index.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          return res.end(readFileSync(join(HERE, "viewer.html"), "utf8"));
        }
        const id = safeId(path);
        if (!id) { res.writeHead(404); return res.end("not found"); }
        if (path.endsWith(".jsonl")) {
          const p = join(TRACE_DIR, `${id}.jsonl`);
          if (!existsSync(p)) { res.writeHead(404); return res.end(""); }
          const st = statSync(p);
          const etag = `"${st.size}-${Math.floor(st.mtimeMs)}"`;
          if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag }); return res.end(); }
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", etag });
          return res.end(readFileSync(p));
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(join(HERE, "viewer.html"), "utf8"));
      } catch (e: any) {
        res.writeHead(500);
        res.end(String(e?.stack || e));
      }
    });
    s.on("error", (e: any) => { server = null; resolve(); }); // port busy: another pi process is serving; just open the browser
    s.listen(PORT, HOST, () => { server = s; bumpIdle(); resolve(); });
    s.unref(); // never keep the pi process alive just for the viewer
  });
}

function bumpIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  if (!IDLE_MIN) return;
  idleTimer = setTimeout(closeServer, IDLE_MIN * 60_000);
  idleTimer.unref?.();
}

function closeServer() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (!server) return;
  try { server.close(); } catch {}
  server = null;
}

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

// ---------- extension ----------
export default function (pi: ExtensionAPI) {
  recording = ENABLED && !existsSync(DISABLED_FLAG);

  pi.on("session_start", (_e, ctx) => {
    init(ctx);
    write({ t: "session", id: sessionId, name: ctx.sessionManager.getSessionName(), cwd: ctx.cwd, ts: now(), model: modelStr(ctx) });
  });

  pi.on("before_agent_start", (e, _ctx) => {
    nextRunMeta = { prompt: e.messageType === "user" ? e.prompt : undefined, sys: e.systemPrompt };
  });

  pi.on("agent_start", (_e, ctx) => {
    init(ctx);
    runCount++;
    run = { t: "run", id: `r${runCount}`, n: runCount, ts: now(), prompt: nextRunMeta?.prompt, sys: nextRunMeta?.sys };
    nextRunMeta = null;
    turn = -1;
    write(run);
  });

  pi.on("turn_start", (e) => {
    turn = e.turnIndex;
  });

  pi.on("context_with_system", (e, ctx) => {
    init(ctx);
    llmCount++;
    const id = `l${llmCount}`;
    pendingLlm = id;
    firstToken = false;
    write({
      t: "llm", id, n: llmCount, run: run?.id, turn, ts: now(), model: modelStr(ctx), ctxWin: (ctx.model as any)?.contextWindow,
      input: e.messages.map((m: any) => writeMsg(m)),
    });
  });

  pi.on("message_start", (e) => {
    if (e.message.role === "assistant" && pendingLlm) {
      activeLlm = pendingLlm;
      lastLlm = activeLlm;
      pendingLlm = null;
    }
  });

  pi.on("message_update", () => {
    if (activeLlm && !firstToken) {
      firstToken = true;
      write({ t: "ttft", id: activeLlm, ts: now() });
    }
  });

  pi.on("message_end", (e) => {
    if (e.message.role !== "assistant" || !activeLlm) return;
    const m: any = e.message;
    write({ t: "llm_end", id: activeLlm, ts: now(), out: writeMsg(m), stop: m.stopReason, err: m.errorMessage, usage: m.usage, durMs: m.durationMs, model: `${m.provider}/${m.model}`, thinking: m.thinkingLevel });
    activeLlm = null;
  });

  pi.on("after_provider_response", (e) => {
    if (e.status >= 400) write({ t: "http", llm: activeLlm ?? pendingLlm, status: e.status });
  });

  pi.on("tool_execution_start", (e) => {
    write({ t: "tool", id: e.toolCallId, llm: lastLlm, run: run?.id, name: e.toolName, args: e.args, parent: e.parentToolCallId, ts: now() });
  });

  pi.on("tool_execution_end", (e) => {
    write({ t: "tool_end", id: e.toolCallId, ts: now(), ms: e.durationMs, ok: !e.isError, res: preview(e.result) });
  });

  pi.on("agent_settled", (e) => {
    if (run) write({ t: "run_end", id: run.id, ts: now(), aborted: !!e.aborted });
    run = null;
    activeLlm = null;
    pendingLlm = null;
  });

  pi.on("model_select", (_e, ctx) => write({ t: "model", model: modelStr(ctx) }));

  pi.registerCommand("trace", {
    description: "Trace viewer: /trace = open current session, /trace show = print viewer URL, /trace off|on = stop/resume recording, /trace stop = stop the viewer server",
    getArgumentCompletions: (prefix) => ["show", "off", "on", "stop"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s })),
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === "off" || arg === "on") {
        mkdirSync(TRACE_DIR, { recursive: true });
        if (arg === "off") writeFileSync(DISABLED_FLAG, String(Date.now()));
        else rmSync(DISABLED_FLAG, { force: true });
        recording = ENABLED && arg === "on";
        ctx.ui.notify(recording ? "Trace: recording on" : "Trace: recording off (applies to all sessions)", "info");
        return;
      }
      if (arg === "stop") {
        const was = !!server;
        closeServer();
        ctx.ui.notify(was ? `Trace: viewer server stopped (port ${PORT})` : "Trace: viewer server was not running", "info");
        return;
      }
      init(ctx);
      await ensureServer();
      const base = baseUrl();
      const k = TOKEN ? `?k=${TOKEN}` : "";
      const target = !sessionId ? `${base}/${k}` : `${base}/${sessionId.replace(/[^\w-]/g, "_")}${k}`;
      if (arg === "show") {
        // Port busy usually means another pi process is already serving the same trace dir,
        // so the URL is valid either way — print it, never hide it behind an error.
        ctx.ui.notify(`Trace: ${target}${server ? "" : " (server not started here — another pi process is likely serving it)"}${recording ? "" : " · recording is off"}`, "info");
        return; // show only: no openBrowser(), no new tab
      }
      openBrowser(target);
      ctx.ui.notify(`Trace: ${server ? target : "could not start server on " + HOST + ":" + PORT + " (port busy?) — opening anyway"}${recording ? "" : " · recording is off"}`, "info");
    },
  });
}
