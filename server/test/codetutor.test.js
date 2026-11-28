// Test suite for the CodeTutor backend.
//
//   node --test server/test/
//
// Unit tests (no network) run everywhere. The integration tests talk to a
// real GitHub repository and the real AI provider, so they need network
// access — and the AI ones need AI_API_KEY to be set. They are skipped
// automatically when it is missing.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import "dotenv/config";

import {
  isRetryable,
  parseJsonLoose,
} from "../src/ai/provider.js";
import {
  detectLanguage,
  extractImports,
  resolveImport,
  trimForPrompt,
  withLineNumbers,
  fidelity,
} from "../src/utils/code.js";
import { diffLines, diffStats, collapseUnchanged } from "../../client/src/utils/diff.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(__dirname, "..");
const TEST_PORT = 8791;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const REPO = "Ayush6360/codetutor";
const hasKey = Boolean(process.env.AI_API_KEY);

// ── Helpers ──────────────────────────────────────────────────────────────────

function startServer(env = {}) {
  const child = spawn(process.execPath, ["src/index.js"], {
    cwd: SERVER_DIR,
    env: { ...process.env, PORT: String(TEST_PORT), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return child;
}

async function waitForServer(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function api(pathname, options = {}) {
  const res = await fetch(BASE + pathname, options);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

function postJson(pathname, body) {
  return api(pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// ── Unit tests ───────────────────────────────────────────────────────────────

describe("provider: error classification (the timeout regression)", () => {
  test('the SDK timeout message "Request timed out." is retryable', () => {
    // This is the exact error the OpenAI SDK raises when a request exceeds
    // its timeout. It used to be classified as fatal, which abandoned the
    // model fallback chain and produced "AI request failed: Request timed out."
    const err = Object.assign(new Error("Request timed out."), {
      name: "APIConnectionTimeoutError",
    });
    assert.equal(isRetryable(err), true);
  });

  test("a plain 'Request timed out.' message is retryable", () => {
    assert.equal(isRetryable(new Error("Request timed out.")), true);
  });

  test("other timeout phrasings are retryable", () => {
    for (const msg of [
      "timeout of 20000ms exceeded",
      "ETIMEDOUT",
      "Connection timed out",
      "The operation was aborted",
    ]) {
      assert.equal(isRetryable(new Error(msg)), true, msg);
    }
  });

  test("auth failures are NOT retryable", () => {
    assert.equal(isRetryable(Object.assign(new Error("nope"), { status: 401 })), false);
    assert.equal(isRetryable(Object.assign(new Error("nope"), { status: 403 })), false);
    assert.equal(isRetryable(new Error("Invalid API key provided")), false);
  });

  test("server-side and rate-limit failures ARE retryable", () => {
    for (const status of [429, 500, 502, 503, 504, 408]) {
      assert.equal(
        isRetryable(Object.assign(new Error("x"), { status })),
        true,
        `status ${status}`
      );
    }
    assert.equal(
      isRetryable(new Error("This model is currently experiencing high demand.")),
      true
    );
  });

  test("a 404 (model not found) IS retryable — it means try the next model", () => {
    // Production had AI_MODEL=claude-opus-4-8, which the Gemini endpoint
    // answers with 404. The chain must move on rather than fail.
    assert.equal(isRetryable(Object.assign(new Error("x"), { status: 404 })), true);
    assert.equal(
      isRetryable(new Error("models/claude-opus-4-8 is not found for API version")),
      true
    );
  });

  test("malformed JSON is retryable", () => {
    const err = Object.assign(new Error("bad json"), { __malformed: true });
    assert.equal(isRetryable(err), true);
  });
});

describe("provider: JSON parsing", () => {
  test("parses plain JSON", () => {
    assert.deepEqual(parseJsonLoose('{"a":1}'), { a: 1 });
  });

  test("parses fenced JSON", () => {
    assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  });

  test("parses JSON wrapped in prose", () => {
    assert.deepEqual(
      parseJsonLoose('Sure! Here you go:\n{"a":1}\nHope that helps.'),
      { a: 1 }
    );
  });

  test("parses JSON containing nested objects and braces", () => {
    const raw = '{"errorLocation":{"line":42,"function":"f"},"list":[1,2]}';
    assert.deepEqual(parseJsonLoose(raw), {
      errorLocation: { line: 42, function: "f" },
      list: [1, 2],
    });
  });

  test("throws on unparseable output", () => {
    assert.throws(() => parseJsonLoose("not json at all"));
  });
});

describe("code utils", () => {
  test("detects the language from the file extension", () => {
    assert.equal(detectLanguage("src/App.jsx"), "JavaScript (JSX)");
    assert.equal(detectLanguage("main.py"), "Python");
    assert.equal(detectLanguage("Main.java"), "Java");
    assert.equal(detectLanguage("main.go"), "Go");
    assert.equal(detectLanguage("lib.rs"), "Rust");
    assert.equal(detectLanguage("unknown.xyz"), "unknown");
  });

  test("extracts relative imports (JS) and ignores packages", () => {
    const code = `import a from "./services/api.js";
import { b } from "../utils/x";
import React from "react";
const c = require("./legacy/thing");
`;
    const found = extractImports(code);
    assert.ok(found.includes("./services/api.js"), found.join(", "));
    assert.ok(found.includes("../utils/x"), found.join(", "));
    assert.ok(found.includes("./legacy/thing"), found.join(", "));
    assert.ok(!found.includes("react"), "package imports must be skipped");
  });

  test("resolves a relative import against the repo tree", () => {
    const files = new Set(["src/App.jsx", "src/services/api.js", "src/utils/x.ts"]);
    assert.equal(resolveImport("src/App.jsx", "./services/api", files), "src/services/api.js");
    assert.equal(resolveImport("src/App.jsx", "./services/api.js", files), "src/services/api.js");
    assert.equal(resolveImport("src/App.jsx", "../src/utils/x", files), "src/utils/x.ts");
    assert.equal(resolveImport("src/App.jsx", "./missing", files), null);
  });

  test("trims oversized code but keeps the head and the tail", () => {
    const code = "A".repeat(100) + "\n".repeat(500) + "B".repeat(100);
    const { text, truncated } = trimForPrompt(code, 500);
    assert.equal(truncated, true);
    assert.ok(text.length < code.length);
    assert.ok(text.startsWith("A"));
    assert.ok(text.endsWith("B"));
    assert.ok(text.includes("characters omitted"));
  });

  test("leaves small code untouched", () => {
    const { text, truncated } = trimForPrompt("const a = 1;");
    assert.equal(truncated, false);
    assert.equal(text, "const a = 1;");
  });

  test("numbers lines with a fixed-width prefix", () => {
    const numbered = withLineNumbers("a\nb\nc");
    assert.ok(numbered.includes("   1 | a"));
    assert.ok(numbered.includes("   3 | c"));
  });
});

describe("code utils: fidelity (guards Apply Fix)", () => {
  const original = `import a from "a";
function main() {
  const x = 1;
  return x;
}
export default main;
`;

  test("an unchanged file has full fidelity", () => {
    assert.equal(fidelity(original, original), 1);
  });

  test("a small edit keeps almost all of the file", () => {
    const edited = original.replace("const x = 1;", "const x = 2;");
    const score = fidelity(original, edited);
    // 5 meaningful lines, 1 of them changed → 4/5 still present.
    assert.ok(score >= 0.8, `expected high fidelity, got ${score}`);
  });

  test("a completely different file scores near zero", () => {
    const other = `export function totallyDifferent(a, b) {
  return a + b;
}
`;
    const score = fidelity(original, other);
    assert.ok(score < 0.3, `expected low fidelity, got ${score}`);
  });

  test("comment-only differences do not count against fidelity", () => {
    const commented = `import a from "a";
function main() {
  // a new comment
  const x = 1;
  return x;
}
export default main;
`;
    assert.ok(fidelity(original, commented) > 0.9);
  });
});

describe("client diff util", () => {
  test("marks added, removed and unchanged lines", () => {
    const rows = diffLines("a\nb\nc", "a\nx\nc");
    const types = rows.map((r) => r.type);
    assert.deepEqual(types, ["same", "del", "add", "same"]);
    assert.equal(diffStats(rows).added, 1);
    assert.equal(diffStats(rows).removed, 1);
  });

  test("an unchanged file produces no additions or removals", () => {
    const rows = diffLines("a\nb", "a\nb");
    assert.equal(diffStats(rows).added, 0);
    assert.equal(diffStats(rows).removed, 0);
  });

  test("a trailing newline does not show up as a deletion", () => {
    const rows = diffLines("a\nb\n", "a\nb");
    assert.equal(diffStats(rows).added, 0);
    assert.equal(diffStats(rows).removed, 0);
  });

  test("keeps line numbers accurate", () => {
    const rows = diffLines("a\nb\nc", "a\nb\nc\nd");
    const added = rows.find((r) => r.type === "add");
    assert.equal(added.newNo, 4);
    assert.equal(added.text, "d");
  });

  test("collapses long runs of unchanged lines", () => {
    const oldText = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
    const newText = oldText.replace("line 20", "CHANGED");
    const rows = diffLines(oldText, newText);
    const collapsed = collapseUnchanged(rows, 3);
    assert.ok(collapsed.length < rows.length, "unchanged runs should collapse");
    assert.ok(collapsed.some((r) => r.type === "gap"));
  });
});

// ── Integration tests ────────────────────────────────────────────────────────

describe("API integration", () => {
  let server;

  before(async () => {
    // The AI-backed tests below fire many requests in quick succession, so
    // raise the per-IP limit for the test run.
    server = startServer({ AI_RATE_LIMIT_MAX: "200" });
    const up = await waitForServer();
    assert.equal(up, true, "server did not start");
  });

  after(() => {
    if (server) server.kill();
  });

  test("GET /api/health", async () => {
    const { status, data } = await api("/api/health");
    assert.equal(status, 200);
    assert.equal(data.ok, true);
  });

  test("GET /api/ai/models lists the configured chain", async () => {
    const { status, data } = await api("/api/ai/models");
    assert.equal(status, 200);
    assert.ok(Array.isArray(data.models) && data.models.length > 0);
  });

  test("GET /api/github/files loads a repository tree", async () => {
    const { status, data } = await api(`/api/github/files?repo=${REPO}`);
    assert.equal(status, 200);
    assert.equal(data.owner, "Ayush6360");
    assert.ok(data.files.length > 0, "expected files");
    assert.ok(
      data.files.some((f) => f.path.endsWith(".jsx") || f.path.endsWith(".js")),
      "expected source files"
    );
  });

  test("GET /api/github/files rejects an invalid repo", async () => {
    const { status } = await api("/api/github/files?repo=not-a-repo");
    assert.equal(status, 400);
  });

  test("GET /api/github/file returns file contents", async () => {
    const { status, data } = await api(
      `/api/github/file?repo=${REPO}&path=client/src/App.jsx`
    );
    assert.equal(status, 200);
    assert.ok(data.content.includes("CodeTutor"));
  });

  test("GET /api/github/file rejects a missing path", async () => {
    const { status } = await api(`/api/github/file?repo=${REPO}`);
    assert.equal(status, 400);
  });

  test("POST /api/ai/explain requires code", async () => {
    const { status } = await postJson("/api/ai/explain", { repo: REPO, path: "a.js" });
    assert.equal(status, 400);
  });

  test("POST /api/ai/quiz/result saves a score", async () => {
    const { status, data } = await postJson("/api/ai/quiz/result", {
      repo: REPO,
      path: "client/src/App.jsx",
      score: 4,
      total: 5,
    });
    assert.equal(status, 200);
    assert.equal(data.ok, true);
  });

  // ── AI-backed tests ────────────────────────────────────────────────────────

  test("POST /api/ai/explain returns an explanation", { skip: !hasKey }, async () => {
    const { status, data } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "client/src/App.jsx",
      code: 'export default function App() {\n  return <div>Hello</div>;\n}\n',
    });
    assert.equal(status, 200);
    assert.ok(typeof data.explanation === "string" && data.explanation.length > 40);
    assert.ok(typeof data.model === "string" && data.model.length > 0);
  });

  test("POST /api/ai/notes returns markdown notes", { skip: !hasKey }, async () => {
    const { status, data } = await postJson("/api/ai/notes", {
      repo: REPO,
      path: "client/src/App.jsx",
      code: 'export default function App() {\n  return <div>Hello</div>;\n}\n',
    });
    assert.equal(status, 200);
    assert.ok(typeof data.notes === "string" && data.notes.length > 40);
  });

  test("POST /api/ai/quiz returns a valid quiz", { skip: !hasKey }, async () => {
    const { status, data } = await postJson("/api/ai/quiz", {
      path: "client/src/App.jsx",
      code: 'export default function App() {\n  return <div>Hello</div>;\n}\n',
    });
    assert.equal(status, 200);
    assert.equal(data.questions.length, 5);
    for (const q of data.questions) {
      assert.equal(q.options.length, 4);
      assert.ok(q.answer >= 0 && q.answer < 4);
      assert.ok(typeof q.why === "string" && q.why.length > 0);
    }
  });

  test("POST /api/ai/debug analyses a runtime error", { skip: !hasKey }, async () => {
    const code = `export function getNames(users) {
  return users.map(u => u.name);
}
`;
    const { status, data } = await postJson("/api/ai/debug", {
      repo: REPO,
      path: "src/users.js",
      error: "TypeError: Cannot read properties of undefined (reading 'map')",
      code,
    });
    assert.equal(status, 200);
    const r = data.result;
    for (const key of [
      "errorSummary",
      "rootCause",
      "suggestedSolution",
      "explanation",
      "prevention",
    ]) {
      assert.ok(r[key] && r[key].length > 0, `missing ${key}`);
    }
    assert.ok(r.errorLocation, "missing errorLocation");
    assert.ok(r.errorLocation.detail.length > 0, "missing errorLocation.detail");
    assert.ok(r.errorLocation.line > 0, "expected a line number");
    assert.equal(r.isFullFile, true);
    assert.ok(r.correctedCode.includes("getNames"));
  });

  test("POST /api/ai/debug analyses a compiler error", { skip: !hasKey }, async () => {
    const code = `def calculate_total(items)
    total = 0
    for item in items:
        total += item["price"]
    return total
`;
    const { status, data } = await postJson("/api/ai/debug", {
      repo: REPO,
      path: "main.py",
      error: "IndentationError: unexpected indent at line 3",
      code,
    });
    assert.equal(status, 200);
    assert.equal(data.language, "Python");
    assert.ok(data.result.errorSummary.length > 0);
    assert.ok(data.result.rootCause.length > 0);
  });

  test("POST /api/ai/debug works with no error message", { skip: !hasKey }, async () => {
    const code = `function add(a, b) {
  return a + b;
}
console.log(add(1, 2));
`;
    const { status, data } = await postJson("/api/ai/debug", {
      repo: REPO,
      path: "src/math.js",
      error: "",
      code,
    });
    assert.equal(status, 200);
    assert.ok(data.result.errorSummary.length > 0);
    assert.ok(data.result.suggestedSolution.length > 0);
  });

  test("POST /api/ai/debug resolves related files from the repo", { skip: !hasKey }, async () => {
    const { status, data } = await postJson("/api/ai/debug", {
      repo: REPO,
      path: "client/src/components/FileViewer.jsx",
      error: "TypeError: Cannot read properties of undefined (reading 'split')",
      code: `import { SkeletonExplain } from "./Skeleton.jsx";
import ExplainView from "./ExplainView.jsx";

export default function FileViewer({ content }) {
  const lines = content.split("\\n");
  return <div>{lines.length}</div>;
}
`,
    });
    assert.equal(status, 200);
    assert.ok(
      data.relatedFiles.length > 0,
      "expected the debugger to inspect imported files"
    );
    assert.ok(
      data.relatedFiles.some((p) => p.includes("Skeleton.jsx")),
      data.relatedFiles.join(", ")
    );
  });

  test("POST /api/ai/debug rejects a missing code field", async () => {
    const { status } = await postJson("/api/ai/debug", { repo: REPO, path: "a.js" });
    assert.equal(status, 400);
  });

  test("POST /api/ai/debug rejects a non-string error", async () => {
    const { status } = await postJson("/api/ai/debug", {
      repo: REPO,
      path: "a.js",
      error: { message: "boom" },
      code: "const a = 1;",
    });
    assert.equal(status, 400);
  });

  test("POST /api/ai/debug rejects an oversized file", async () => {
    const { status, data } = await postJson("/api/ai/debug", {
      repo: REPO,
      path: "big.js",
      code: "x".repeat(250_000),
    });
    assert.equal(status, 413);
    assert.ok(data.error.length > 0);
  });

  test("POST /api/ai/debug handles a large (but allowed) file", { skip: !hasKey }, async () => {
    const code = `export function big() {
${"  const noop = 1;\n".repeat(2500)}
  return noop;
}
`;
    const { status, data } = await postJson("/api/ai/debug", {
      repo: REPO,
      path: "src/big.js",
      error: "ReferenceError: noop is not defined",
      code,
    });
    assert.equal(status, 200);
    // A file this large is not reproduced in full, so it must not be offered
    // as a one-click fix.
    assert.equal(data.result.isFullFile, false);
  });
});

// ── Provider-failure handling ────────────────────────────────────────────────

describe("AI provider failures", () => {
  let server;

  before(async () => {
    // Point the provider at a closed port so every request fails.
    server = startServer({
      AI_BASE_URL: "http://127.0.0.1:9/v1",
      AI_TIMEOUT_MS: "2000",
      AI_FALLBACK_BASE_URL: "none",
    });
    const up = await waitForServer();
    assert.equal(up, true, "server did not start");
  });

  after(() => {
    if (server) server.kill();
  });

  test("returns a meaningful error, not a generic timeout", async () => {
    const { status, data } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    assert.ok(status >= 400, `expected an error status, got ${status}`);
    assert.ok(data.error && data.error.length > 0);
    assert.ok(
      !/^AI request failed: Request timed out\.$/.test(data.error),
      `should not be the old generic timeout message: ${data.error}`
    );
  });
});

// ── The production scenario: the first model hangs ───────────────────────────
//
// Production runs with AI_MODEL=claude-opus-4-8, which hangs against its
// configured endpoint. The chain must not spend the whole deadline on it and
// must still reach a model that answers.

describe("provider fallback when the first model hangs", () => {
  let mock;
  let mockPort;
  let server;

  before(async () => {
    // A mock OpenAI-compatible endpoint: "hang-model" never answers, every
    // other model answers immediately.
    mock = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        let model = "";
        try {
          model = JSON.parse(body).model || "";
        } catch {
          /* ignore */
        }
        if (model === "hang-model") return; // never respond — the client times out
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "ok from " + model }, finish_reason: "stop" }],
            model,
          })
        );
      });
    });
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    mockPort = mock.address().port;

    server = startServer({
      AI_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
      AI_MODEL: "hang-model",
      AI_TIMEOUT_MS: "4000",
      AI_DEADLINE_MS: "15000",
      AI_MAX_RETRIES: "1",
      AI_FALLBACK_BASE_URL: "none",
    });
    const up = await waitForServer();
    assert.equal(up, true, "server did not start");
  });

  after(() => {
    if (server) server.kill();
    if (mock) mock.close();
  });

  test("falls through to a working model instead of timing out", async () => {
    const started = Date.now();
    const { status, data } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    const elapsed = Date.now() - started;

    assert.equal(status, 200, `expected success, got ${status}: ${data.error}`);
    assert.ok(data.explanation.includes("ok from"), data.explanation);
    // The hanging model must be given up on quickly — one timeout, not two.
    assert.ok(elapsed < 12000, `took ${elapsed}ms — the hang was retried`);
  });

  test("a timed-out model is skipped on the next request", async () => {
    const started = Date.now();
    const { status } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    const elapsed = Date.now() - started;
    assert.equal(status, 200);
    // The hanging model is on cooldown, so this request goes straight to a
    // working one.
    assert.ok(elapsed < 6000, `took ${elapsed}ms — the hang was not skipped`);
  });
});

// ── The provider is entirely down ────────────────────────────────────────────

describe("provider entirely down", () => {
  let mock;
  let server;

  before(async () => {
    // Every model hangs — the whole provider is unresponsive.
    mock = createServer(() => {
      /* never respond */
    });
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const port = mock.address().port;

    server = startServer({
      AI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      AI_TIMEOUT_MS: "1000",
      AI_DEADLINE_MS: "6000",
      AI_FALLBACK_BASE_URL: "none",
    });
    const up = await waitForServer();
    assert.equal(up, true, "server did not start");
  });

  after(() => {
    if (server) server.kill();
    if (mock) mock.close();
  });

  test("the first request fails with a clear, named error", async () => {
    const { status, data } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    assert.ok(status >= 400, `expected an error, got ${status}`);
    assert.ok(data.error.length > 0);
    assert.ok(
      !/^AI request failed: Request timed out\.$/.test(data.error),
      `should not be the old generic message: ${data.error}`
    );
  });

  test("the next request fails fast instead of burning the whole budget", async () => {
    const started = Date.now();
    const { status } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    const elapsed = Date.now() - started;
    assert.ok(status >= 400, `expected an error, got ${status}`);
    // Every model is on cooldown, so the provider is only probed briefly.
    assert.ok(elapsed < 4000, `took ${elapsed}ms — the full budget was spent`);
  });
});

// ── Model discovery ──────────────────────────────────────────────────────────

describe("model discovery", () => {
  let mock;
  let server;

  before(async () => {
    // An endpoint that serves exactly two models, and says so.
    mock = createServer((req, res) => {
      if (req.method === "GET" && req.url.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "models/gemini-3.5-flash-lite" },
              { id: "models/gemini-3.5-flash" },
              { id: "models/text-embedding-004" },
            ],
          })
        );
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let model = "";
        try {
          model = JSON.parse(body).model || "";
        } catch {
          /* ignore */
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "ok from " + model }, finish_reason: "stop" }],
            model,
          })
        );
      });
    });
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const port = mock.address().port;

    server = startServer({
      AI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      AI_MODEL: "claude-opus-4-8",
      AI_FALLBACK_BASE_URL: "none",
      AI_RATE_LIMIT_MAX: "200",
    });
    const up = await waitForServer();
    assert.equal(up, true, "server did not start");
  });

  after(() => {
    if (server) server.kill();
    if (mock) mock.close();
  });

  test("a model the endpoint does not serve is dropped from the chain", async () => {
    const { status, data } = await api("/api/ai/models");
    assert.equal(status, 200);
    // The configured chain still lists it…
    assert.ok(data.models.includes("claude-opus-4-8"));
    // …but the resolved chain — the one actually used — does not.
    assert.ok(
      !data.resolved.includes("claude-opus-4-8"),
      `resolved chain still has it: ${data.resolved.join(", ")}`
    );
    assert.ok(data.resolved.includes("gemini-3.5-flash-lite"));
    assert.ok(data.resolved.includes("gemini-3.5-flash"));
  });

  test("the request never tries the unsupported model", async () => {
    const { status, data } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    assert.equal(status, 200, data.error);
    assert.ok(
      !data.explanation.includes("claude-opus-4-8"),
      `answered with the unsupported model: ${data.explanation}`
    );
    assert.ok(data.explanation.includes("gemini-3.5-flash-lite"));
  });
});

// ── The configured endpoint is dead ──────────────────────────────────────────

describe("endpoint fallback", () => {
  let mock;
  let server;

  before(async () => {
    mock = createServer((req, res) => {
      if (req.method === "GET" && req.url.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "models/gemini-3.5-flash-lite" }] }));
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "answered by the fallback" }, finish_reason: "stop" }],
            model: "gemini-3.5-flash-lite",
          })
        );
      });
    });
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const port = mock.address().port;

    // The primary endpoint is a dead port; the fallback is the mock.
    server = startServer({
      AI_BASE_URL: "http://127.0.0.1:9/v1",
      AI_FALLBACK_BASE_URL: `http://127.0.0.1:${port}/v1`,
      AI_TIMEOUT_MS: "2000",
      AI_DEADLINE_MS: "8000",
      AI_FALLBACK_DEADLINE_MS: "15000",
      AI_RATE_LIMIT_MAX: "200",
    });
    const up = await waitForServer();
    assert.equal(up, true, "server did not start");
  });

  after(() => {
    if (server) server.kill();
    if (mock) mock.close();
  });

  test("a dead primary endpoint falls back to the working one", async () => {
    const { status, data } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    assert.equal(status, 200, `expected the fallback to answer: ${data.error}`);
    assert.ok(data.explanation.includes("answered by the fallback"), data.explanation);
  });

  test("the models endpoint reports both endpoints", async () => {
    const { status, data } = await api("/api/ai/models");
    assert.equal(status, 200);
    assert.ok(data.provider, "expected the primary provider host");
    assert.ok(data.fallback, "expected a fallback provider host");
    assert.notEqual(data.provider, data.fallback);
  });

  test("the dead endpoint is skipped on later requests", async () => {
    // The primary host is a dead port, so it should be marked unreachable and
    // skipped entirely instead of paying the timeout on every request.
    const { status, data } = await api("/api/ai/models");
    assert.equal(status, 200);
    assert.ok(
      Array.isArray(data.unreachable) && data.unreachable.length > 0,
      "expected the dead endpoint to be marked unreachable"
    );

    const started = Date.now();
    const { status: s2 } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    const elapsed = Date.now() - started;
    assert.equal(s2, 200);
    assert.ok(elapsed < 3000, `took ${elapsed}ms — the dead endpoint was retried`);
  });
});

// ── The key does not belong to the endpoint ──────────────────────────────────

describe("invalid API key detection", () => {
  let mock;
  let server;

  before(async () => {
    // Answers /models with the provider's own "invalid key" error.
    mock = createServer((req, res) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            error: {
              code: 400,
              message: "Please pass a valid API key",
              status: "INVALID_ARGUMENT",
            },
          },
        ])
      );
    });
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const port = mock.address().port;

    server = startServer({
      AI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      AI_FALLBACK_BASE_URL: "none",
      AI_TIMEOUT_MS: "2000",
      AI_DEADLINE_MS: "6000",
    });
    const up = await waitForServer();
    assert.equal(up, true, "server did not start");
  });

  after(() => {
    if (server) server.kill();
    if (mock) mock.close();
  });

  test("the provider's own explanation is captured", async () => {
    const { status, data } = await api("/api/ai/models");
    assert.equal(status, 200);
    const entry = (data.status || []).find((s) => s.reason === "invalid-api-key");
    assert.ok(entry, `expected an invalid-api-key status, got ${JSON.stringify(data.status)}`);
    assert.match(entry.detail, /valid API key/i);
  });

  test("the error names the key problem", async () => {
    const { status, data } = await postJson("/api/ai/explain", {
      repo: REPO,
      path: "a.js",
      code: "const a = 1;",
    });
    assert.ok(status >= 400);
    assert.match(data.error, /API key/i, data.error);
  });
});
