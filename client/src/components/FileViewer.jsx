import { useEffect, useRef, useState } from "react";
import { SkeletonExplain, SkeletonNotes, SkeletonQuiz, SkeletonDebug } from "./Skeleton.jsx";
import ExplainView from "./ExplainView.jsx";
import NotesView from "./NotesView.jsx";
import QuizView from "./QuizView.jsx";
import DebugView from "./DebugView.jsx";
import { explainCode, generateNotes, generateQuiz } from "../api/client.js";

const TABS = ["code", "explain", "notes", "quiz", "debug"];
const TAB_LABELS = {
  code: "Code",
  explain: "Explain",
  notes: "Study Notes",
  quiz: "Quiz",
  debug: "Debug",
};

export default function FileViewer({ file, content, repo }) {
  const [activeTab, setActiveTab] = useState("code");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState(null);
  const [model, setModel] = useState(null);

  const [explanation, setExplanation] = useState(null);
  const [notes, setNotes] = useState(null);
  const [questions, setQuestions] = useState(null);

  // Local workspace. `original` is the file exactly as it came from GitHub;
  // `working` is the copy the user is looking at, which an applied AI fix may
  // have changed. The GitHub repository is never modified — changes live only
  // in this session until the user downloads them.
  const [original, setOriginal] = useState(content);
  const [working, setWorking] = useState(content);
  const isModified = working !== original;

  // Guards against firing a second request while one is already in flight.
  const inFlight = useRef(false);

  // A new file was opened — reset the workspace and every cached result.
  useEffect(() => {
    setOriginal(content);
    setWorking(content);
    setActiveTab("code");
    setExplanation(null);
    setNotes(null);
    setQuestions(null);
    setAiError(null);
    setModel(null);
    inFlight.current = false;
  }, [content, file.path]);

  async function handleTabClick(tab) {
    setAiError(null);
    setActiveTab(tab);

    // Only one AI request at a time, and never two for the same tab.
    if (inFlight.current) return;
    if (tab === "explain" && explanation) return;
    if (tab === "notes" && notes) return;
    if (tab === "quiz" && questions) return;
    if (tab === "debug") return; // the Debug tab drives its own requests

    inFlight.current = true;
    setAiLoading(true);
    try {
      if (tab === "explain") {
        const data = await explainCode(repo, file.path, working);
        setExplanation(data.explanation);
        if (data.model) setModel(data.model);
      } else if (tab === "notes") {
        const data = await generateNotes(repo, file.path, working);
        setNotes(data.notes);
        if (data.model) setModel(data.model);
      } else if (tab === "quiz") {
        const data = await generateQuiz(file.path, working);
        setQuestions(data.questions);
        if (data.model) setModel(data.model);
      }
    } catch (err) {
      setAiError(err.message);
    } finally {
      inFlight.current = false;
      setAiLoading(false);
    }
  }

  function handleApplyFix(fixedContent) {
    setWorking(fixedContent);
  }

  function handleRevert() {
    setWorking(original);
  }

  function handleDownload() {
    const blob = new Blob([working], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.path.split("/").pop() || "file.txt";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  const lines = working.split("\n");

  return (
    <div className="file-viewer">
      <header className="file-viewer__header">
        <span className="file-viewer__path">{file.path}</span>
        <span className="file-viewer__meta">
          {isModified && (
            <span className="file-viewer__modified" title="Local changes not applied to GitHub">
              ● modified
            </span>
          )}
          {lines.length} lines
          {model && (
            <span className="file-viewer__model" title="Model that answered this request">
              · {model}
            </span>
          )}
          {isModified && (
            <>
              <button type="button" className="btn btn--tiny" onClick={handleRevert}>
                Revert
              </button>
              <button type="button" className="btn btn--tiny btn--teal" onClick={handleDownload}>
                Download
              </button>
            </>
          )}
        </span>
      </header>

      <nav className="file-viewer__tabs">
        {TABS.map((tab) => (
          <button
            key={tab}
            className={`file-viewer__tab ${activeTab === tab ? "file-viewer__tab--active" : ""}`}
            onClick={() => handleTabClick(tab)}
            disabled={aiLoading && tab !== activeTab}
          >
            {TAB_LABELS[tab]}
          </button>
        ))}
      </nav>

      <div className="file-viewer__body">
        {aiLoading && activeTab === "explain" && <SkeletonExplain />}
        {aiLoading && activeTab === "notes"   && <SkeletonNotes />}
        {aiLoading && activeTab === "quiz"    && <SkeletonQuiz />}

        {aiError && !aiLoading && (
          <div className="error-banner">
            <strong>Something went wrong:</strong> {aiError}
          </div>
        )}

        {!aiError && (
          <>
            {activeTab === "code" && (
              <pre className="code-block">
                <code>
                  {lines.map((line, i) => (
                    <div key={i} className="code-block__line">
                      <span className="code-block__ln">{i + 1}</span>
                      <span className="code-block__text">{line}</span>
                    </div>
                  ))}
                </code>
              </pre>
            )}

            {activeTab === "explain" && !aiLoading && explanation && (
              <ExplainView explanation={explanation} />
            )}

            {activeTab === "notes" && !aiLoading && notes && (
              <NotesView notes={notes} />
            )}

            {activeTab === "quiz" && !aiLoading && questions && (
              <QuizView
                questions={questions}
                repo={repo}
                filePath={file.path}
              />
            )}

            {activeTab === "debug" && (
              <DebugView
                file={file}
                repo={repo}
                content={working}
                originalContent={original}
                onApplyFix={handleApplyFix}
                onRevert={handleRevert}
                isModified={isModified}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
