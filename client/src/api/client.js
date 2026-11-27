// All API calls go through the Vite proxy → Express backend.
// The frontend never talks to GitHub or the AI provider directly.

const BASE = import.meta.env.VITE_API_BASE
  ? import.meta.env.VITE_API_BASE + "/api"
  : "/api";

// The backend caps a whole AI request at AI_DEADLINE_MS (50s by default), so
// the client waits a little longer before giving up on its own — that way the
// server's own (clearer) error message is the one the user sees.
const DEFAULT_TIMEOUT_MS = 90_000;

async function apiFetch(url, options = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetch(BASE + url, { ...rest, signal: controller.signal });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === "AbortError") {
      throw new Error(
        "The request timed out. The AI provider did not respond in time — please try again."
      );
    }
    throw new Error("Could not reach the server. Check your connection and try again.");
  }
  clearTimeout(timer);

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`The server returned an unexpected response (${res.status}).`);
  }

  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ── GitHub ───────────────────────────────────────────────────────────────────

export function fetchRepoFiles(repo) {
  return apiFetch(`/github/files?repo=${encodeURIComponent(repo)}`);
}

export function fetchFileContent(repo, path) {
  return apiFetch(
    `/github/file?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}`
  );
}

// ── AI ───────────────────────────────────────────────────────────────────────

export function explainCode(repo, path, code) {
  return apiFetch("/ai/explain", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo, path, code }),
  });
}

export function generateNotes(repo, path, code) {
  return apiFetch("/ai/notes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo, path, code }),
  });
}

export function generateQuiz(path, code) {
  return apiFetch("/ai/quiz", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, code }),
  });
}

// ── Debug ───────────────────────────────────────────────────────────────────

export function debugCode({ repo, path, code, error }) {
  return apiFetch("/ai/debug", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo, path, code, error }),
  });
}

export function saveQuizResult(repo, path, score, total) {
  return apiFetch("/ai/quiz/result", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo, path, score, total }),
  });
}
