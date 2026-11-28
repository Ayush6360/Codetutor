# 🧠 CodeTutor

> **Understand code, not just run it.**

CodeTutor is an AI-powered web app that helps students genuinely understand code — not just copy-paste it. Paste any public GitHub repository URL, pick a file, and instantly get:

- 📖 **Line-by-line explanations** in plain English
- 📝 **Study notes** formatted for revision
- 🧪 **Interactive quizzes** that test real understanding, with scored results and per-question feedback
- 🐛 **AI debugging** that finds the root cause of an error and hands you the fix

---

## ✨ Features

- 🔍 Browse any public GitHub repo's file tree
- 🤖 AI explains every line in beginner-friendly language
- 📋 Auto-generated Markdown study notes
- 🎯 5-question multiple choice quiz per file
- 💾 Quiz scores saved locally with SQLite
- 🐛 AI debugger: root cause, error location, suggested fix, diff, one-click apply
- ⚡ Fast, clean single-page UI

## 🛠 Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React + Vite |
| Backend | Node.js + Express |
| Database | SQLite (sql.js) |
| AI | Gemini (via OpenAI-compatible endpoint) with automatic model fallback |

## 🐛 The Debugger

Open the **Debug** tab on any selected file and you get:

1. **Error input** — paste a stack trace, compiler error, runtime error, or a
   description of unexpected behaviour. There is also a *"Find bugs without an
   error message"* mode that asks the AI to inspect the file on its own.
2. **Structured analysis** — error summary, root cause, error location (file,
   line and enclosing function), suggested solution, why the fix works, and how
   to prevent the same class of error in future.
3. **Related-file context** — the debugger resolves the selected file's own
   relative imports and pulls a few of them into the prompt, so an error that
   actually lives in `services/api.js` is diagnosed in `services/api.js`. Only
   the handful of files that matter is sent — never the whole repository.
4. **Show Fix** — a line-level diff (green additions, red removals) between the
   original file and the corrected one.
5. **Apply Fix** — writes the corrected code into the CodeTutor workspace.
   **The GitHub repository is never modified.** Changes stay local to the
   session; you can **Revert** them at any time or **Download** the patched
   file.

The AI never executes repository code — files are analysed, not run.

## 🛟 Model fallback

The server walks a chain of free Gemini models. The first one that answers
wins; if a model returns a *transient* failure (rate limit, high demand,
network blip, timeout) the next one is tried automatically, with exponential
backoff between attempts. Defaults:

1. `gemini-3.5-flash-lite`
2. `gemini-flash-lite-latest`
3. `gemini-3.5-flash`
4. `gemini-flash-latest`
5. `gemini-3.8-flash`

Override via the `AI_MODELS` env var (comma-separated). Single `AI_MODEL` is
also supported for back-compat and is prepended to the chain. Each response
includes the name of the model that actually answered.

## ⏱ Timeouts

| Variable | Default | Meaning |
|---|---|---|
| `AI_TIMEOUT_MS` | `25000` | Budget for **one** call to **one** model |
| `AI_DEADLINE_MS` | `50000` | Budget for the **whole** request (all models + retries) |
| `AI_MAX_RETRIES` | `1` | Extra attempts per model, for transient failures only |
| `AI_MAX_TOKENS` | `4096` | Output token budget per request |

The two budgets are separate on purpose: `AI_TIMEOUT_MS` stops one slow model
from consuming the request, and `AI_DEADLINE_MS` keeps the total inside the
serverless function cap. A request that exhausts the deadline returns a clear
message naming the models that were tried — never a bare "Request timed out".

### Endpoint discovery and fallback

Two safeguards keep a misconfigured provider from taking the app down:

- **Model discovery.** The server asks the endpoint which models it actually
  serves (`GET {AI_BASE_URL}/models`) and drops any configured model the
  endpoint does not have — so `AI_MODEL=claude-opus-4-8` against a Google
  endpoint is skipped rather than timing out. The list is cached for 10
  minutes.
- **Endpoint fallback.** If the configured endpoint cannot be reached at all,
  the request is retried against `AI_FALLBACK_BASE_URL` (Google by default).
  An unreachable host is marked for 30 minutes and skipped entirely on later
  requests, so only the first request pays for discovering it is down.

| Variable | Default | Meaning |
|---|---|---|
| `AI_FALLBACK_BASE_URL` | Google's endpoint | Used when the primary cannot be reached. `none` disables it. |
| `AI_FALLBACK_DEADLINE_MS` | `25000` | Budget for the fallback endpoint |
| `AI_UNDISCOVERED_DEADLINE_MS` | `8000` | Budget for an endpoint that could not list its models |

## 🚀 Deployment

CodeTutor runs as **two services**, both auto-deployed from pushes to `main`:

| Piece | Platform | URL |
|---|---|---|
| Frontend (static) | Vercel | https://codetutor-jet.vercel.app |
| Backend (Express API) | Render | https://codetutor-xjx5.onrender.com |

The client is built with `VITE_API_BASE` pointing at the Render backend, so the
frontend and the API are separate deployments. `vercel.json` at the repo root
still carries a Vercel function build for the backend, but the live API is the
one on Render.

Both services redeploy automatically on every push to `main` — Vercel in about
40 seconds, Render in about 80 (with a brief 502 window while it restarts).
There is no manual deploy step.

### Environment variables

Set these on **Render** for the backend (and mirror `VITE_API_BASE` on
**Vercel** for the frontend):

| Name | Where | Value |
|---|---|---|
| `AI_API_KEY` | Render | Your Google Gemini API key |
| `AI_BASE_URL` | Render | `https://generativelanguage.googleapis.com/v1beta/openai` |
| `AI_MODEL` (optional) | Render | `gemini-3.5-flash-lite` |
| `AI_MODELS` (optional) | Render | Comma-separated override of the fallback chain |
| `AI_TIMEOUT_MS` (optional) | Render | `25000` |
| `AI_DEADLINE_MS` (optional) | Render | `50000` |
| `AI_MAX_RETRIES` (optional) | Render | `1` |
| `AI_RATE_LIMIT_MAX` (optional) | Render | `20` |
| `GITHUB_TOKEN` (optional) | Render | Personal access token to raise GitHub rate limits |
| `VITE_API_BASE` | Vercel | `https://codetutor-xjx5.onrender.com/api` |

**Important:** the AI provider must be reachable from the server. If
`AI_BASE_URL` points at a host that does not answer, every AI feature fails
with a timeout. `GET /api/ai/models` returns the configured provider host and
the models currently on cooldown, so the live configuration can be checked
without any credentials.

**Important:** Vercel serverless functions cap at 60s on Pro and 10s on Hobby.
If you move the backend to Vercel, set `AI_TIMEOUT_MS=4000` and
`AI_DEADLINE_MS=9000` on Hobby so a single model attempt cannot blow the
budget.

## 🧪 Run locally

In one terminal:

```bash
cd server
npm install
npm run dev
```

In another:

```bash
cd client
npm install
npm run dev
```

Then open `http://localhost:5173`. The Vite dev server proxies `/api/*` to the Express backend on port 8787.

## 🧪 Tests

```bash
cd server
npm test
```

The suite covers the provider's error classification (including the timeout
regression), prompt trimming, import resolution, the diff utility, the GitHub
routes, and the debug endpoint — including provider-failure handling. Tests
that need the AI provider are skipped automatically when `AI_API_KEY` is not
set.

## 🚀 Live Demo

https://codetutor-jet.vercel.app/

## 📄 License

MIT
