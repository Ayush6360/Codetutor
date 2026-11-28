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

// Google's OpenAI-compatible endpoint. Used as the default, and as the
// fallback when the configured endpoint turns out to be unreachable.
const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

// A single attempt against a single model.
const DEFAULT_TIMEOUT_MS = 25_000;
// Total budget for the whole chain — keeps us inside the serverless
// function cap instead of letting the request hang until the platform kills it.
const DEFAULT_DEADLINE_MS = 50_000;
// Budget for the fallback endpoint, once the primary has failed.
const DEFAULT_FALLBACK_DEADLINE_MS = 25_000;
// Budget for an endpoint that could not even list its models — it is either
// unreachable or not a chat endpoint, so it is abandoned quickly.
const DEFAULT_UNDISCOVERED_DEADLINE_MS = 8_000;
// Extra attempts per model, for transient failures only.
const DEFAULT_MAX_RETRIES = 1;
// Output token budget per request.
const DEFAULT_MAX_TOKENS = 4096;
// Backoff between attempts on the same model.
const RETRY_BASE_DELAY_MS = 400;
const RETRY_MAX_DELAY_MS = 2_000;
// How long to probe a provider that is already known to be failing.
const PROBE_TIMEOUT_MS = 5_000;
// How long to wait for the provider's model list.
const MODEL_LIST_TIMEOUT_MS = 5_000;
// How long a model list stays valid.
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;
// How long we remember that the model list could not be fetched.
const MODEL_LIST_FAILURE_TTL_MS = 5 * 60 * 1000;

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

// ── Endpoints ────────────────────────────────────────────────────────────────

function normalizeBaseUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

export function primaryBaseUrl() {
  return normalizeBaseUrl(process.env.AI_BASE_URL || DEFAULT_BASE_URL);
}

// The endpoint to try when the primary one is unreachable. Defaults to
// Google's endpoint, because a misconfigured relay is the single most common
// reason for every model to time out. Set AI_FALLBACK_BASE_URL=none to
// disable it.
export function fallbackBaseUrl() {
  const raw = process.env.AI_FALLBACK_BASE_URL;
  if (raw !== undefined) {
    const value = raw.trim();
    if (!value || value.toLowerCase() === "none" || value.toLowerCase() === "off") {
      return null;
    }
    return normalizeBaseUrl(value);
  }
  const primary = primaryBaseUrl();
  return primary === DEFAULT_BASE_URL ? null : DEFAULT_BASE_URL;
}

export function providerHost(baseUrl) {
  try {
    return new URL(baseUrl || primaryBaseUrl()).host;
  } catch {
    return "(invalid base URL)";
  }
}

// ── Model discovery ──────────────────────────────────────────────────────────
// The configured chain may name models the endpoint does not serve — e.g.
// AI_MODEL=claude-opus-4-8 against a Google endpoint. Asking the endpoint
// which models it actually has lets us drop those instead of discovering it
// the slow way, one timeout at a time.
const modelListCache = new Map(); // baseUrl -> { ids: Set|null, at: number }

// ── Endpoint cooldown ────────────────────────────────────────────────────────
// A model can be busy while a host can be *gone*. When the provider will not
// even list its models, the host itself is unreachable — and an unreachable
// host does not come back in a minute. Cooling the endpoint down means later
// requests skip it entirely instead of paying the timeout again.
const ENDPOINT_COOLDOWN_MS = 30 * 60 * 1000;
const endpointCooldown = new Map(); // baseUrl -> { until, reason }

// Why an endpoint is unusable, learned from the model-list probe. The SDK
// hides the provider's error body, but this request is ours, so we can read
// it — and "Please pass a valid API key" is the single most useful thing to
// know when the key and the endpoint do not belong together.
const endpointStatus = new Map(); // baseUrl -> { reason, detail }

export function getEndpointStatus() {
  return [...endpointStatus.entries()].map(([baseUrl, s]) => ({
    provider: providerHost(baseUrl),
    reason: s.reason,
    detail: s.detail,
  }));
}

// The provider's own words about what went wrong, if it said anything.
// The most specific explanation wins: "Please pass a valid API key" is far
// more useful than "the operation was aborted".
function endpointDetail() {
  const entries = [...endpointStatus.values()];
  const specific = entries.find((s) => s.reason === "invalid-api-key");
  if (specific?.detail) return specific.detail;
  for (const s of entries) {
    if (s.detail) return s.detail;
  }
  return "";
}

function noteEndpointStatus(baseUrl, reason, detail) {
  endpointStatus.set(baseUrl, { reason, detail });
  endpointCooldown.set(baseUrl, { until: Date.now() + ENDPOINT_COOLDOWN_MS, reason });
}

function cooldownEndpoint(baseUrl, reason) {
  endpointCooldown.set(baseUrl, { until: Date.now() + ENDPOINT_COOLDOWN_MS, reason });
}

export function isEndpointCoolingDown(baseUrl) {
  const entry = endpointCooldown.get(baseUrl);
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    endpointCooldown.delete(baseUrl);
    return false;
  }
  return true;
}

export function getEndpointCooldowns() {
  return [...endpointCooldown.entries()].map(([baseUrl, e]) => ({
    provider: providerHost(baseUrl),
    reason: e.reason,
    until: e.until,
  }));
}

async function fetchModelIds(baseUrl) {
  // A host we already know to be unreachable is not worth probing again.
  if (isEndpointCoolingDown(baseUrl)) return null;

  const cached = modelListCache.get(baseUrl);
  if (cached) {
    const ttl = cached.ids ? MODEL_LIST_TTL_MS : MODEL_LIST_FAILURE_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.ids;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_LIST_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${process.env.AI_API_KEY}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      // Read the body ourselves: this is where the provider explains itself.
      const text = await res.text().catch(() => "");
      const detail = extractErrorDetail(text);
      if (/api\s*key|invalid\s*key|permission|unauthorized|forbidden/i.test(detail)) {
        noteEndpointStatus(baseUrl, "invalid-api-key", detail);
      } else if (res.status === 404 || res.status === 405) {
        // The endpoint simply does not implement /models — not a fault.
        noteEndpointStatus(baseUrl, "no-model-list", `HTTP ${res.status}`);
      } else {
        noteEndpointStatus(baseUrl, "error", detail || `HTTP ${res.status}`);
      }
      throw new Error(`model list returned ${res.status}`);
    }
    const data = await res.json();
    const ids = new Set(
      (data?.data || [])
        .map((m) => String(m.id || "").replace(/^models\//, ""))
        .filter(Boolean)
    );
    if (!ids.size) throw new Error("model list was empty");
    modelListCache.set(baseUrl, { ids, at: Date.now() });
    return ids;
  } catch (err) {
    // Remember the failure too, so a dead provider is not re-probed for a
    // model list on every single request.
    modelListCache.set(baseUrl, { ids: null, at: Date.now() });
    // A connection-level failure means the host itself is unreachable.
    if (isNetworkError(err) || isTimeoutError(err)) {
      noteEndpointStatus(baseUrl, "unreachable", err?.message || "connection failed");
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Pull the human-readable message out of a provider error body. The body is
// sometimes a JSON array, sometimes an object, sometimes plain text.
export function extractErrorDetail(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    const message =
      entry?.error?.message || entry?.message || entry?.detail || entry?.error;
    if (typeof message === "string") return message;
    if (message && typeof message === "object") return JSON.stringify(message);
    return raw.slice(0, 300);
  } catch {
    return raw.slice(0, 300);
  }
}

// Models that are not general chat models — they cannot answer a prompt.
const NON_CHAT_MODEL =
  /(embedding|tts|transcribe|live|realtime|robotics|clip|lyria|aegis|aqa|genie|deep-research|antigravity|omni|nano-banana|image)/i;

function isChatModel(id) {
  return !NON_CHAT_MODEL.test(id);
}

// Prefer fast "flash" models, then the stable ones, then the previews.
function compareModelPreference(a, b) {
  const score = (m) => {
    let s = 0;
    if (/flash/i.test(m)) s -= 2;
    if (/latest/i.test(m)) s -= 1;
    if (/pro/i.test(m)) s += 1;
    if (/preview/i.test(m)) s += 3;
    return s;
  };
  return score(a) - score(b) || a.localeCompare(b);
}

// The chain actually used against a given endpoint: the configured models,
// minus any the endpoint does not serve. If the endpoint serves none of them,
// a chain is built from what it does serve.
//
// `discovered` is false when the endpoint could not be asked for its model
// list — it may be unreachable, or it may simply not implement /models. In
// that case the caller treats the endpoint with suspicion and gives it a
// much shorter budget.
export async function resolveModelChain(baseUrl) {
  const { chain } = await resolveChainInfo(baseUrl);
  return chain;
}

async function resolveChainInfo(baseUrl) {
  const configured = getModelChain();
  const ids = await fetchModelIds(baseUrl);
  if (!ids || !ids.size) return { chain: configured, discovered: false };

  const supported = configured.filter((m) => ids.has(m));
  if (supported.length) return { chain: supported, discovered: true };

  const derived = [...ids].filter(isChatModel).sort(compareModelPreference);
  return {
    chain: derived.length ? derived : configured,
    discovered: true,
  };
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
export function describeError(err, baseUrl) {
  const host = providerHost(baseUrl);
  const known = endpointStatus.get(baseUrl);

  if (known?.reason === "invalid-api-key") {
    return `The API key was rejected by ${host} (${known.detail}). AI_API_KEY must be a key for AI_BASE_URL — a key for one provider is not valid for another.`;
  }
  if (isAuthError(err)) {
    return `The AI provider at ${host} rejected the API key (401/403). Check the AI_API_KEY environment variable.`;
  }
  const status = errStatus(err);
  if (status === 429) {
    return `The AI provider at ${host} is rate limiting requests (429). Wait a moment and try again.`;
  }
  if (isTimeoutError(err)) {
    return `The AI provider at ${host} did not respond in time. The request was cancelled — try again, or check that AI_BASE_URL points at a reachable endpoint.`;
  }
  if (isNetworkError(err)) {
    return `Could not reach the AI provider at ${host} (network error). Check the server's outbound connectivity and AI_BASE_URL.`;
  }
  if (status === 404) {
    return `The configured AI model was not found (404) at ${host}. Check the AI_MODELS environment variable.`;
  }
  if (status === 400) {
    return `The AI provider at ${host} rejected the request (400). If the API key is not valid for this endpoint, the provider answers "Please pass a valid API key" — check that AI_API_KEY belongs to AI_BASE_URL.`;
  }
  return null;
}

function makeClient(timeoutMs, baseUrl) {
  return new OpenAI({
    apiKey: process.env.AI_API_KEY,
    baseURL: baseUrl,
    timeout: timeoutMs,
    // We run our own retry/backoff so that every attempt stays inside the
    // overall deadline. The SDK's default (2 extra retries, exponential
    // backoff) silently triples the wall-clock time of a failing request.
    maxRetries: 0,
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
const modelCooldown = new Map(); // "baseUrl|model" -> { until, reason }

function cooldownKey(baseUrl, model) {
  return `${baseUrl}|${model}`;
}

function cooldownModel(baseUrl, model, reason) {
  const ms =
    reason === "not-found" ? COOLDOWN_NOT_FOUND_MS : COOLDOWN_TRANSIENT_MS;
  modelCooldown.set(cooldownKey(baseUrl, model), { until: Date.now() + ms, reason });
}

function isCoolingDown(baseUrl, model) {
  const entry = modelCooldown.get(cooldownKey(baseUrl, model));
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    modelCooldown.delete(cooldownKey(baseUrl, model));
    return false;
  }
  return true;
}

// Forget everything we know about a model — used when a request would
// otherwise have nothing left to try.
function clearCooldowns(baseUrl) {
  for (const key of [...modelCooldown.keys()]) {
    if (key.startsWith(`${baseUrl}|`)) modelCooldown.delete(key);
  }
}

// Exposed for diagnostics and tests.
export function getModelCooldowns(baseUrl) {
  return [...modelCooldown.entries()]
    .filter(([key]) => !baseUrl || key.startsWith(`${baseUrl}|`))
    .map(([key, e]) => ({
      model: key.split("|").slice(1).join("|"),
      reason: e.reason,
      until: e.until,
    }));
}

// The last model that actually answered, per endpoint. When the provider is
// in a bad state we probe this one first — it is the model most likely to
// come back.
const lastSuccess = new Map(); // baseUrl -> model

function noteSuccess(baseUrl, model) {
  lastSuccess.set(baseUrl, model);
}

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

// ── Running one chain against one endpoint ───────────────────────────────────

async function runChain(baseUrl, messages, options) {
  const { json, maxTokens, temperature, deadlineMs } = options;
  const perAttempt = envInt("AI_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
  const maxRetries = envInt("AI_MAX_RETRIES", DEFAULT_MAX_RETRIES, { allowZero: true });
  const tokenBudget = maxTokens || envInt("AI_MAX_TOKENS", DEFAULT_MAX_TOKENS);

  const attempts = [];
  let lastError;
  let deadlineHit = false;

  // Ask the endpoint which models it serves and drop the ones it does not.
  // This happens before the clock starts: it has its own short timeout, and
  // it is cached, so it must not eat into the request's own budget.
  const { chain, discovered } = await resolveChainInfo(baseUrl);

  // An endpoint that could not even list its models is either unreachable or
  // not a chat endpoint at all. Give it a much shorter budget than a
  // well-behaved one, so a dead relay is abandoned quickly instead of
  // consuming the whole request.
  const budget = discovered
    ? deadlineMs
    : Math.min(deadlineMs, envInt("AI_UNDISCOVERED_DEADLINE_MS", DEFAULT_UNDISCOVERED_DEADLINE_MS));

  const deadline = Date.now() + budget;

  // Skip models that recently failed. If every model is on cooldown the
  // provider is clearly in a bad state, so probe just one of them briefly
  // instead of walking the whole chain and burning the whole deadline.
  const available = chain.filter((m) => !isCoolingDown(baseUrl, m));
  const probeOnly = available.length === 0;
  const last = lastSuccess.get(baseUrl);
  const models = probeOnly
    ? [last && chain.includes(last) ? last : chain[0]]
    : available;
  if (probeOnly) clearCooldowns(baseUrl);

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

      // Never let a single attempt outlive the overall deadline, and never
      // give an attempt more than AI_TIMEOUT_MS. When other models are still
      // to be tried, cap the attempt further so one hung model cannot
      // consume the whole budget.
      const floor = Math.max(500, Math.min(1_000, perAttempt));
      let timeout = Math.max(floor, Math.min(perAttempt, remaining));
      if (modelsLeft > 1) {
        timeout = Math.max(floor, Math.min(timeout, Math.floor(remaining * 0.7)));
      }
      // Probe mode: the provider is already known to be in a bad state, so
      // check it quickly rather than spending the whole budget on it.
      if (probeOnly) {
        timeout = Math.max(1_000, Math.min(timeout, PROBE_TIMEOUT_MS));
      }
      const client = makeClient(timeout, baseUrl);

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

        noteSuccess(baseUrl, model);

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
        if (status === 404) cooldownModel(baseUrl, model, "not-found");
        else if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
          cooldownModel(baseUrl, model, "transient");
        } else if (isTimeoutError(err)) {
          cooldownModel(baseUrl, model, "transient");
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
          console.warn(`[ai] model "${model}" timed out at ${providerHost(baseUrl)}, trying next…`);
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
  const friendly = describeError(lastError, baseUrl);
  const err = new Error(
    probeOnly
      ? `The AI provider at ${providerHost(baseUrl)} is not responding right now — it failed on every model just before this request, so it was only probed briefly. Tried: ${summary}.${skippedNote} Last error: ${
          lastError?.message || "unknown"
        }`
      : deadlineHit
      ? `The AI request exceeded the ${Math.round(budget / 1000)}s time budget at ${providerHost(baseUrl)}. Tried: ${summary}.${skippedNote}`
      : `All AI models failed at ${providerHost(baseUrl)}. Tried: ${summary}.${skippedNote} Last error: ${
          lastError?.message || "unknown"
        }`
  );
  err.attempts = attempts;
  err.lastError = lastError;
  err.friendly = friendly;
  err.baseUrl = baseUrl;
  throw err;
}

// ── Public API ───────────────────────────────────────────────────────────────
// `chat()` tries the configured endpoint, then the fallback endpoint if the
// first one could not be reached at all.
// Returns { data, model } on success, where `model` is the name of the model
// that actually answered.
export async function chat(
  messages,
  { json = false, maxTokens, temperature } = {}
) {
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

  const primary = primaryBaseUrl();
  const fallback = fallbackBaseUrl();

  let primaryError;
  if (isEndpointCoolingDown(primary)) {
    // The host was unreachable recently — do not pay the timeout again.
    const known = endpointStatus.get(primary);
    primaryError = new Error(
      `The endpoint ${providerHost(primary)} was unusable recently and was skipped${
        known?.detail ? ` (${known.detail})` : ""
      }.`
    );
  } else {
    try {
      return await runChain(primary, messages, {
        json,
        maxTokens,
        temperature,
        deadlineMs: envInt("AI_DEADLINE_MS", DEFAULT_DEADLINE_MS),
      });
    } catch (err) {
      primaryError = err;
      if (isUserAbort(err)) throw err;
    }
  }

  if (!fallback) throw primaryError;

  // The fallback endpoint may be known-bad too (the same key is used for
  // both, so an invalid key fails on both). Trying it again would only
  // produce the same error.
  if (isEndpointCoolingDown(fallback)) {
    const known = endpointStatus.get(fallback);
    const err = new Error(
      `The AI provider failed. ${providerHost(primary)}: ${primaryError.message}. ${providerHost(fallback)}: ${
        known?.detail || "the endpoint is unusable"
      }.${
        known?.reason === "invalid-api-key"
          ? " AI_API_KEY must be a key for AI_BASE_URL."
          : ""
      }`
    );
    err.friendly =
      (known?.reason === "invalid-api-key"
        ? `The API key was rejected by ${providerHost(fallback)}. AI_API_KEY must be a key for AI_BASE_URL — a key for one provider is not valid for another.`
        : null) || describeError(primaryError, primary);
    throw err;
  }

  // The configured endpoint could not be reached (or could not answer).
  // Try the fallback before giving up — a dead relay should not take the
  // whole application down.
  console.warn(
    `[ai] endpoint ${providerHost(primary)} failed (${primaryError.message}); trying fallback ${providerHost(fallback)}`
  );

  try {
    return await runChain(fallback, messages, {
      json,
      maxTokens,
      temperature,
      deadlineMs: envInt(
        "AI_FALLBACK_DEADLINE_MS",
        DEFAULT_FALLBACK_DEADLINE_MS
      ),
    });
  } catch (fallbackError) {
    if (isUserAbort(fallbackError)) throw fallbackError;

    const err = new Error(
      `The AI provider failed. ${providerHost(primary)}: ${primaryError.message}. ${providerHost(fallback)}: ${fallbackError.message}.${
        endpointDetail() ? ` The provider said: ${endpointDetail()}.` : ""
      }`
    );
    err.attempts = [
      ...(primaryError.attempts || []),
      ...(fallbackError.attempts || []),
    ];
    err.friendly =
      describeError(fallbackError, fallback) ||
      describeError(primaryError, primary);
    err.primaryError = primaryError;
    err.fallbackError = fallbackError;
    throw err;
  }
}

// Re-export for clients that want to show the configured chain in their UI.
export function getAvailableModels() {
  return getModelChain();
}
