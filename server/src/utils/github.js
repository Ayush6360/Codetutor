// Shared GitHub helpers. Used by the GitHub routes and by the debugging
// route, which needs to pull in a handful of related files for context.

// File extensions we consider "code"
export const CODE_EXTENSIONS = new Set([
  "js", "jsx", "ts", "tsx", "py", "java", "c", "cpp", "h",
  "cs", "go", "rb", "php", "rs", "swift", "kt", "html", "css", "sql",
]);

export const MAX_FILE_SIZE = 100 * 1024; // 100 KB

export function parseRepo(raw) {
  if (!raw) return null;
  // Accept "owner/repo" or full GitHub URLs
  const match = String(raw)
    .trim()
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "")
    .match(/^([^/]+)\/([^/]+)$/);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

export function githubHeaders() {
  const headers = { Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) {
    headers["Authorization"] = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

export async function ghFetch(url) {
  const res = await fetch(url, { headers: githubHeaders() });
  if (!res.ok) {
    const body = await res.text();
    throw Object.assign(new Error(`GitHub API error ${res.status}`), {
      status: res.status,
      body,
    });
  }
  return res.json();
}

export async function getDefaultBranch(owner, repo) {
  const repoInfo = await ghFetch(`https://api.github.com/repos/${owner}/${repo}`);
  return repoInfo.default_branch;
}

// Full recursive tree of the repository at the given branch.
export async function getTree(owner, repo, branch) {
  const treeData = await ghFetch(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`
  );
  return treeData.tree || [];
}

// Raw contents of a single file.
export async function getRawFile(owner, repo, branch, filePath) {
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;
  const res = await fetch(rawUrl, { headers: githubHeaders() });
  if (!res.ok) {
    throw Object.assign(new Error(`Could not fetch file: ${res.statusText}`), {
      status: res.status,
    });
  }
  return res.text();
}
