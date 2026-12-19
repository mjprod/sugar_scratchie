import { useState } from "react";

export type DebugLogEntry = {
  id: number;
  ts: string;
  level: "info" | "warn" | "error";
  text: string;
};

export type DebugJobSummary = {
  id: string;
  step: string;
  status: string;
  lastLog: string;
};

export type LeoDebugHudProps = {
  screen: string;
  viewScreen: string;
  cardId: string;
  pendingStep: string | null;
  trackedJobId: string | null;
  enqueuingStep: string | null;
  navBusy: boolean;
  morphing: boolean;
  uploading: boolean;
  error: string;
  pollError: string;
  waiting: string[];
  latestJob: DebugJobSummary | null;
  logs: DebugLogEntry[];
  onClear: () => void;
};

export function LeoDebugHud({
  screen,
  viewScreen,
  cardId,
  pendingStep,
  trackedJobId,
  enqueuingStep,
  navBusy,
  morphing,
  uploading,
  error,
  pollError,
  waiting,
  latestJob,
  logs,
  onClear,
}: LeoDebugHudProps) {
  const [open, setOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 820,
  );
  const [copied, setCopied] = useState(false);

  const screenMismatch = screen !== viewScreen;
  const hasError = Boolean(error || pollError || screenMismatch);
  const isWaiting = waiting.length > 0 || Boolean(pendingStep || enqueuingStep);
  const tone = hasError ? "error" : isWaiting ? "wait" : "ok";

  function copyReport() {
    const lines = [
      `card: ${cardId || "(none)"}`,
      `screen: ${screen} (view: ${viewScreen})`,
      `pending: ${pendingStep ?? "none"} | enqueuing: ${enqueuingStep ?? "none"} | job: ${trackedJobId ?? "none"}`,
      `flags: navBusy=${navBusy} morphing=${morphing} uploading=${uploading}`,
      error ? `error: ${error}` : "",
      pollError ? `pollError: ${pollError}` : "",
      `waiting: ${waiting.length ? waiting.join("; ") : "nothing"}`,
      latestJob
        ? `latestJob: ${latestJob.step} #${latestJob.id} [${latestJob.status}] ${latestJob.lastLog}`
        : "latestJob: none",
      "",
      "--- logs ---",
      ...logs.map((entry) => `[${entry.ts}] ${entry.level.toUpperCase()} ${entry.text}`),
    ].filter((line) => line !== "");
    void navigator.clipboard?.writeText(lines.join("\n")).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  }

  if (!open) {
    return (
      <aside className="leo-dbg leo-dbg--collapsed" aria-label="Leo debugger">
        <button
          type="button"
          className="leo-dbg__pill"
          onClick={() => setOpen(true)}
          title="Open Leo debugger"
        >
          <span className={`leo-dbg__dot leo-dbg__dot--${tone}`} />
          <span className="leo-dbg__pill-label">
            DBG · {screen}
            {hasError
              ? " · ERR"
              : waiting.length > 0
                ? ` · ${waiting.length} wait`
                : ""}
          </span>
        </button>
      </aside>
    );
  }

  return (
    <aside className="leo-dbg" aria-label="Leo debugger">
      <div className="leo-dbg__head">
        <div className="leo-dbg__title">
          <span className={`leo-dbg__dot leo-dbg__dot--${tone}`} />
          <span>Leo Debug</span>
          <span className="leo-dbg__badge">{screen}</span>
        </div>
        <div className="leo-dbg__actions">
          <button type="button" className="leo-dbg__btn" onClick={copyReport}>
            {copied ? "Copied" : "Copy"}
          </button>
          <button type="button" className="leo-dbg__btn" onClick={onClear}>
            Clear
          </button>
          <button
            type="button"
            className="leo-dbg__btn"
            onClick={() => setOpen(false)}
            aria-label="Collapse debugger"
          >
            −
          </button>
        </div>
      </div>

      {error ? (
        <div className="leo-dbg__alert">
          <strong>Error:</strong> {error}
        </div>
      ) : null}

      {pollError ? (
        <div className="leo-dbg__alert">
          <strong>Poll error:</strong> {pollError}
        </div>
      ) : null}

      {screenMismatch ? (
        <div className="leo-dbg__alert">
          <strong>Screen mismatch:</strong> screen={screen}, viewScreen={viewScreen}
        </div>
      ) : null}

      <div className="leo-dbg__section">
        <div className="leo-dbg__label">Waiting for</div>
        {waiting.length > 0 ? (
          <ul className="leo-dbg__list">
            {waiting.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        ) : (
          <div className="leo-dbg__ok">Idle / ready</div>
        )}
      </div>

      <div className="leo-dbg__section leo-dbg__grid">
        <span>card</span>
        <span>{cardId || "—"}</span>
        <span>pending</span>
        <span>
          {pendingStep || "—"}
          {enqueuingStep ? ` (enqueuing ${enqueuingStep})` : ""}
        </span>
        <span>tracked job</span>
        <span>{trackedJobId || "—"}</span>
        <span>locks</span>
        <span>
          {[
            navBusy ? "navBusy" : "",
            morphing ? "morph" : "",
            uploading ? "upload" : "",
          ]
            .filter(Boolean)
            .join(", ") || "none"}
        </span>
      </div>

      {latestJob ? (
        <div className="leo-dbg__section">
          <div className="leo-dbg__label">
            Job · {latestJob.step} ({latestJob.status}) · #{latestJob.id.slice(0, 8)}
          </div>
          {latestJob.lastLog ? (
            <div className="leo-dbg__job-log">{latestJob.lastLog}</div>
          ) : null}
        </div>
      ) : null}

      <div className="leo-dbg__section leo-dbg__logs-wrap">
        <div className="leo-dbg__label">Events ({logs.length})</div>
        <div className="leo-dbg__logs">
          {logs.length === 0 ? (
            <div className="leo-dbg__muted">No events yet.</div>
          ) : (
            logs.map((entry) => (
              <div
                key={entry.id}
                className={`leo-dbg__log leo-dbg__log--${entry.level}`}
              >
                <span className="leo-dbg__ts">{entry.ts}</span>
                <span className="leo-dbg__msg">{entry.text}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </aside>
  );
}
