import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { api } from "../shared/api";
import { fetchGenerationCatalog, type GenerationModelInfo } from "../shared/generationModels";

type ThemeChoice = { id: string; label: string };

const PROMPT_MAX = 2000;
const COUNT_MAX = 10;

async function pollJob(jobId: string, count: number, noun: string) {
  const attempts = Math.max(180, count * 90);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise((resolve) => window.setTimeout(resolve, 1000));
    const next = await api<{ status: string; logs?: string[] }>(
      `/api/jobs/${encodeURIComponent(jobId)}`,
    );
    if (next.status === "succeeded") return;
    if (next.status === "failed" || next.status === "cancelled") {
      throw new Error(next.logs?.[next.logs.length - 1] || `Could not create the ${noun}`);
    }
  }
  throw new Error(`Creating the ${noun} timed out`);
}

export function NewBackgroundDialog({
  themes,
  request,
  onCreated,
  onFailed,
  createPath = "/api/gallery/backgrounds",
  noun = "background",
}: {
  themes: ThemeChoice[];
  request: { themeId: string; nonce: number } | null;
  onCreated: () => void;
  onFailed?: (message: string) => void;
  createPath?: string;
  noun?: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const titleId = useId();
  const [themeId, setThemeId] = useState("");
  const [modelId, setModelId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [count, setCount] = useState("1");
  const [models, setModels] = useState<GenerationModelInfo[]>([]);
  const [modelsError, setModelsError] = useState("");
  const themeLabel = themes.find((theme) => theme.id === themeId)?.label ?? "";
  const plural = noun === "dress" ? "dresses" : `${noun}s`;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchGenerationCatalog()
      .then((catalog) => {
        if (cancelled) return;
        const imageModels = catalog.models
          .filter((model) => model.role === "source_image" && model.enabled)
          .sort((a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label));
        setModels(imageModels);
        setModelId((current) => current || imageModels[0]?.id || "");
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setModelsError(err instanceof Error ? err.message : "Could not load image models");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!request) return;
    setThemeId(request.themeId);
    setPrompt("");
    setCount("1");
    setError("");
    dialogRef.current?.showModal();
  }, [request]);

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    setBusy(true);
    setError("");
    try {
      const howMany = Number(count);
      const job = await api<{ id: string }>(createPath, {
        method: "POST",
        body: JSON.stringify({
          theme_id: themeId,
          image_model: modelId,
          prompt: howMany === 1 ? prompt.trim() : "",
          count: howMany,
        }),
      });
      try {
        await pollJob(job.id, howMany, noun);
      } catch (err) {
        const message = err instanceof Error ? err.message : `Could not create the ${noun}`;
        onCreated();
        onFailed?.(message);
        dialogRef.current?.close();
        return;
      }
      dialogRef.current?.close();
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not create the ${noun}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="asset-gallery-dialog"
      aria-labelledby={titleId}
      closedby="any"
    >
      <h1 id={titleId}>Create with AI</h1>
      <form
        className="asset-gallery-form"
        aria-labelledby={titleId}
        onSubmit={(event) => void onSubmit(event)}
      >
        <label>
          Theme
          <select
            name="theme"
            value={themeId}
            required
            disabled={busy}
            onChange={(event) => setThemeId(event.target.value)}
          >
            <option value="" disabled>
              Choose a theme
            </option>
            {themes.map((theme) => (
              <option key={theme.id} value={theme.id}>
                {theme.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Model
          <select
            name="model"
            value={modelId}
            required
            disabled={busy || models.length === 0}
            autoFocus
            onChange={(event) => setModelId(event.target.value)}
          >
            {models.length === 0 ? <option value="">No image models yet</option> : null}
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.label}
              </option>
            ))}
          </select>
        </label>
        {modelsError ? <p className="asset-gallery-status">{modelsError}</p> : null}
        <label htmlFor={`${titleId}-count`}>
          How many
          <input
            id={`${titleId}-count`}
            name="count"
            type="number"
            inputMode="numeric"
            autoComplete="off"
            min={1}
            max={COUNT_MAX}
            step={1}
            required
            value={count}
            disabled={busy}
            aria-describedby={`${titleId}-count-help`}
            onChange={(event) => setCount(event.target.value)}
          />
        </label>
        <p id={`${titleId}-count-help`} className="asset-gallery-status">
          1 to 10 at a time.
        </p>
        {Number(count) === 1 ? (
          <label>
            Prompt
            <textarea
              name="prompt"
              value={prompt}
              maxLength={PROMPT_MAX}
              rows={4}
              disabled={busy}
              placeholder="Optional. Leave empty for the variations."
              onChange={(event) => {
                setPrompt(event.target.value);
                if (error) setError("");
              }}
            />
          </label>
        ) : (
          <p className="asset-gallery-status">
            {themeLabel
              ? `Each ${themeLabel} ${noun} uses a different variation.`
              : `Each ${noun} uses a different variation.`}
          </p>
        )}
        {busy ? (
          <p className="asset-gallery-status" role="status">
            {Number(count) > 1 ? `Creating ${count} ${plural}…` : `Creating the ${noun}…`}
          </p>
        ) : null}
        {error ? (
          <p ref={errorRef} className="asset-gallery-status" role="alert" tabIndex={-1}>
            {error}
          </p>
        ) : null}
        <div className="asset-gallery-form-actions">
          <button type="button" disabled={busy} onClick={() => dialogRef.current?.close()}>
            Cancel
          </button>
          <button type="submit" disabled={busy || models.length === 0}>
            {busy ? "Creating…" : Number(count) > 1 ? `Create ${count}` : "Create"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
