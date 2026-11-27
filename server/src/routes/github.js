import { Router } from "express";
import {
  CODE_EXTENSIONS,
  MAX_FILE_SIZE,
  parseRepo,
  getDefaultBranch,
  getTree,
  getRawFile,
} from "../utils/github.js";

const router = Router();

// GET /api/github/files?repo=owner/repo
router.get("/files", async (req, res) => {
  const parsed = parseRepo(req.query.repo);
  if (!parsed) {
    return res.status(400).json({ error: "Invalid repo. Use owner/repo or a full GitHub URL." });
  }
  const { owner, repo } = parsed;

  try {
    // 1. Get default branch
    const branch = await getDefaultBranch(owner, repo);

    // 2. Fetch full file tree
    const tree = await getTree(owner, repo, branch);

    // 3. Filter to code files under the size limit
    const files = tree
      .filter((item) => {
        if (item.type !== "blob") return false;
        const ext = item.path.split(".").pop().toLowerCase();
        if (!CODE_EXTENSIONS.has(ext)) return false;
        if (item.size && item.size > MAX_FILE_SIZE) return false;
        return true;
      })
      .map((item) => ({ path: item.path, size: item.size }));

    return res.json({ owner, repo, branch, files });
  } catch (err) {
    console.error("GitHub /files error:", err.message);
    if (err.status === 404) {
      return res.status(404).json({ error: "Repository not found or is private." });
    }
    if (err.status === 403) {
      return res.status(429).json({ error: "GitHub rate limit hit. Add a GITHUB_TOKEN to .env." });
    }
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/github/file?repo=owner/repo&path=src/index.js
router.get("/file", async (req, res) => {
  const parsed = parseRepo(req.query.repo);
  const filePath = req.query.path;

  if (!parsed || !filePath) {
    return res.status(400).json({ error: "Missing repo or path parameter." });
  }
  const { owner, repo } = parsed;

  try {
    // Get default branch first
    const branch = await getDefaultBranch(owner, repo);
    const content = await getRawFile(owner, repo, branch, filePath);

    return res.json({ path: filePath, content });
  } catch (err) {
    console.error("GitHub /file error:", err.message);
    if (err.status === 404) {
      return res.status(404).json({ error: "File not found in this repository." });
    }
    if (err.status === 403) {
      return res.status(429).json({ error: "GitHub rate limit hit. Add a GITHUB_TOKEN to .env." });
    }
    return res.status(500).json({ error: err.message });
  }
});

export default router;
