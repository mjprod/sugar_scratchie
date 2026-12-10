import { useState, type ChangeEvent } from "react";
import { X } from "@phosphor-icons/react";
import { EXAMPLE_FLOW, flowLookCount, parseDressFlow, type DressFlow } from "../lib/dressFlow";

const STORAGE_KEY = "sugar-dress:flow";

function loadSaved(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) || EXAMPLE_FLOW;
  } catch {
    return EXAMPLE_FLOW;
  }
}

function check(text: string): { flow: DressFlow | null; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { flow: null, error: err instanceof Error ? err.message : "Not valid JSON" };
  }
  const parsed = parseDressFlow(data);
  return parsed.ok ? { flow: parsed.flow, error: "" } : { flow: null, error: parsed.error };
}

type Props = {
  modelLabel: string;
  /** Which photo the steps start from, or empty when there is none. */
  sourceLabel: string;
  onRun: (flow: DressFlow) => void;
  onClose: () => void;
};

/** Visual side of scripts/dress-flow.py: the same "steps" JSON, run on the canvas photo. */
export function FlowPanel({ modelLabel, sourceLabel, onRun, onClose }: Props) {
  const [text, setText] = useState(loadSaved);
  const [note, setNote] = useState("");
  const { flow, error } = check(text);

  const update = (next: string) => {
    setText(next);
    setNote("");
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode */
    }
  };

  const loadFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) update(await file.text());
  };

  const run = () => {
    if (!flow || !sourceLabel) return;
    onRun(flow);
    const looks = flowLookCount(flow);
    setNote(`Queued ${looks} look${looks === 1 ? "" : "s"}. They land on the canvas and in her gallery.`);
  };

  return (
    <aside
      className="gallery-panel flow-panel"
      aria-label={`${modelLabel} flow`}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header className="gallery-panel-head">
        <div>
          <p className="gallery-panel-kicker">{modelLabel}</p>
          <h2>Flow</h2>
        </div>
        <button type="button" className="tool-btn" onClick={onClose} title="Close flow">
          <X size={16} />
        </button>
      </header>
      <p className="gallery-panel-copy">
        Each step is Auto Bikini: kind bikini or lingerie, count 1, 3, or 5, and a color with count 1. The same file
        runs from the terminal with <code>npm run dress-flow</code>.
      </p>
      <textarea
        className="flow-panel-json"
        spellCheck={false}
        value={text}
        onChange={(event) => update(event.currentTarget.value)}
        aria-label="Flow JSON"
        aria-invalid={Boolean(error)}
      />
      {error ? <p className="gallery-panel-error">{error}</p> : null}
      <p className="gallery-panel-copy">
        {sourceLabel ? `Starts from: ${sourceLabel}` : "Select one photo, or add her main picture on Models."}
      </p>
      <div className="flow-panel-actions">
        <button type="button" className="gallery-save" disabled={!flow || !sourceLabel} onClick={run}>
          {flow ? `Run ${flowLookCount(flow)} look${flowLookCount(flow) === 1 ? "" : "s"}` : "Run"}
        </button>
        <label className="gallery-save flow-panel-file">
          Load file
          <input type="file" accept="application/json,.json" onChange={(event) => void loadFile(event)} />
        </label>
        <button type="button" className="gallery-save flow-panel-reset" onClick={() => update(EXAMPLE_FLOW)}>
          Example
        </button>
      </div>
      {note ? <p className="gallery-panel-note">{note}</p> : null}
    </aside>
  );
}
