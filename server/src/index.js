import "dotenv/config";
import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import githubRouter from "./routes/github.js";
import aiRouter from "./routes/ai.js";
import debugRouter from "./routes/debug.js";
import { getAvailableModels, providerHost } from "./ai/provider.js";

const app = express();
const PORT = process.env.PORT || 8787;

// ── Middleware ───────────────────────────────────────────────────────────────

// CORS — allow the Vite dev server on port 5173 (and any localhost for dev)
app.use(cors({
  origin: "*"
}));

// Body parsing with a 1 MB limit
app.use(express.json({ limit: "1mb" }));

// Rate limiting on AI routes — 20 requests per minute per IP by default.
// Raise with AI_RATE_LIMIT_MAX when a higher volume is expected.
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.AI_RATE_LIMIT_MAX) || 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many AI requests. Please wait a moment and try again." },
});

// ── Routes ───────────────────────────────────────────────────────────────────

app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.use("/api/github", githubRouter);
app.use("/api/ai", aiLimiter, aiRouter);
app.use("/api/ai", aiLimiter, debugRouter);

// 404 handler
app.use((_req, res) => res.status(404).json({ error: "Endpoint not found." }));

// Global error handler
app.use((err, _req, res, _next) => {
  console.error("Unhandled error:", err);
  res.status(500).json({ error: "Internal server error." });
});

// ── Start ────────────────────────────────────────────────────────────────────

// On a serverless platform the runtime imports this file and uses the
// exported app as the request handler — it must not open a port. Locally we
// do want a listener, so start one only when this file is run directly.
export default app;

const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

if (!isServerless) {
  app.listen(PORT, () => {
    const chain = getAvailableModels();
    console.log(`✅ CodeTutor server running at http://localhost:${PORT}`);
    console.log(`   Models (in order): ${chain.join(" → ")}`);
    console.log(`   AI endpoint: ${providerHost()}`);
    if (!process.env.AI_API_KEY) {
      console.warn("   ⚠️  AI_API_KEY is not set — AI requests will fail.");
    }
  });
}
