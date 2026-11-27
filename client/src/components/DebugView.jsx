import { useMemo, useRef, useState } from "react";
import { debugCode } from "../api/client.js";
import { diffLines, diffStats, collapseUnchanged } from "../utils/diff.js";
import { SkeletonDebug } from "./Skeleton.jsx";

const EXAMPLE_ERRORS = [
  "TypeError: Cannot read properties of undefined (reading 'map')",
  "ReferenceError: myVar is not defined",
  "SyntaxError: Unexpected token ')'",
  "Module not found: Can't resolve './components/Header'",
];

export default function DebugView({
  file,
  repo,
  content,
  originalContent,
  onApplyFix,
  onRevert,
  isModified,
}) {
  const [errorText, setErrorText] = useState("");
  const [scanOnly, setScanOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [model, setModel] = useState(null);
  const [relatedFiles, setRelatedFiles] = useState([]);
  const [showFix, setShowFix] = useState(false);
  const [applied, setApplied] = useState(false);
  const [copied, setCopied] = useState(false);

  // Guards against a second request being fired while one is in flight.
  const inFlight = useRef(false);

  const diff = useMemo(() => {
    if (!result || !result.correctedCode || !result.isFullFile) return null;
    const rows = diffLines(originalContent, result.correctedCode);
    return { rows, stats: diffStats(rows) };
  }, [result, originalContent]);

  async function handleDebug() {
    if (inFlight.current) return;

    const message = scanOnly ? "" : errorText.trim();
    if (!message && !scanOnly) {
      setError("Paste the error message, or tick “Find bugs without an error message”.");
      return;
    }

    inFlight.current = true;
    setLoading(true);
    setError(null);
    setResult(null);
    setShowFix(false);
    setApplied(false);
    setCopied(false);

    try {
      const data = await debugCode({
        repo,
        path: file.path,
        code: content,
        error: message,
      });
      setResult(data.result);
      setModel(data.model);
      setRelatedFiles(data.relatedFiles || []);
    } catch (err) {
      setError(err.message);
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }

  function handleApply() {
    if (!result?.correctedCode || !result.isFullFile) return;
    onApplyFix(result.correctedCode);
    setApplied(true);
    setShowFix(true);
  }

  function handleCopy() {
    const text = result?.correctedCode || result?.patch || "";
    if (!text) return;
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => setCopied(false)
    );
  }

  function handleReset() {
    setErrorText("");
    setScanOnly(false);
    setError(null);
    setResult(null);
    setShowFix(false);
    setApplied(false);
    setCopied(false);
  }

  return (
    <div className="debug-view">
      {/* ── Input ───────────────────────────────────────────────── */}
      <div className="debug-view__input">
        <label className="debug-view__label" htmlFor="debug-error">
          Error message, stack trace, or compiler output
        </label>
        <textarea
          id="debug-error"
          className="debug-view__textarea"
          placeholder={
            scanOnly
              ? "Scanning the file for likely bugs…"
              : "Paste the error here, e.g.\nTypeError: Cannot read properties of undefined (reading 'map')\n    at renderItems (src/App.jsx:42:18)"
          }
          value={scanOnly ? "" : errorText}
          onChange={(e) => setErrorText(e.target.value)}
          disabled={loading || scanOnly}
          rows={6}
          spellCheck={false}
        />

        {!scanOnly && !loading && (
          <div className="debug-view__examples">
            <span>Try:</span>
            {EXAMPLE_ERRORS.map((ex) => (
              <button
                key={ex}
                type="button"
                className="debug-view__example"
                onClick={() => setErrorText(ex)}
              >
                {ex.split(":")[0]}
              </button>
            ))}
          </div>
        )}

        <div className="debug-view__actions">
          <label className="debug-view__checkbox">
            <input
              type="checkbox"
              checked={scanOnly}
              onChange={(e) => setScanOnly(e.target.checked)}
              disabled={loading}
            />
            Find bugs without an error message
          </label>

          <div className="debug-view__buttons">
            {result && (
              <button
                type="button"
                className="btn btn--ghost"
                onClick={handleReset}
                disabled={loading}
              >
                Clear
              </button>
            )}
            <button
              type="button"
              className="btn btn--primary"
              onClick={handleDebug}
              disabled={loading}
            >
              {loading ? "Analyzing…" : "🔍 Debug"}
            </button>
          </div>
        </div>
      </div>

      {/* ── Loading ─────────────────────────────────────────────── */}
      {loading && <SkeletonDebug />}

      {/* ── Error ───────────────────────────────────────────────── */}
      {error && !loading && (
        <div className="error-banner">
          <strong>Debugging failed:</strong> {error}
        </div>
      )}

      {/* ── Results ─────────────────────────────────────────────── */}
      {result && !loading && (
        <div className="debug-view__results">
          <div className="debug-view__result-head">
            <span className="debug-view__badge">
              {result.errorLocation?.line
                ? `Line ${result.errorLocation.line}`
                : "Location unknown"}
            </span>
            {result.errorLocation?.function && (
              <span className="debug-view__badge debug-view__badge--muted">
                {result.errorLocation.function}()
              </span>
            )}
            {result.errorLocation?.file &&
              result.errorLocation.file !== file.path && (
                <span
                  className="debug-view__badge debug-view__badge--warn"
                  title="The AI located the problem in a related file"
                >
                  in {result.errorLocation.file}
                </span>
              )}
            {model && <span className="debug-view__model">{model}</span>}
          </div>

          <section className="debug-section">
            <h4 className="debug-section__title">Error Summary</h4>
            <p className="debug-section__body">{result.errorSummary}</p>
          </section>

          <section className="debug-section">
            <h4 className="debug-section__title">Root Cause</h4>
            <p className="debug-section__body">{result.rootCause}</p>
          </section>

          {result.errorLocation?.detail && (
            <section className="debug-section">
              <h4 className="debug-section__title">Error Location</h4>
              <p className="debug-section__body">{result.errorLocation.detail}</p>
            </section>
          )}

          <section className="debug-section">
            <h4 className="debug-section__title">Suggested Solution</h4>
            <p className="debug-section__body">{result.suggestedSolution}</p>
          </section>

          {result.explanation && (
            <section className="debug-section">
              <h4 className="debug-section__title">Why This Fix Works</h4>
              <p className="debug-section__body">{result.explanation}</p>
            </section>
          )}

          {result.prevention && (
            <section className="debug-section">
              <h4 className="debug-section__title">Prevention</h4>
              <p className="debug-section__body">{result.prevention}</p>
            </section>
          )}

          {relatedFiles.length > 0 && (
            <section className="debug-section">
              <h4 className="debug-section__title">Files Inspected</h4>
              <div className="debug-view__related">
                {relatedFiles.map((p) => (
                  <span key={p} className="debug-view__related-file">
                    {p}
                  </span>
                ))}
              </div>
            </section>
          )}

          {/* ── Fix ─────────────────────────────────────────────── */}
          <section className="debug-section debug-section--fix">
            <div className="debug-section__fix-head">
              <h4 className="debug-section__title">Proposed Fix</h4>
              {diff && (
                <span className="debug-section__stats">
                  <span className="debug-section__stat debug-section__stat--add">
                    +{diff.stats.added}
                  </span>
                  <span className="debug-section__stat debug-section__stat--del">
                    −{diff.stats.removed}
                  </span>
                </span>
              )}
            </div>

            {!result.isFullFile && (
              <p className="debug-view__notice">
                {result.correctedCode
                  ? "The AI returned a partial snippet rather than the whole file, so it can’t be applied automatically. Review the patch below and edit the Code tab by hand."
                  : "This file is too large for the AI to reproduce in full, so no one-click fix is available. Use the patch below as a guide."}
              </p>
            )}

            <div className="debug-view__fix-actions">
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => setShowFix((s) => !s)}
                disabled={!result.correctedCode && !result.patch}
              >
                {showFix ? "Hide Fix" : "Show Fix"}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                onClick={handleApply}
                disabled={!result.isFullFile || applied}
                title={
                  result.isFullFile
                    ? "Apply the corrected code to this file in the CodeTutor workspace"
                    : "Not available for this file"
                }
              >
                {applied ? "✓ Applied" : "Apply Fix"}
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                onClick={handleCopy}
                disabled={!result.correctedCode && !result.patch}
              >
                {copied ? "✓ Copied" : "Copy Code"}
              </button>
              {isModified && (
                <button type="button" className="btn btn--ghost" onClick={onRevert}>
                  Revert Changes
                </button>
              )}
            </div>

            {showFix && diff && (
              <div className="diff-view">
                {collapseUnchanged(diff.rows, 3).map((row, i) => {
                  if (row.type === "gap") {
                    return (
                      <div key={i} className="diff-view__gap">
                        {row.text}
                      </div>
                    );
                  }
                  const marker = row.type === "add" ? "+" : row.type === "del" ? "−" : " ";
                  const lineNo = row.type === "add" ? row.newNo : row.oldNo;
                  return (
                    <div key={i} className={`diff-view__row diff-view__row--${row.type}`}>
                      <span className="diff-view__no">{lineNo ?? ""}</span>
                      <span className="diff-view__marker">{marker}</span>
                      <span className="diff-view__text">{row.text || " "}</span>
                    </div>
                  );
                })}
              </div>
            )}

            {showFix && !diff && result.patch && (
              <pre className="debug-view__patch">
                <code>{result.patch}</code>
              </pre>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
