// Helpers for working with source code: language detection, import
// extraction, and prompt-size control.

// Maximum characters of a single file we are willing to put in a prompt.
// Keeps token usage predictable no matter how large the file is.
export const MAX_PROMPT_CHARS = 24_000;

// Files larger than this are not sent whole to the model; the debugger asks
// for a patch instead of a full replacement file.
export const MAX_FULL_FILE_CHARS = 40_000;

const LANGUAGE_BY_EXT = {
  js: "JavaScript",
  jsx: "JavaScript (JSX)",
  mjs: "JavaScript",
  cjs: "JavaScript",
  ts: "TypeScript",
  tsx: "TypeScript (TSX)",
  py: "Python",
  java: "Java",
  c: "C",
  h: "C",
  cpp: "C++",
  cc: "C++",
  hpp: "C++",
  cs: "C#",
  go: "Go",
  rb: "Ruby",
  php: "PHP",
  rs: "Rust",
  swift: "Swift",
  kt: "Kotlin",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  sql: "SQL",
  sh: "Shell",
  yml: "YAML",
  yaml: "YAML",
  json: "JSON",
  md: "Markdown",
};

export function detectLanguage(filePath = "") {
  const ext = String(filePath).split(".").pop()?.toLowerCase() || "";
  return LANGUAGE_BY_EXT[ext] || "unknown";
}

export function extensionOf(filePath = "") {
  return String(filePath).split(".").pop()?.toLowerCase() || "";
}

// Add line numbers to code for the prompt. The prefix is fixed-width, so the
// numbers stay attached to their line even after the text is trimmed.
export function withLineNumbers(code) {
  return code
    .split("\n")
    .map((line, i) => `${String(i + 1).padStart(4, " ")} | ${line}`)
    .join("\n");
}

// Trim oversized code down to a predictable size, keeping the head and the
// tail (the tail usually holds the error site). Returns the trimmed text and
// whether anything was dropped.
export function trimForPrompt(code, max = MAX_PROMPT_CHARS) {
  const text = String(code ?? "");
  if (text.length <= max) return { text, truncated: false };

  const head = Math.floor(max * 0.7);
  const tail = max - head;
  const omitted = text.length - head - tail;
  return {
    text:
      text.slice(0, head) +
      `\n\n/* ... ${omitted} characters omitted ... */\n\n` +
      text.slice(text.length - tail),
    truncated: true,
    omitted,
  };
}

// ── Import extraction ────────────────────────────────────────────────────────
// Pulls out *relative* module specifiers so we can pull the corresponding
// files into the debug context. Bare package specifiers ("react", "lodash")
// are ignored — they are not in the repository.

const IMPORT_PATTERNS = [
  // import x from './y'  |  import { a } from "./y"  |  import './y'
  /^\s*import\s+(?:[\s\S]*?from\s+)?["']([^"']+)["']/gm,
  // const x = require('./y')
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  // export ... from './y'
  /^\s*export\s+(?:\*|\{[\s\S]*?\})\s+from\s+["']([^"']+)["']/gm,
  // import './y'  (side-effect import)
  /^\s*import\s+["']([^"']+)["']/gm,
  // Python: from .pkg import x   |   from pkg.sub import y
  /^\s*from\s+([.\w]+)\s+import\s+/gm,
  // Python: import pkg.sub
  /^\s*import\s+([.\w]+)(?:\s+as\s+\w+)?\s*$/gm,
  // Java / C#: import a.b.C;
  /^\s*import\s+(?:static\s+)?([\w.]+)\s*;/gm,
  // Go: import "pkg/path"  (usually a stdlib or external package)
  /^\s*import\s+["']([^"']+)["']/gm,
];

export function extractImports(code) {
  const text = String(code ?? "");
  const found = new Set();

  for (const re of IMPORT_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const spec = m[1];
      if (!spec) continue;
      if (isRelativeSpecifier(spec)) found.add(spec);
      if (found.size > 40) break;
    }
  }

  return [...found];
}

function isRelativeSpecifier(spec) {
  if (!spec) return false;
  if (spec.startsWith(".")) return true;
  // Python relative imports: ".mod" / "..pkg.mod"
  if (/^\.\.?[\w.]*$/.test(spec) && spec.includes(".")) return true;
  return false;
}

// Resolve a relative import specifier against the importing file's path,
// trying common extensions and "index" files.
export function resolveImport(fromPath, spec, fileSet) {
  const dir = fromPath.includes("/")
    ? fromPath.slice(0, fromPath.lastIndexOf("/"))
    : "";

  let base;
  if (spec.startsWith(".")) {
    const parts = (dir ? dir.split("/") : []).concat(spec.split("/"));
    const stack = [];
    for (const p of parts) {
      if (p === "." || p === "") continue;
      if (p === "..") stack.pop();
      else stack.push(p);
    }
    base = stack.join("/");
  } else {
    // Python-style relative import: ".mod" relative to the package dir.
    const dots = (spec.match(/^\.+/) || [""])[0].length;
    const rest = spec.slice(dots).split(".").filter(Boolean).join("/");
    const up = Math.max(0, dots - 1);
    const stack = (dir ? dir.split("/") : []).slice(0, Math.max(0, stackLen(dir) - up));
    base = stack.concat(rest ? [rest] : []).join("/");
  }

  const candidates = [];
  const exts = [
    "", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".py", ".java",
    ".go", ".rb", ".php", ".rs", ".cs", ".kt", ".swift", ".vue",
  ];
  for (const ext of exts) candidates.push(base + ext);
  for (const ext of exts.slice(1)) candidates.push(`${base}/index${ext}`);

  for (const candidate of candidates) {
    if (candidate && fileSet.has(candidate)) return candidate;
  }
  return null;
}

function stackLen(dir) {
  return dir ? dir.split("/").length : 0;
}

// Normalise a path like "./src/App.jsx" or "src/App.jsx" to "src/App.jsx".
export function normalizePath(p) {
  const stack = [];
  for (const part of String(p).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return stack.join("/");
}

// ── Fidelity check ──────────────────────────────────────────────────────────
// How much of the original file survives in a rewritten version?
//
// This protects "Apply Fix" from a very real failure mode: the model is shown
// a file *plus* related files, and sometimes answers with the content of one
// of the related files instead of the file that was asked about. Applying
// that would silently replace one file with another.
//
// Returns a value between 0 and 1 — the share of the original's meaningful
// lines that are still present in the candidate.
export function fidelity(original, candidate) {
  const originalLines = String(original ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 2 && !/^(\/\/|#|\*|\/\*)/.test(l));

  if (!originalLines.length) return 1;

  const candidateText = String(candidate ?? "");
  const candidateSet = new Set(
    candidateText.split("\n").map((l) => l.trim())
  );

  let present = 0;
  for (const line of originalLines) {
    if (candidateSet.has(line)) present++;
  }
  return present / originalLines.length;
}

