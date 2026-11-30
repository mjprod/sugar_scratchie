import { PHOTO_SYMBOL_POINT_COUNT, SYMBOL_POINT_COUNT } from "../scratch/meshGeometry";

export const TOP_SYMBOL_COUNT = 6;
/** Symbol catalog size (ids 01-16); photo scratch draws from all of them. */
export const SYMBOL_TYPE_COUNT = 16;
/** Motion cards draw symbol types from the first 12 catalog slots. */
export const MOTION_SYMBOL_TYPE_COUNT = 12;
export const PHOTO_SYMBOL_TYPE_COUNT = 16;
export const MOTION_BODY_SYMBOL_COUNT = SYMBOL_POINT_COUNT;
export const PHOTO_BODY_SYMBOL_COUNT = PHOTO_SYMBOL_POINT_COUNT;
export const BODY_SYMBOL_COUNT = MOTION_BODY_SYMBOL_COUNT;

export type SymbolCardKind = "motion" | "photo";

/** Matches → prize units (photo scratches or diamonds). */
const PRIZE_BY_MATCHES: ReadonlyArray<number> = [0, 0, 0, 1, 2, 3, 5];

export type PrizeMode = "photo_scratches" | "diamonds";

export type MatchGameOutcome = {
  matches: number;
  prize: number;
  result: "win" | "lose";
};

export type HuntPhase = "bar" | "hunt" | "hidden";

/**
 * Where the player is in a body-symbol card: scratching the top foil bar,
 * hunting symbols on the photo, or neither. Gates the frame progress stroke.
 */
export function resolveHuntPhase(options: {
  active: boolean;
  topBarPhase: "center" | "docked" | "showcase";
  found: number;
  total?: number;
}): HuntPhase {
  const total = options.total ?? BODY_SYMBOL_COUNT;
  if (!options.active) return "hidden";
  if (options.topBarPhase === "showcase") return "hidden";
  if (options.topBarPhase === "center") return "bar";
  if (options.found >= total) return "hidden";
  return "hunt";
}

export type HuntHintCycle = {
  /** Symbol index currently held, or -1 when nothing is showing. */
  index: number;
  shownAt: number;
  phase: "show" | "gap";
};

/** Next unfound symbol index after `afterIndex`, wrapping. -1 when all found. */
export function pickNextUnfoundSymbol(
  revealed: readonly boolean[],
  afterIndex: number,
): number {
  const unfound: number[] = [];
  for (let i = 0; i < revealed.length; i += 1) {
    if (!revealed[i]) unfound.push(i);
  }
  if (unfound.length === 0) return -1;
  const next = unfound.find((i) => i > afterIndex);
  return next ?? unfound[0];
}

/**
 * Step the one-at-a-time hint cycle: hold a mark for `dwellMs`, pause `gapMs`,
 * then ring the next unfound one. Never more than one hint on screen, so the
 * card stays a hunt rather than a map. Mutates `cycle` in place — the render
 * loop calls this every frame. Returns the index to ring, or -1 for none.
 */
export function advanceHuntHintCycle(
  cycle: HuntHintCycle,
  options: {
    now: number;
    revealed: readonly boolean[];
    eligible: boolean;
    dwellMs: number;
    gapMs: number;
  },
): number {
  const { now, revealed, eligible, dwellMs, gapMs } = options;
  if (!eligible) {
    cycle.index = -1;
    cycle.shownAt = 0;
    cycle.phase = "show";
    return -1;
  }
  if (cycle.phase === "gap") {
    if (now - cycle.shownAt >= gapMs) {
      cycle.index = pickNextUnfoundSymbol(revealed, cycle.index);
      cycle.shownAt = now;
      cycle.phase = "show";
    }
  } else if (cycle.index < 0) {
    cycle.index = pickNextUnfoundSymbol(revealed, -1);
    cycle.shownAt = now;
    cycle.phase = "show";
  } else if (revealed[cycle.index]) {
    // Found while showing — clear, then gap before the next mark.
    cycle.phase = "gap";
    cycle.shownAt = now;
  } else if (now - cycle.shownAt >= dwellMs) {
    cycle.phase = "gap";
    cycle.shownAt = now;
  }
  return cycle.phase === "show" ? cycle.index : -1;
}

export type ScratchOutcome =
  | "scratching"
  | "photo-card"
  | "diamond"
  | "no-match";

/**
 * What a finished card produced. "no-match" is a resolved outcome, not a
 * failure — it only applies once the scratch itself is complete, never while
 * the player still has surface left to uncover.
 */
export function resolveScratchOutcome(options: {
  scratchCompleted: boolean;
  photoCardFound: boolean;
  diamondFound: boolean;
}): ScratchOutcome {
  if (!options.scratchCompleted) return "scratching";
  if (options.photoCardFound) return "photo-card";
  if (options.diamondFound) return "diamond";
  return "no-match";
}

export type SymbolTypeEntry = {
  src: string;
  label: string;
  /** False while a catalog slot has no uploaded .lottie yet; never rolled into a round. */
  ready?: boolean;
};

export const DEFAULT_SYMBOL_TYPES: SymbolTypeEntry[] = [
  { src: "/lotties/01-Heart.lottie", label: "Heart" },
  { src: "/lotties/02-Lock.lottie", label: "Lock" },
  { src: "/lotties/03-GemDiamond.lottie", label: "Gem" },
  { src: "/lotties/04-Star.lottie", label: "Star" },
  { src: "/lotties/05-Diamond.lottie", label: "Diamond" },
  { src: "/lotties/06-Magnet.lottie", label: "Magnet" },
  { src: "/lotties/07-Crown.lottie", label: "Crown" },
  { src: "/lotties/08-Gold%20Coins.lottie", label: "Gold Coins" },
  { src: "/lotties/09-Key.lottie", label: "Key" },
  { src: "/lotties/10-Treasure%20Chest.lottie", label: "Treasure Chest" },
  { src: "/lotties/11-Diamond%20Cards.lottie", label: "Diamond Cards" },
  { src: "/lotties/12-WinnerTrophy.lottie", label: "Trophy" },
  // Photo-scratch-only slots until a .lottie is uploaded on the Symbols page.
  { src: "/lotties/13-Symbol%2013.lottie", label: "Symbol 13", ready: false },
  { src: "/lotties/14-Symbol%2014.lottie", label: "Symbol 14", ready: false },
  { src: "/lotties/15-Symbol%2015.lottie", label: "Symbol 15", ready: false },
  { src: "/lotties/16-Symbol%2016.lottie", label: "Symbol 16", ready: false },
];

/** Live catalog used by the match game (mutated when index loads / admin saves). */
export const SYMBOL_TYPES: SymbolTypeEntry[] = DEFAULT_SYMBOL_TYPES.map((entry) => ({
  ...entry,
}));

type CatalogRow = {
  id?: string;
  file?: string;
  label?: string;
  src?: string;
  updated_at?: number;
  ready?: boolean;
};

function encodeLottiePath(file: string, updatedAt = 0): string {
  const encoded = encodeURIComponent(file);
  const base = `/lotties/${encoded}`;
  if (updatedAt > 0) return `${base}?v=${Math.floor(updatedAt)}`;
  return base;
}

function rowsToEntries(rows: CatalogRow[]): SymbolTypeEntry[] | null {
  if (!Array.isArray(rows) || rows.length < MOTION_SYMBOL_TYPE_COUNT) return null;
  const byId = new Map<string, CatalogRow>();
  for (const row of rows) {
    if (row && typeof row.id === "string") byId.set(row.id, row);
  }
  const next: SymbolTypeEntry[] = [];
  for (let i = 0; i < SYMBOL_TYPE_COUNT; i += 1) {
    const id = String(i + 1).padStart(2, "0");
    const row = byId.get(id) ?? rows[i];
    if (!row) {
      if (i < MOTION_SYMBOL_TYPE_COUNT) return null;
      next.push({ ...DEFAULT_SYMBOL_TYPES[i]!, ready: false });
      continue;
    }
    const label =
      typeof row.label === "string" && row.label.trim()
        ? row.label.trim()
        : DEFAULT_SYMBOL_TYPES[i]!.label;
    const updatedAt =
      typeof row.updated_at === "number" && Number.isFinite(row.updated_at)
        ? row.updated_at
        : 0;
    let src =
      typeof row.src === "string" && row.src.trim()
        ? row.src.trim()
        : typeof row.file === "string" && row.file.trim()
          ? encodeLottiePath(row.file.trim(), updatedAt)
          : DEFAULT_SYMBOL_TYPES[i]!.src;
    if (updatedAt > 0 && !src.includes("?v=")) {
      src = `${src}${src.includes("?") ? "&" : "?"}v=${Math.floor(updatedAt)}`;
    }
    next.push({ src, label, ready: row.ready !== false });
  }
  return next;
}

export function applySymbolCatalog(rows: CatalogRow[]): boolean {
  const next = rowsToEntries(rows);
  if (!next) return false;
  for (let i = 0; i < SYMBOL_TYPE_COUNT; i += 1) {
    SYMBOL_TYPES[i] = next[i]!;
  }
  return true;
}

let loadPromise: Promise<boolean> | null = null;

/** Fetch `/api/symbols` (JSON fallback) and update SYMBOL_TYPES. */
export async function loadSymbolTypes(): Promise<boolean> {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      try {
        const response = await fetch("/api/symbols", { cache: "no-store" });
        if (response.ok) {
          const data = (await response.json()) as { symbols?: CatalogRow[] };
          if (applySymbolCatalog(Array.isArray(data.symbols) ? data.symbols : [])) {
            return true;
          }
        }
      } catch {
        // fall through to static mirror
      }
      try {
        const response = await fetch("/lotties/index.json", { cache: "no-store" });
        if (!response.ok) return false;
        const data = (await response.json()) as { symbols?: CatalogRow[] };
        return applySymbolCatalog(Array.isArray(data.symbols) ? data.symbols : []);
      } catch {
        return false;
      }
    } finally {
      loadPromise = null;
    }
  })();
  return loadPromise;
}

function randomSymbolIds(count: number, pool: readonly number[]): number[] {
  return Array.from(
    { length: count },
    () => pool[Math.floor(Math.random() * pool.length)]!,
  );
}

/** Symbol type ids a round may roll. Photo skips slots with no animation yet. */
function symbolPool(kind: SymbolCardKind): number[] {
  const size =
    kind === "photo" ? PHOTO_SYMBOL_TYPE_COUNT : MOTION_SYMBOL_TYPE_COUNT;
  const ids: number[] = [];
  for (let i = 0; i < size; i += 1) {
    if (kind === "motion" || SYMBOL_TYPES[i]?.ready !== false) ids.push(i);
  }
  return ids.length > 0
    ? ids
    : Array.from({ length: MOTION_SYMBOL_TYPE_COUNT }, (_, i) => i);
}

export function buildTopSymbols(kind: SymbolCardKind = "motion"): number[] {
  return randomSymbolIds(TOP_SYMBOL_COUNT, symbolPool(kind));
}

export function buildBodySymbols(kind: SymbolCardKind = "motion"): number[] {
  const count =
    kind === "photo" ? PHOTO_BODY_SYMBOL_COUNT : MOTION_BODY_SYMBOL_COUNT;
  return randomSymbolIds(count, symbolPool(kind));
}

/** Pair-off: each top symbol consumes one matching body symbol (once). */
export function countMatches(top: number[], body: number[]): number {
  const bodyCounts = new Array(SYMBOL_TYPE_COUNT).fill(0);
  for (const id of body) {
    if (id >= 0 && id < SYMBOL_TYPE_COUNT) bodyCounts[id] += 1;
  }
  let matches = 0;
  for (const id of top) {
    if (id < 0 || id >= SYMBOL_TYPE_COUNT) continue;
    if (bodyCounts[id] > 0) {
      bodyCounts[id] -= 1;
      matches += 1;
    }
  }
  return matches;
}

/**
 * Which top-bar slots light up during the hunt: each revealed body symbol of
 * type T claims one still-dark top slot of type T (left-to-right).
 */
export function matchedTopSlots(
  top: number[],
  body: number[],
  bodyRevealed: readonly boolean[],
): boolean[] {
  const bodyCounts = new Array(SYMBOL_TYPE_COUNT).fill(0);
  const n = Math.min(body.length, bodyRevealed.length);
  for (let i = 0; i < n; i += 1) {
    if (!bodyRevealed[i]) continue;
    const id = body[i];
    if (id >= 0 && id < SYMBOL_TYPE_COUNT) bodyCounts[id] += 1;
  }
  const matched = Array.from({ length: TOP_SYMBOL_COUNT }, () => false);
  for (let i = 0; i < TOP_SYMBOL_COUNT; i += 1) {
    const id = top[i];
    if (id === undefined || id < 0 || id >= SYMBOL_TYPE_COUNT) continue;
    if (bodyCounts[id] > 0) {
      bodyCounts[id] -= 1;
      matched[i] = true;
    }
  }
  return matched;
}

/**
 * Sticky per-body-find hit flags: true when that reveal claimed a top slot.
 * Matches `playBodyFindSounds` order so icons never flip hit↔miss later.
 */
export function applyBodyFindHits(
  top: number[],
  body: number[],
  revealedBefore: readonly boolean[],
  newlyRevealed: readonly number[],
  previousHits: readonly boolean[],
): boolean[] {
  const hits = previousHits.slice();
  while (hits.length < body.length) hits.push(false);
  const revealed = revealedBefore.slice();
  for (const index of newlyRevealed) {
    if (index < 0 || index >= body.length) continue;
    const before = matchedTopSlots(top, body, revealed).filter(Boolean).length;
    revealed[index] = true;
    const after = matchedTopSlots(top, body, revealed).filter(Boolean).length;
    hits[index] = after > before;
  }
  return hits;
}

/** Next still-open top slot of this type (left-to-right), or -1. */
export function claimNextTopSlot(
  top: number[],
  typeId: number,
  alreadyClaimed: readonly boolean[],
): number {
  if (typeId < 0 || typeId >= SYMBOL_TYPE_COUNT) return -1;
  const n = Math.min(TOP_SYMBOL_COUNT, top.length);
  for (let i = 0; i < n; i += 1) {
    if (alreadyClaimed[i]) continue;
    if (top[i] === typeId) return i;
  }
  return -1;
}

export function prizeForMatches(matches: number): number {
  const clamped = Math.max(0, Math.min(TOP_SYMBOL_COUNT, Math.floor(matches)));
  return PRIZE_BY_MATCHES[clamped] ?? 0;
}

export function resolveMatchGame(
  top: number[],
  body: number[],
): MatchGameOutcome {
  const matches = countMatches(top, body);
  const prize = prizeForMatches(matches);
  return {
    matches,
    prize,
    result: prize > 0 ? "win" : "lose",
  };
}

export function prizeLabel(mode: PrizeMode, prize: number): string {
  if (prize <= 0) return "No win";
  if (mode === "diamonds") {
    return prize === 1 ? "You won 1 diamond" : `You won ${prize} diamonds`;
  }
  return prize === 1
    ? "You won 1 photo scratch"
    : `You won ${prize} photo scratches`;
}

export function matchResultDetail(outcome: MatchGameOutcome, mode: PrizeMode) {
  if (outcome.prize <= 0) {
    return `${outcome.matches} match${outcome.matches === 1 ? "" : "es"} — no prize.`;
  }
  return `${outcome.matches} match${outcome.matches === 1 ? "" : "es"} — ${prizeLabel(mode, outcome.prize)}.`;
}
