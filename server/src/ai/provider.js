import OpenAI from "openai";

// ── Configuration ────────────────────────────────────────────────────────────
// We try a list of models in order. The first one that answers wins. If a
// model fails with a *transient* error (rate limit, high demand, network
// blip, timeout…) we move on to the next one automatically instead of
// failing the whole request.
//
// The chain is walked top-down, so the fastest and most available models are
// listed first — that keeps the common case down to a single request.
//
// Override the order with the AI_MODELS env var (comma-separated).
// Leave AI_MODELS unset to use the defaults below.
const DEFAULT_MODELS = [
  "gemini-3.5-flash-lite",     // fastest + highest availability
  "gemini-flash-lite-latest",  // alias of the current lite model
  "gemini-3.5-flash",          // more capable, slower to answer
  "gemini-flash-latest",       // alias of the current flash model
  "gemini-3.8-flash",          // newest flash
];

// A single attempt against a single model.
const DEFAULT_TIMEOUT_MS = 25_000;
// Total budget for the whole chain — keeps us inside the serverless
// function cap instead of letting the request hang until the platform kills it.
const DEFAULT_DEADLINE_MS = 50_000;
// Extra attempts per model, for transient failures only.
const DEFAULT_MAX_RETRIES = 1;
// Output token budget per request.
const DEFAULT_MAX_TOKENS = 4096;
// Backoff between attempts on the same model.
const RETRY_BASE_DELAY_MS = 400;
const RETRY_MAX_DELAY_MS = 2_000;
// How long to probe a provider that is already known to be failing.
const PROBE_TIMEOUT_MS = 5_000;

function envInt(name, fallback, { allowZero = false } = {}) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  if (n === 0 && !allowZero) return fallback;
  return n > 0 ? n : fallback;
}

export function getModelChain() {
  const seen = new Set();
  const out = [];

  // Prepend AI_MODEL for back-compat, then append the (overrideable)
  // AI_MODELS list, then the built-in defaults. Preserve order; de-dupe by
  // exact name.
  const raw = [];
  if (process.env.AI_MODEL && process.env.AI_MODEL.trim()) {
    raw.push(process.env.AI_MODEL.trim());
  }
  if (process.env.AI_MODELS && process.env.AI_MODELS.trim()) {
    raw.push(
      ...process.env.AI_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    );
  }
  raw.push(...DEFAULT_MODELS);

  for (const m of raw) {
    if (!seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  }
  return out;
}

// ── Error classification ─────────────────────────────────────────────────────
// IMPORTANT: the OpenAI SDK raises APIConnectionTimeoutError with the message
// "Request timed out." — the literal word "timeout" does NOT appear in that
// string, so a naive `message.includes("timeout")` test misses it and the
// fallback chain is abandoned on the very first slow model. We therefore
// classify by error *type* first and only fall back to message matching.

function errStatus(err) {
  return err?.status ?? err?.statusCode ?? err?.response?.status ?? null;
}

function errMessage(err) {
  return String(err?.message || err || "").toLowerCase();
}

function isTimeoutError(err) {
  if (
    typeof OpenAI.APIConnectionTimeoutError === "function" &&
    err instanceof OpenAI.APIConnectionTimeoutError
  ) {
    return true;
  }
  const name = err?.name || "";
  if (
    name === "APIConnectionTimeoutError" ||
    name === "TimeoutError" ||
    name === "AbortError"
  ) {
    return true;
  }
  const code = err?.code;
  if (
    ["ETIMEDOUT", "ESOCKETTIMEDOUT", "ECONNABORTED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(code)
  ) {
    return true;
  }
  // "Request timed out." / "timed out" / "timeout" / an aborted request.
  return /timed\s*out|timedout|timeout|abort/.test(errMessage(err));
}

function isNetworkError(err) {
  if (typeof OpenAI.APIConnectionError === "function" && err instanceof OpenAI.APIConnectionError) {
    return true;
  }
  const code = err?.code;
  if (
    ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH"].includes(code)
  ) {
    return true;
  }
  return /econnreset|econnrefused|enotfound|eai_again|socket hang up|network error|fetch failed/.test(errMessage(err));
}

function isAuthError(err) {
  const status = errStatus(err);
  if (status === 401 || status === 403) return true;
  const name = err?.name || "";
  if (name === "AuthenticationError" || name === "PermissionDeniedError") return true;
  return /invalid api key|incorrect api key|api key not valid|permission denied|unauthorized|forbidden/.test(errMessage(err));
}

// A deliberate abort by the caller must never be retried.
function isUserAbort(err) {
  return (
    (typeof OpenAI.APIUserAbortError === "function" && err instanceof OpenAI.APIUserAbortError) ||
    err?.name === "APIUserAbortError"
  );
}

// Errors that should trigger a fallback to the next model in the chain.
export function isRetryable(err) {
  if (isUserAbort(err)) return false;
  if (isAuthError(err)) return false;

  const status = errStatus(err);
  // 404 model not found / retired, 408 timeout, 429 rate limited,
  // 5xx server-side problems — all worth trying the next model for.
  if ([404, 408, 429, 500, 502, 503, 504].includes(status)) return true;

  if (isTimeoutError(err)) return true;
  if (isNetworkError(err)) return true;

  const msg = errMessage(err);
  if (err?.__malformed) return true; // truncated/invalid JSON — try again
  return (
    msg.includes("resource_exhausted") ||
    msg.includes("unavailable") ||
    msg.includes("overloaded") ||
    msg.includes("high demand") ||
    msg.includes("model not found") ||
    msg.includes("is not found") ||
    msg.includes("no longer available") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("capacity") ||
    msg.includes("try again later") ||
    msg.includes("empty response")
  );
}

// A provider-level problem we must surface with an actionable message.
export function describeError(err) {
  if (isAuthError(err)) {
    return `The AI provider rejected the API key (401/403) at ${providerHost()}. Check the AI_API_KEY environment variable.`;
  }
  const status = errStatus(err);
  if (status === 429) {
    return `The AI provider is rate limiting requests (429) at ${providerHost()}. Wait a moment and try again.`;
  }
  if (isTimeoutError(err)) {
    return `The AI provider at ${providerHost()} did not respond in time. The request was cancelled — try again, or check that AI_BASE_URL points at a reachable endpoint.`;
  }
  if (isNetworkError(err)) {
    return `Could not reach the AI provider at ${providerHost()} (network error). Check the server's outbound connectivity and AI_BASE_URL.`;
  }
  if (status === 404) {
    return `The configured AI model was not found (404) at ${providerHost()}. Check the AI_MODELS environment variable.`;
  }
  return null;
}

// The host of the configured provider — safe to show (no credentials), and
// essential when a misconfigured AI_BASE_URL is the cause of a failure.
export function providerHost() {
  const base = process.env.AI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai";
  try {
    return new URL(base).host;
  } catch {
    return "(invalid AI_BASE_URL)";
  }
}

function makeClient(timeoutMs) {
  return new OpenAI({
    apiKey: process.env.AI_API_KEY,
    baseURL:
      process.env.AI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai",
    timeout: timeoutMs,
    // We run our own retry/backoff so that every attempt stays inside the
    // overall deadline. The SDK's default (2 extra retries, exponential
    // backoff) silently triples the wall-clock time of a failing request.
    maxRetries: 0,
  });
}

// ── Model cooldown ──────────────────────────────────────────────────────────
// A model that just failed is very likely to fail again: a 404 means the
// model does not exist for this endpoint, and a 429/503 means the provider
// is busy. Remembering that for a while stops a warm server from re-probing
// a known-bad model on every request, which is what makes the first request
// of a cold instance so slow.
//
// The cache lives in the process only — it never survives a restart, and a
// stale entry can only ever cost one skipped attempt.
const COOLDOWN_NOT_FOUND_MS = 60 * 60 * 1000; // an hour
const COOLDOWN_TRANSIENT_MS = 60 * 1000; // a minute
const modelCooldown = new Map(); // model -> { until, reason }

function cooldownModel(model, reason) {
  const ms =
    reason === "not-found" ? COOLDOWN_NOT_FOUND_MS : COOLDOWN_TRANSIENT_MS;
  modelCooldown.set(model, { until: Date.now() + ms, reason });
}

function isCoolingDown(model) {
  const entry = modelCooldown.get(model);
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    modelCooldown.delete(model);
    return false;
  }
  return true;
}

// Forget everything we know about a model — used when a request would
// otherwise have nothing left to try.
function clearCooldowns() {
  modelCooldown.clear();
}

// The last model that actually answered. When the provider is in a bad state
// we probe this one first — it is the model most likely to come back.
let lastSuccessfulModel = null;

function noteSuccess(model) {
  lastSuccessfulModel = model;
}

// Exposed for diagnostics and tests.
export function getModelCooldowns() {
  return [...modelCooldown.entries()].map(([model, e]) => ({
    model,
    reason: e.reason,
    until: e.until,
  }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── JSON parsing ─────────────────────────────────────────────────────────────
// Models wrap JSON in markdown fences, add prose around it, or emit trailing
// commas. Pull out the first balanced JSON object instead of giving up.
export function parseJsonLoose(text) {
  let t = String(text ?? "").trim();

  // Strip a leading ```json fence and a trailing ``` fence.
  t = t.replace(/^```(?:json|JSON)?\s*/i, "").replace(/```\s*$/i, "").trim();

  try {
    return JSON.parse(t);
  } catch {
    /* fall through to brace scanning */
  }

  const start = t.indexOf("{");
  if (start !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < t.length; i++) {
      const c = t[i];
      if (escaped) { escaped = false; continue; }
      if (c === "\\") { escaped = true; continue; }
      if (c === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(t.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }

  const err = new Error("The AI model did not return valid JSON.");
  err.__malformed = true;
  throw err;
}

// ── Public API ───────────────────────────────────────────────────────────────
// `chat()` tries each model in the chain until one succeeds.
// Returns { data, model } on success, where `model` is the name of the model
// that actually answered.
export async function chat(
  messages,
  { json = false, maxTokens, temperature } = {}
) {
  const chain = getModelChain();
  const deadline = Date.now() + envInt("AI_DEADLINE_MS", DEFAULT_DEADLINE_MS);
  const perAttempt = envInt("AI_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
  const maxRetries = envInt("AI_MAX_RETRIES", DEFAULT_MAX_RETRIES, { allowZero: true });
  const tokenBudget = maxTokens || envInt("AI_MAX_TOKENS", DEFAULT_MAX_TOKENS);

  if (json) {
    const last = messages[messages.length - 1];
    messages = [
      ...messages.slice(0, -1),
      {
        ...last,
        content:
          last.content +
          "\n\nCRITICAL: You must respond with valid JSON only. No markdown fences, no backticks, no explanation. Just the raw JSON object starting with { and ending with }.",
      },
    ];
  }

  const attempts = [];
  let lastError;
  let deadlineHit = false;

  // Skip models that recently failed. If every model is on cooldown the
  // provider is clearly in a bad state, so probe just one of them briefly
  // instead of walking the whole chain and burning the whole deadline.
  const available = chain.filter((m) => !isCoolingDown(m));
  const probeOnly = available.length === 0;
  const models = probeOnly
    ? [lastSuccessfulModel && chain.includes(lastSuccessfulModel)
        ? lastSuccessfulModel
        : chain[0]]
    : available;
  if (probeOnly) clearCooldowns();

  for (const [modelIndex, model] of models.entries()) {
    let attempt = 0;
    let budget = tokenBudget;
    const modelsLeft = models.length - modelIndex;

    while (attempt <= maxRetries) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        deadlineHit = true;
        break;
      }

      // Never let a single attempt outlive the overall deadline. When other
      // models are still to be tried, cap the attempt further so one hung
      // model cannot consume the whole budget.
      let timeout = Math.max(1_000, Math.min(perAttempt, remaining));
      if (modelsLeft > 1) {
        timeout = Math.max(2_000, Math.min(timeout, Math.floor(remaining * 0.7)));
      }
      // Probe mode: the provider is already known to be in a bad state, so
      // check it quickly rather than spending the whole budget on it.
      if (probeOnly) {
        timeout = Math.max(1_000, Math.min(timeout, PROBE_TIMEOUT_MS));
      }
      const client = makeClient(timeout);

      try {
        const completion = await client.chat.completions.create({
          model,
          max_tokens: budget,
          messages,
          ...(typeof temperature === "number" ? { temperature } : {}),
        });

        const choice = completion.choices?.[0];
        const text = choice?.message?.content;

        if (!text || !String(text).trim()) {
          // The model used up its whole token budget without emitting any
          // content. Give it one bigger budget, then move on.
          if (choice?.finish_reason === "length" && attempt < maxRetries) {
            budget = Math.min(budget * 2, 32_768);
            attempt++;
            attempts.push({ model, status: "empty", message: "empty response (token budget exhausted)" });
            continue;
          }
          throw Object.assign(new Error("The AI model returned an empty response."), {
            __empty: true,
          });
        }

        noteSuccess(model);

        if (json) {
          try {
            return { data: parseJsonLoose(text), model };
          } catch (parseErr) {
            // Truncated JSON usually means the token budget ran out mid-object.
            // Give the model a bigger budget once before giving up.
            if (choice?.finish_reason === "length" && attempt < maxRetries) {
              budget = Math.min(budget * 2, 32_768);
              attempt++;
              attempts.push({
                model,
                status: "malformed",
                message: "response was truncated before valid JSON",
              });
              continue;
            }
            parseErr.__malformed = true;
            throw parseErr;
          }
        }
        return { data: text, model };
      } catch (err) {
        lastError = err;
        const status = errStatus(err);
        attempts.push({
          model,
          status: status || "—",
          message: err?.message || String(err),
        });

        // Remember why this model failed so the next request can skip it.
        if (status === 404) cooldownModel(model, "not-found");
        else if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
          cooldownModel(model, "transient");
        } else if (isTimeoutError(err)) {
          cooldownModel(model, "transient");
        }

        if (!isRetryable(err)) {
          // Non-retryable (auth failure, malformed request, user abort…):
          // surface immediately.
          throw err;
        }

        // A timeout has already cost a full attempt's worth of the budget,
        // and a model that is hanging is unlikely to answer on a second
        // try. Move straight on to the next model instead.
        if (isTimeoutError(err)) {
          console.warn(
            `[ai] model "${model}" timed out, trying next…`
          );
          break; // → next model
        }

        // Transient failure: retry the same model a couple of times, then
        // fall through to the next model in the chain.
        if (attempt < maxRetries && Date.now() < deadline) {
          const delay = Math.min(
            RETRY_BASE_DELAY_MS * Math.pow(2, attempt),
            RETRY_MAX_DELAY_MS
          );
          console.warn(
            `[ai] model "${model}" failed (${status || err?.message || "error"}), retrying in ${delay}ms…`
          );
          await sleep(delay);
          attempt++;
          continue;
        }

        console.warn(
          `[ai] model "${model}" failed (${status || err?.message || "error"}), trying next…`
        );
        break; // → next model
      }
    }

    if (deadlineHit) break;
  }

  // Every model failed. Throw a single, helpful error that lists what was
  // tried and why.
  const summary = attempts.map((a) => `${a.model} (${a.status})`).join(", ");
  const skipped = chain.filter((m) => !models.includes(m));
  const skippedNote = skipped.length
    ? ` Skipped (recently failed): ${skipped.join(", ")}.`
    : "";
  const friendly = describeError(lastError);
  const err = new Error(
    probeOnly
      ? `The AI provider at ${providerHost()} is not responding right now — it failed on every model just before this request, so it was only probed briefly. Tried: ${summary}.${skippedNote} Last error: ${
          lastError?.message || "unknown"
        }`
      : deadlineHit
      ? `The AI request exceeded the ${Math.round(
          envInt("AI_DEADLINE_MS", DEFAULT_DEADLINE_MS) / 1000
        )}s time budget at ${providerHost()}. Tried: ${summary}.${skippedNote}`
      : `All AI models failed at ${providerHost()}. Tried: ${summary}.${skippedNote} Last error: ${
          lastError?.message || "unknown"
        }`
  );
  err.attempts = attempts;
  err.lastError = lastError;
  err.friendly = friendly;
  throw err;
}

// Re-export for clients that want to show the configured chain in their UI.
export function getAvailableModels() {
  return getModelChain();
}
