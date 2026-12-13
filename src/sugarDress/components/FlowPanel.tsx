import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { ArrowDown, ArrowUp, X } from "@phosphor-icons/react";
import { COSPLAY_THEMES } from "../lib/dressEdit";
import {
  BIKINI_COUNTS,
  chainAbove,
  coupleSource,
  COSPLAY_COUNTS,
  defaultStep,
  EXAMPLE_FLOW,
  EXTRACT_ENGINES,
  FLOW_ACTIONS,
  FLOW_COLORS,
  FLOW_PHOTO,
  MAX_FLOW_IMAGES,
  nextStepId,
  parseDressFlow,
  parseDressFlowText,
  planCounts,
  repairFrom,
  serializeFlow,
  stepLabel,
  type DressFlow,
  type DressFlowStep,
  type ExtractEngineId,
  type FlowAction,
} from "../lib/dressFlow";

const STORAGE_KEY = "sugar-dress:flow";

type Tab = "builder" | "json";

function loadSaved(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) || EXAMPLE_FLOW;
  } catch {
    return EXAMPLE_FLOW;
  }
}

function initialFlow(text: string): DressFlow {
  const parsed = parseDressFlowText(text);
  if (parsed.ok) return parsed.flow;
  const example = parseDressFlowText(EXAMPLE_FLOW);
  return example.ok ? example.flow : { steps: [] };
}

/** `error`: the latest failure message of this step in the current run. */
export type FlowStepStatus = { made: number; total: number; failed: number; error?: string };

type Props = {
  modelLabel: string;
  /** Which photo the flow starts from, or empty when there is none. */
  sourceLabel: string;
  /** How many images the flow starts from. */
  photoCount: number;
  progress: string;
  running: boolean;
  /** Images the last run did not make for this flow, or null when there is no run to resume. */
  resumeLeft: (flow: DressFlow) => number | null;
  /** Progress of the last run per step id, or null before any run. */
  stepStatus: (flow: DressFlow) => Record<string, FlowStepStatus> | null;
  /** Canvas images this finished step used and that can be removed. */
  deletableInputs: (flow: DressFlow, step: DressFlowStep) => string[];
  onDeleteInputs: (flow: DressFlow, step: DressFlowStep) => void;
  onRun: (flow: DressFlow) => void;
  onResume: (flow: DressFlow) => void;
  /** Anything on the canvas or a run to forget. */
  canRestart: boolean;
  hasMainPicture: boolean;
  /** Clear the canvas and the run, then place her main picture again. */
  onRestart: () => void;
  onClose: () => void;
};

/** Visual side of scripts/dress-flow.py: build a chain of steps, run it on the canvas photo. */
export function FlowPanel({
  modelLabel,
  sourceLabel,
  photoCount,
  progress,
  running,
  resumeLeft,
  stepStatus,
  deletableInputs,
  onDeleteInputs,
  onRun,
  onResume,
  canRestart,
  hasMainPicture,
  onRestart,
  onClose,
}: Props) {
  const restartRef = useRef<HTMLDialogElement>(null);
  const restartTitleId = useId();
  const [text, setText] = useState(loadSaved);
  const [draft, setDraft] = useState<DressFlow>(() => initialFlow(text));
  const [tab, setTab] = useState<Tab>("builder");
  const [pendingDelete, setPendingDelete] = useState<{ flow: DressFlow; step: DressFlowStep; count: number } | null>(
    null,
  );
  const confirmRef = useRef<HTMLDialogElement>(null);
  const confirmTitleId = useId();

  const checked = tab === "json" ? parseDressFlowText(text) : parseDressFlow(JSON.parse(serializeFlow(draft)));
  const flow = checked.ok ? checked.flow : null;
  const photos = Math.max(1, photoCount);
  const counts = planCounts(draft.steps, photos);
  const total = flow ? planCounts(flow.steps, photos).total : counts.total;
  const tooMany = total > MAX_FLOW_IMAGES;
  const left = flow && !running ? resumeLeft(flow) : null;
  const statuses = flow ? stepStatus(flow) : null;

  const saveText = (next: string) => {
    setText(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode */
    }
  };

  const updateSteps = (steps: DressFlowStep[]) => {
    const next = { ...draft, steps: repairFrom(steps) };
    setDraft(next);
    saveText(serializeFlow(next));
  };

  const updateText = (next: string) => {
    saveText(next);
    const parsed = parseDressFlowText(next);
    if (parsed.ok) setDraft(parsed.flow);
  };

  const replaceStep = (index: number, step: DressFlowStep) =>
    updateSteps(draft.steps.map((item, i) => (i === index ? step : item)));

  const moveStep = (index: number, by: -1 | 1) => {
    const target = index + by;
    if (target < 0 || target >= draft.steps.length) return;
    const steps = [...draft.steps];
    [steps[index], steps[target]] = [steps[target], steps[index]];
    updateSteps(steps);
  };

  const removeStep = (index: number) => {
    const removed = draft.steps[index];
    updateSteps(
      draft.steps
        .filter((_, i) => i !== index)
        .map((step) => (step.from === removed.id ? { ...step, from: removed.from } : step)),
    );
  };

  const addStep = () => {
    const last = draft.steps[draft.steps.length - 1];
    updateSteps([...draft.steps, defaultStep("pose", nextStepId(draft.steps), last ? last.id : FLOW_PHOTO)]);
  };

  const loadFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const loaded = await file.text();
    updateText(loaded);
    if (!parseDressFlowText(loaded).ok) setTab("json");
  };

  const saveFile = () => {
    const blob = new Blob([`${tab === "json" ? text : serializeFlow(draft)}\n`], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "dress-flow.json";
    link.click();
    URL.revokeObjectURL(url);
  };

  const switchTab = (next: Tab) => {
    if (next === tab) return;
    if (next === "json") {
      saveText(serializeFlow(draft));
    } else {
      const parsed = parseDressFlowText(text);
      if (!parsed.ok) return;
      setDraft(parsed.flow);
    }
    setTab(next);
  };

  const runLabel = flow ? `Run ${total} image${total === 1 ? "" : "s"}` : "Run";

  const askDeleteInputs = (step: DressFlowStep) => {
    if (!flow || running) return;
    const count = deletableInputs(flow, step).length;
    if (!count) return;
    setPendingDelete({ flow, step, count });
  };

  useEffect(() => {
    if (!pendingDelete) return;
    const dialog = confirmRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [pendingDelete]);

  const onConfirmClose = () => {
    const dialog = confirmRef.current;
    if (!dialog) return;
    const choice = dialog.returnValue;
    dialog.returnValue = "";
    const target = pendingDelete;
    setPendingDelete(null);
    if (choice === "delete" && target) onDeleteInputs(target.flow, target.step);
  };

  const deleteCount = pendingDelete?.count ?? 0;

  return (
    <>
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
        Each step runs on the photo or on every result of an earlier step. Up to {MAX_FLOW_IMAGES} images per run. The
        same file runs with <code>npm run dress-flow</code>.
      </p>

      <div className="outfit-picks flow-tabs" role="tablist" aria-label="Flow editor">
        {(["builder", "json"] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? "seg-chip active" : "seg-chip"}
            disabled={id === "builder" && tab === "json" && !parseDressFlowText(text).ok}
            onClick={() => switchTab(id)}
          >
            {id === "builder" ? "Builder" : "JSON"}
          </button>
        ))}
      </div>

      {tab === "builder" ? (
        <ol className="dflow-steps">
          {draft.steps.map((step, index) => (
            <StepCard
              key={step.id}
              step={step}
              index={index}
              earlier={draft.steps.slice(0, index)}
              count={counts.steps[step.id]}
              status={statuses?.[step.id]}
              removable={flow && !running ? deletableInputs(flow, step).length : 0}
              last={index === draft.steps.length - 1}
              onChange={(next) => replaceStep(index, next)}
              onDeleteInput={() => askDeleteInputs(step)}
              onMove={(by) => moveStep(index, by)}
              onRemove={() => removeStep(index)}
            />
          ))}
          <li>
            <button type="button" className="gallery-save flow-panel-secondary dflow-add" onClick={addStep}>
              Add step
            </button>
          </li>
        </ol>
      ) : (
        <textarea
          className="flow-panel-json"
          spellCheck={false}
          value={text}
          onChange={(event) => updateText(event.currentTarget.value)}
          aria-label="Flow JSON"
          aria-invalid={!checked.ok}
        />
      )}

      {!checked.ok ? <p className="gallery-panel-error">{checked.error}</p> : null}
      {checked.ok && tooMany ? (
        <p className="gallery-panel-error">
          {total} images from {sourceLabel}. Up to {MAX_FLOW_IMAGES} per run: select fewer images or lower a count.
        </p>
      ) : null}
      <p className="gallery-panel-copy">
        {sourceLabel ? `Starts from: ${sourceLabel}` : "Select photos, or add her main picture on Models."}
      </p>
      <div className="flow-panel-actions">
        {left ? (
          <button type="button" className="gallery-save" onClick={() => flow && onResume(flow)}>
            Resume {left} left
          </button>
        ) : null}
        <button
          type="button"
          className={left ? "gallery-save flow-panel-secondary" : "gallery-save"}
          disabled={!flow || !sourceLabel || tooMany || running}
          onClick={() => flow && onRun(flow)}
        >
          {left ? `Start over (${total})` : runLabel}
        </button>
        <button
          type="button"
          className="gallery-save flow-panel-secondary"
          disabled={running || !canRestart}
          onClick={() => restartRef.current?.showModal()}
        >
          Restart
        </button>
        <label className="gallery-save flow-panel-secondary">
          Load file
          <input type="file" accept="application/json,.json" onChange={(event) => void loadFile(event)} />
        </label>
        <button type="button" className="gallery-save flow-panel-secondary" onClick={saveFile}>
          Save file
        </button>
        <button type="button" className="gallery-save flow-panel-secondary" onClick={() => updateText(EXAMPLE_FLOW)}>
          Example
        </button>
      </div>
      {progress ? <p className="gallery-panel-note">{progress}</p> : null}
    </aside>
    <dialog
      ref={confirmRef}
      className="dflow-dialog"
      aria-labelledby={confirmTitleId}
      closedby="any"
      onClose={onConfirmClose}
    >
      <h1 id={confirmTitleId}>
        Delete {deleteCount === 1 ? "the image" : `${deleteCount} images`} used for this step?
      </h1>
      <p>The results of the step stay on the canvas.</p>
      <form method="dialog" className="dflow-dialog-actions">
        <button type="submit" value="cancel" autoFocus>
          Cancel
        </button>
        <button type="submit" value="delete">
          Delete
        </button>
      </form>
    </dialog>
    <dialog
      ref={restartRef}
      className="dflow-dialog"
      aria-labelledby={restartTitleId}
      closedby="any"
      onClose={() => {
        const dialog = restartRef.current;
        if (!dialog) return;
        const choice = dialog.returnValue;
        dialog.returnValue = "";
        if (choice === "restart") onRestart();
      }}
    >
      <h1 id={restartTitleId}>Clear the canvas and start again?</h1>
      <p>
        {hasMainPicture
          ? "Every image on the canvas is removed and her main picture comes back. Saved gallery stills stay."
          : "Every image on the canvas is removed. Saved gallery stills stay. She has no main picture to bring back."}
      </p>
      <form method="dialog" className="dflow-dialog-actions">
        <button type="submit" value="cancel" autoFocus>
          Cancel
        </button>
        <button type="submit" value="restart">
          Restart
        </button>
      </form>
    </dialog>
    </>
  );
}

type CardProps = {
  step: DressFlowStep;
  index: number;
  earlier: DressFlowStep[];
  count?: { inputs: number; perInput: number; total: number };
  status?: FlowStepStatus;
  removable: number;
  last: boolean;
  onChange: (step: DressFlowStep) => void;
  onDeleteInput: () => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
};

function StepBadge({ status }: { status: FlowStepStatus }) {
  if (status.total > 0 && status.made >= status.total) return <span className="dflow-badge done">Done</span>;
  if (!status.made && !status.failed) return null;
  return (
    <span className={status.failed ? "dflow-badge failed" : "dflow-badge"}>
      {status.made}/{status.total}
      {status.failed ? `, ${status.failed} failed` : ""}
    </span>
  );
}

function StepCard({
  step,
  index,
  earlier,
  count,
  status,
  removable,
  last,
  onChange,
  onDeleteInput,
  onMove,
  onRemove,
}: CardProps) {
  const done = status != null && status.total > 0 && status.made >= status.total;
  return (
    <li className={done ? "dflow-step is-done" : "dflow-step"}>
      <div className="dflow-step-head">
        <span className="dflow-step-number">Step {index + 1}</span>
        {status ? <StepBadge status={status} /> : null}
        <select
          aria-label={`Step ${index + 1} action`}
          value={step.action}
          onChange={(event) => {
            const action = event.currentTarget.value as FlowAction;
            const maker = [...earlier].reverse().find((item) => item.action !== "save_couple");
            const from = action === "save_couple" && maker ? maker.id : step.from;
            const next = defaultStep(action, step.id, from);
            onChange(step.delete_inputs ? { ...next, delete_inputs: true } : next);
          }}
        >
          {FLOW_ACTIONS.map((action) => (
            <option key={action.id} value={action.id}>
              {action.label}
            </option>
          ))}
        </select>
        <button type="button" className="tool-btn" disabled={index === 0} onClick={() => onMove(-1)} title="Move up">
          <ArrowUp size={14} />
        </button>
        <button type="button" className="tool-btn" disabled={last} onClick={() => onMove(1)} title="Move down">
          <ArrowDown size={14} />
        </button>
        <button type="button" className="tool-btn" onClick={onRemove} title="Remove step">
          <X size={14} />
        </button>
      </div>

      {step.action === "save_couple" ? (
        <p className="dflow-step-count">
          After: {(() => {
            const at = earlier.findIndex((item) => item.id === step.from);
            return at < 0 ? "the step above" : `Step ${at + 1} results (${stepLabel(earlier[at])})`;
          })()}
        </p>
      ) : (
        <label className="dflow-field">
          <span>Input</span>
          <select value={step.from} onChange={(event) => onChange({ ...step, from: event.currentTarget.value })}>
            <option value={FLOW_PHOTO}>Photo</option>
            {earlier.map((item, i) =>
              item.action === "save_couple" ? null : (
                <option key={item.id} value={item.id}>
                  Step {i + 1} results ({stepLabel(item)})
                </option>
              ),
            )}
          </select>
        </label>
      )}

      <StepFields step={step} earlier={earlier} onChange={onChange} />
      {status?.failed && status.error ? <p className="dflow-step-error">{status.error}</p> : null}

      {count && step.action === "save_couple" ? (
        <p className="dflow-step-count">
          {count.total} couple{count.total === 1 ? "" : "s"} saved to her gallery, no new images
        </p>
      ) : count ? (
        <p className="dflow-step-count">
          {count.inputs} input{count.inputs === 1 ? "" : "s"} x {count.perInput} = {count.total} image
          {count.total === 1 ? "" : "s"}
        </p>
      ) : null}
      {step.action === "save_couple" ? null : (
      <label className="dflow-field dflow-check">
        <input
          type="checkbox"
          checked={Boolean(step.delete_inputs)}
          onChange={(event) => {
            const { delete_inputs: _deleteInputs, ...rest } = step;
            onChange(event.currentTarget.checked ? { ...rest, delete_inputs: true } : rest);
          }}
        />
        <span>Delete {step.from === FLOW_PHOTO ? "photo" : "inputs"} when done</span>
      </label>
      )}
      {done && removable > 0 ? (
        <button type="button" className="dflow-delete" onClick={onDeleteInput}>
          Delete {removable === 1 ? "input" : `${removable} inputs`}
        </button>
      ) : null}
    </li>
  );
}

function StepFields({
  step,
  earlier,
  onChange,
}: {
  step: DressFlowStep;
  earlier: DressFlowStep[];
  onChange: (step: DressFlowStep) => void;
}) {
  switch (step.action) {
    case "auto_bikini":
      return (
        <>
          <label className="dflow-field">
            <span>Kind</span>
            <select
              value={step.kind}
              onChange={(event) => onChange({ ...step, kind: event.currentTarget.value === "lingerie" ? "lingerie" : "bikini" })}
            >
              <option value="bikini">Bikini</option>
              <option value="lingerie">Lingerie</option>
            </select>
          </label>
          <label className="dflow-field">
            <span>Count</span>
            <select
              value={step.count}
              onChange={(event) => {
                const count = Number(event.currentTarget.value) as 1 | 3 | 5;
                const { color: _color, ...rest } = step;
                onChange(count === 1 ? { ...step, count } : { ...rest, count });
              }}
            >
              {BIKINI_COUNTS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          {step.count === 1 ? (
            <label className="dflow-field">
              <span>Color</span>
              <select
                value={step.color ?? ""}
                onChange={(event) => {
                  const color = event.currentTarget.value;
                  const { color: _color, ...rest } = step;
                  onChange(color ? { ...rest, color } : rest);
                }}
              >
                <option value="">Any</option>
                {FLOW_COLORS.map((color) => (
                  <option key={color} value={color}>
                    {color}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="dflow-field dflow-check">
            <input
              type="checkbox"
              checked={Boolean(step.pose)}
              onChange={(event) => {
                const { pose: _pose, ...rest } = step;
                onChange(event.currentTarget.checked ? { ...rest, pose: true } : rest);
              }}
            />
            <span>New pose (a different one for each image)</span>
          </label>
        </>
      );
    case "cosplay":
      return (
        <>
          <label className="dflow-field">
            <span>Theme</span>
            <select value={step.theme} onChange={(event) => onChange({ ...step, theme: event.currentTarget.value })}>
              <option value="package">Package (one of each)</option>
              {COSPLAY_THEMES.map((theme) => (
                <option key={theme.id} value={theme.id}>
                  {theme.label}
                </option>
              ))}
            </select>
          </label>
          {step.theme !== "package" ? (
            <label className="dflow-field">
              <span>Count</span>
              <select
                value={step.count}
                onChange={(event) => onChange({ ...step, count: Number(event.currentTarget.value) as 1 | 2 | 3 })}
              >
                {COSPLAY_COUNTS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="dflow-field dflow-check">
            <input
              type="checkbox"
              checked={Boolean(step.neon)}
              onChange={(event) => {
                const { neon: _neon, ...rest } = step;
                onChange(event.currentTarget.checked ? { ...rest, neon: true } : rest);
              }}
            />
            <span>Neon</span>
          </label>
        </>
      );
    case "prompt_dress":
      return (
        <label className="dflow-field dflow-field-wide">
          <span>Clothes</span>
          <input
            type="text"
            value={step.text}
            placeholder="red evening dress"
            onChange={(event) => onChange({ ...step, text: event.currentTarget.value })}
          />
        </label>
      );
    case "pose":
      return <p className="dflow-step-count">New pose, same clothes.</p>;
    case "extract_person":
      return (
        <>
          <label className="dflow-field">
            <span>Engine</span>
            <select
              value={step.engine ?? "modnet"}
              onChange={(event) => {
                const engine = event.currentTarget.value as ExtractEngineId;
                const { engine: _engine, ...rest } = step;
                onChange(engine === "modnet" ? rest : { ...rest, engine });
              }}
            >
              {EXTRACT_ENGINES.map((engine) => (
                <option key={engine.id} value={engine.id}>
                  {engine.label}
                </option>
              ))}
            </select>
          </label>
          <p className="dflow-step-count">Cuts the person out. The background is removed.</p>
        </>
      );
    case "extract_clothes":
      return <p className="dflow-step-count">Keeps only the clothes. Use it on Extract person results.</p>;
    case "save_couple": {
      const chain = chainAbove(earlier, step.from);
      const pairWith = step.pair_with ?? "";
      const pairLabel = (id: string) => {
        if (id === FLOW_PHOTO) return "Photo";
        const at = earlier.findIndex((item) => item.id === id);
        return at < 0 ? id : `Step ${at + 1} (${stepLabel(earlier[at])})`;
      };
      return (
        <>
          <label className="dflow-field">
            <span>Before</span>
            <select
              value={pairWith}
              onChange={(event) => {
                const next = event.currentTarget.value;
                const { pair_with: _pairWith, ...rest } = step;
                onChange(next ? { ...rest, pair_with: next } : rest);
              }}
            >
              <option value="">Image it came from (skips deleted steps)</option>
              {chain.slice(1).map((id) => (
                <option key={id} value={id}>
                  {pairLabel(id)}
                </option>
              ))}
            </select>
          </label>
          <label className="dflow-field">
            <span>Middle</span>
            <select
              value={step.middle ?? ""}
              onChange={(event) => {
                const next = event.currentTarget.value;
                const { middle: _middle, ...rest } = step;
                onChange(next ? { ...rest, middle: next } : rest);
              }}
            >
              <option value="">None (2 pictures)</option>
              {chain
                .filter((id) => id !== FLOW_PHOTO)
                .map((id) => (
                  <option key={id} value={id}>
                    {pairLabel(id)}
                  </option>
                ))}
            </select>
          </label>
          <p className="dflow-step-count">
            Each couple: {pairLabel(coupleSource(earlier, step))} image,
            {step.middle ? ` then the ${pairLabel(step.middle)} image,` : ""} then the {pairLabel(step.from)} result
            made from it.
          </p>
        </>
      );
    }
  }
}
