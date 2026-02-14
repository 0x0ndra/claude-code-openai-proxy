#!/usr/bin/env node

// claude-max-openai-proxy
// Use your Claude Max/Pro subscription as an OpenAI-compatible API
// with full tool support via the official Claude Agent SDK.
//
// Author: 0x0ndra — https://github.com/0x0ndra
// License: MIT

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

// ─── Dynamic SDK import ─────────────────────────────────────────────────
// The SDK is a peer dependency — resolve it from globally installed packages.
let query;
try {
  ({ query } = await import("@anthropic-ai/claude-agent-sdk"));
} catch {
  // Fallback: try the global npm path (common when installed globally)
  const globalPaths = [
    `${process.env.HOME}/.npm-global/lib/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`,
    `/usr/local/lib/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`,
    `/opt/homebrew/lib/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`,
  ];
  for (const p of globalPaths) {
    try {
      ({ query } = await import(p));
      break;
    } catch { /* try next */ }
  }
}

if (!query) {
  console.error("ERROR: Cannot find @anthropic-ai/claude-agent-sdk");
  console.error("Install it with: npm install -g @anthropic-ai/claude-agent-sdk");
  process.exit(1);
}

// ─── Configuration ──────────────────────────────────────────────────────

const PORT    = parseInt(process.env.PORT || "3456", 10);
const HOST    = process.env.HOST || "127.0.0.1";
const CWD     = process.env.PROXY_CWD || process.cwd();
const MAX_T   = parseInt(process.env.MAX_TURNS || "15", 10);

// Tools that Claude Code can use internally.
// Override with ALLOWED_TOOLS env var (comma-separated).
const DEFAULT_TOOLS = [
  "Bash", "Read", "Write", "Edit",
  "Glob", "Grep", "WebFetch", "WebSearch",
];
const ALLOWED_TOOLS = process.env.ALLOWED_TOOLS
  ? process.env.ALLOWED_TOOLS.split(",").map((t) => t.trim())
  : DEFAULT_TOOLS;

// ─── Model mapping ─────────────────────────────────────────────────────
// Map short model names to Claude Code model IDs.

const MODEL_MAP = {
  "claude-opus-4":            "claude-opus-4-20250514",
  "claude-sonnet-4":          "claude-sonnet-4-5-20250929",
  "claude-sonnet-4-5":        "claude-sonnet-4-5-20250929",
  "claude-haiku-4":           "claude-haiku-4-5-20251001",
  "claude-haiku-4-5":         "claude-haiku-4-5-20251001",
};

function resolveModel(name) {
  if (!name) return "claude-sonnet-4-5-20250929";
  if (MODEL_MAP[name]) return MODEL_MAP[name];
  // If already a full ID, pass through
  if (name.includes("-202")) return name;
  // Heuristic fallback
  if (name.includes("opus"))  return MODEL_MAP["claude-opus-4"];
  if (name.includes("haiku")) return MODEL_MAP["claude-haiku-4"];
  return MODEL_MAP["claude-sonnet-4"];
}

// ─── Message conversion ────────────────────────────────────────────────

function buildPromptFromMessages(messages) {
  let systemPrompt = "";
  const parts = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      systemPrompt += typeof msg.content === "string" ? msg.content : "";
    } else if (msg.role === "user") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n")
            : "";
      if (text) parts.push(text);
    } else if (msg.role === "assistant" && typeof msg.content === "string" && msg.content) {
      parts.push(`<your_previous_reply>\n${msg.content}\n</your_previous_reply>`);
    }
    // tool_calls and tool results from OpenAI format are intentionally ignored —
    // tools run inside the SDK, not via the OpenAI two-phase protocol.
  }

  return { systemPrompt: systemPrompt.trim(), prompt: parts.join("\n\n") };
}

// ─── Helpers ────────────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch (e) { reject(new Error("Invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

function jsonRes(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function completionId() {
  return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// ─── SDK execution ──────────────────────────────────────────────────────

function makeQueryOptions(model, systemPrompt, maxTurns) {
  return {
    model,
    maxTurns,
    systemPrompt: systemPrompt || undefined,
    allowedTools: ALLOWED_TOOLS,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    cwd: CWD,
  };
}

function extractText(msg) {
  if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
    return msg.message.content
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("");
  }
  if (msg.type === "result" && msg.result) {
    return msg.result;
  }
  return "";
}

async function runQuery({ systemPrompt, prompt, model, maxTurns }) {
  const texts = [];
  const result = query({ prompt, options: makeQueryOptions(model, systemPrompt, maxTurns) });

  for await (const msg of result) {
    const t = extractText(msg);
    if (t) texts.push(t);
  }

  return texts.join("") || "(No response)";
}

async function runQueryStreaming({ systemPrompt, prompt, model, maxTurns, res }) {
  const id = completionId();
  const ts = Math.floor(Date.now() / 1000);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const send = (content, finishReason = null) => {
    const chunk = {
      id, object: "chat.completion.chunk", created: ts, model,
      choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  try {
    const result = query({ prompt, options: makeQueryOptions(model, systemPrompt, maxTurns) });
    let sent = false;

    for await (const msg of result) {
      const t = extractText(msg);
      if (t) { send(t); sent = true; }
    }

    if (!sent) send("(No response)");
    send(null, "stop");
    res.write("data: [DONE]\n\n");
  } catch (err) {
    log("Stream error:", err.message);
    send(`\n\n[Error: ${err.message}]`);
    send(null, "stop");
    res.write("data: [DONE]\n\n");
  }
  res.end();
}

// ─── HTTP Server ────────────────────────────────────────────────────────

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);

  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  try {
    // ── GET /v1/models ──
    if (url.pathname === "/v1/models" && req.method === "GET") {
      return jsonRes(res, 200, {
        object: "list",
        data: Object.keys(MODEL_MAP).map((id) => ({
          id, object: "model", created: 1715000000, owned_by: "anthropic",
        })),
      });
    }

    // ── GET /health ──
    if ((url.pathname === "/health" || url.pathname === "/") && req.method === "GET") {
      return jsonRes(res, 200, {
        status: "ok",
        version: "1.0.0",
        tools: ALLOWED_TOOLS,
        models: Object.keys(MODEL_MAP),
      });
    }

    // ── POST /v1/chat/completions ──
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      const body = await readBody(req);
      const model = resolveModel(body.model);
      const { systemPrompt, prompt } = buildPromptFromMessages(body.messages || []);
      const maxTurns = Math.min(body.max_turns || MAX_T, 30);
      const stream = !!body.stream;

      log(`Request: model=${model} stream=${stream} prompt=${prompt.length}ch system=${systemPrompt.length}ch`);
      const t0 = Date.now();

      if (stream) {
        await runQueryStreaming({ systemPrompt, prompt, model, maxTurns, res });
      } else {
        const text = await runQuery({ systemPrompt, prompt, model, maxTurns });
        jsonRes(res, 200, {
          id: completionId(),
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
      }

      log(`Done in ${Date.now() - t0}ms`);
      return;
    }

    // ── 404 ──
    jsonRes(res, 404, { error: { message: `Not found: ${url.pathname}`, type: "not_found" } });
  } catch (err) {
    log("ERROR:", err.message);
    if (!res.headersSent) {
      jsonRes(res, 500, { error: { message: err.message, type: "server_error" } });
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log();
  console.log("  claude-max-openai-proxy v1.0.0");
  console.log("  ================================");
  console.log();
  console.log(`  Listening:  http://${HOST}:${PORT}`);
  console.log(`  Endpoint:   http://${HOST}:${PORT}/v1/chat/completions`);
  console.log(`  Models:     ${Object.keys(MODEL_MAP).join(", ")}`);
  console.log(`  Tools:      ${ALLOWED_TOOLS.join(", ")}`);
  console.log(`  CWD:        ${CWD}`);
  console.log();
  console.log("  Test:");
  console.log(`  curl -X POST http://${HOST}:${PORT}/v1/chat/completions \\`);
  console.log(`    -H "Content-Type: application/json" \\`);
  console.log(`    -d '{"model":"claude-sonnet-4","messages":[{"role":"user","content":"Hello!"}]}'`);
  console.log();
});
