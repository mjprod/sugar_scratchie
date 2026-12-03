import { api } from "../shared/api";
import { PHOTO_SYMBOL_POINT_COUNT, SYMBOL_POINT_COUNT } from "../meshGeometry";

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
  // Encode each path segment so nested group folders stay as /lotties/group/file.
  const encoded = file
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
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

/** Fetch `/api/symbols` (fallback: `/lotties/index.json`) and update SYMBOL_TYPES. */
export async function loadSymbolTypes(): Promise<boolean> {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      try {
        const data = await api<{ symbols?: CatalogRow[] }>("/api/symbols");
        if (applySymbolCatalog(Array.isArray(data.symbols) ? data.symbols : [])) {
          return true;
        }
      } catch {
        // fall through to static mirror
      }
      try {
        const response = await fetch("/lotties/index.json", { cache: "no-store" });
        if (response.ok) {
          const data = (await response.json()) as { symbols?: CatalogRow[] };
          if (applySymbolCatalog(Array.isArray(data.symbols) ? data.symbols : [])) {
            return true;
          }
        }
      } catch {
        return false;
      }
      return false;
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

/**
 * Body-symbol count a photo mesh can hunt.
 * New cards place 16 points. Cards published before that still have 12,
 * and a point dropped while parsing lands in between. Shorter or longer
 * lists are unfinished meshes and must not start a hunt.
 */
export function photoHuntSymbolCount(pointCount: number): number {
  if (
    Number.isInteger(pointCount) &&
    pointCount >= MOTION_BODY_SYMBOL_COUNT &&
    pointCount <= PHOTO_BODY_SYMBOL_COUNT
  ) {
    return pointCount;
  }
  return 0;
}

/** A photo symbol is placed once, twice, or three times. Three share one color. */
export const PHOTO_SYMBOL_REPEAT_MAX = 3;
/** Only these bubble arts exist — never assign more triples than this or colors collide. */
export const COLOR_BUBBLE_SLOTS = ["blue", "green", "pink", "orange"] as const;

function shuffleIds(ids: number[]): number[] {
  const next = ids.slice();
  for (let i = next.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const swap = next[i]!;
    next[i] = next[j]!;
    next[j] = swap;
  }
  return next;
}

function countTriples(sizes: readonly number[]): number {
  return sizes.filter((size) => size === PHOTO_SYMBOL_REPEAT_MAX).length;
}

/**
 * At most one triple per bubble color, and never more groups than symbol types.
 * A spare type can take the split 2 + 1. With no spare type, the extra copy
 * moves onto a group that will not itself become a triple — a new group would
 * wrap onto an earlier type and rebuild the triple just removed.
 */
function limitTripleGroups(
  sizes: number[],
  maxTriples: number = COLOR_BUBBLE_SLOTS.length,
  maxGroups: number = sizes.length,
): number[] {
  const next = sizes.slice();
  while (countTriples(next) > maxTriples) {
    const tripleAt = next.findIndex((size) => size === PHOTO_SYMBOL_REPEAT_MAX);
    if (tripleAt === -1) break;

    if (next.length < maxGroups) {
      next[tripleAt] = 2;
      next.push(1);
      continue;
    }

    const absorbAt = next.findIndex(
      (size, index) =>
        index !== tripleAt && size !== 2 && size !== PHOTO_SYMBOL_REPEAT_MAX,
    );
    if (absorbAt !== -1) {
      next[tripleAt] = 2;
      next[absorbAt] = next[absorbAt]! + 1;
      continue;
    }

    const otherTriple = next.findIndex(
      (size, index) => index !== tripleAt && size === PHOTO_SYMBOL_REPEAT_MAX,
    );
    if (otherTriple !== -1) {
      next[tripleAt] = PHOTO_SYMBOL_REPEAT_MAX + 1;
      next[otherTriple] = 2;
      continue;
    }

    const pair = next.findIndex((size, index) => index !== tripleAt && size === 2);
    if (pair !== -1) {
      next[tripleAt] = PHOTO_SYMBOL_REPEAT_MAX + 1;
      next[pair] = 1;
      continue;
    }

    break;
  }
  return next;
}

/** Split `count` slots into groups of 1, 2, or 3, never more groups than `typeCount`. */
function partitionPhotoRepeats(count: number, typeCount: number): number[] {
  const sizes: number[] = [];
  let left = count;
  const types = Math.max(1, typeCount);
  while (left > 0 && sizes.length < types) {
    const groupsLeft = types - sizes.length;
    const minSize = Math.max(1, left - (groupsLeft - 1) * PHOTO_SYMBOL_REPEAT_MAX);
    const maxSize = Math.min(PHOTO_SYMBOL_REPEAT_MAX, left);
    let size = maxSize;
    if (minSize < PHOTO_SYMBOL_REPEAT_MAX && left > PHOTO_SYMBOL_REPEAT_MAX) {
      const roll = Math.random();
      const pick = roll < 0.4 ? 1 : roll < 0.7 ? 2 : 3;
      size = Math.min(maxSize, Math.max(minSize, pick));
    }
    const triplesSoFar = sizes.filter((s) => s === PHOTO_SYMBOL_REPEAT_MAX).length;
    if (size === PHOTO_SYMBOL_REPEAT_MAX && triplesSoFar >= COLOR_BUBBLE_SLOTS.length) {
      // minSize is already 3 on a tight pack. Putting it back would skip the cap.
      size = Math.min(2, maxSize);
    }
    sizes.push(size);
    left -= size;
  }
  while (left > 0) {
    const at = sizes.findIndex((size) => size < PHOTO_SYMBOL_REPEAT_MAX);
    if (at === -1) break;
    const triplesSoFar = sizes.filter((s) => s === PHOTO_SYMBOL_REPEAT_MAX).length;
    if (
      sizes[at] === 2 &&
      triplesSoFar >= COLOR_BUBBLE_SLOTS.length
    ) {
      const other = sizes.findIndex(
        (size, i) => i !== at && size < 2,
      );
      if (other === -1) break;
      sizes[other] = sizes[other]! + 1;
      left -= 1;
      continue;
    }
    sizes[at] = sizes[at]! + 1;
    left -= 1;
  }
  while (left > 0 && sizes.length > 0) {
    let at = 0;
    for (let i = 1; i < sizes.length; i += 1) {
      if (sizes[i]! < sizes[at]!) at = i;
    }
    sizes[at] = sizes[at]! + 1;
    left -= 1;
  }
  return limitTripleGroups(sizes, COLOR_BUBBLE_SLOTS.length, types);
}

/** Photo body: each symbol appears 1–3 times. Motion stays a free roll. */
export function buildPhotoBodySymbols(
  count: number,
  pool: readonly number[] = symbolPool("photo"),
): number[] {
  const types = shuffleIds(pool.length > 0 ? [...pool] : [0]);
  const sizes = partitionPhotoRepeats(count, types.length);
  const symbols: number[] = [];
  sizes.forEach((size, group) => {
    const typeId = types[group];
    if (typeId === undefined) return;
    for (let n = 0; n < size; n += 1) symbols.push(typeId);
  });
  return shuffleIds(symbols);
}

/**
 * Symbol types that appear exactly three times, in the order their first
 * copy sits on the body. Each gets a unique bubble color (no palette wrap).
 */
export function tripleBubbleColors(body: readonly number[]): Map<number, string> {
  const counts = new Map<number, number>();
  const firstAt = new Map<number, number>();
  body.forEach((id, index) => {
    counts.set(id, (counts.get(id) ?? 0) + 1);
    if (!firstAt.has(id)) firstAt.set(id, index);
  });
  const triples = [...counts.entries()]
    .filter(([, count]) => count === PHOTO_SYMBOL_REPEAT_MAX)
    .sort((a, b) => (firstAt.get(a[0]) ?? 0) - (firstAt.get(b[0]) ?? 0));
  const colors = new Map<number, string>();
  triples.forEach(([typeId], index) => {
    const slot = COLOR_BUBBLE_SLOTS[index];
    if (slot) colors.set(typeId, slot);
  });
  return colors;
}

export type ColorSequence = {
  /** Symbol type in play, or null when any set may start. One color per set. */
  typeId: number | null;
  /** How many copies of that symbol have been tapped. */
  step: number;
  /** Symbol types whose three copies are finished. */
  done: readonly number[];
};

export const EMPTY_COLOR_SEQUENCE: ColorSequence = {
  typeId: null,
  step: 0,
  done: [],
};

/**
 * Tap any remaining copy of the same-color set in play. A different color does
 * not advance. Returns null when the tap does not count — caller treats that
 * as a wrong tap. Colors are unique per set (see COLOR_BUBBLE_SLOTS).
 */
export function clickColorSequence(
  body: readonly number[],
  colors: ReadonlyMap<number, string>,
  sequence: ColorSequence,
  index: number,
): ColorSequence | null {
  const typeId = body[index];
  if (typeId === undefined) return null;
  if (!colors.has(typeId) || sequence.done.includes(typeId)) return null;
  if (sequence.typeId !== null && sequence.typeId !== typeId) return null;
  const step = sequence.typeId === typeId ? sequence.step + 1 : 1;
  let copies = 0;
  for (const id of body) if (id === typeId) copies += 1;
  if (step >= copies) {
    return { typeId: null, step: 0, done: [...sequence.done, typeId] };
  }
  return { typeId, step, done: sequence.done };
}

/** Drop in-progress taps; finished sets in `done` stay. */
export function clearInProgressSequence(sequence: ColorSequence): ColorSequence {
  if (sequence.typeId === null && sequence.step === 0) return sequence;
  return { typeId: null, step: 0, done: sequence.done };
}

/**
 * Mark every body copy of `typeId` as popped. Used so a wrong-color tap removes
 * the whole set with a single error pop.
 */
export function popEntireColorSet(
  body: readonly number[],
  popped: readonly boolean[],
  typeId: number,
): boolean[] {
  const next = popped.slice();
  body.forEach((id, index) => {
    if (id === typeId) next[index] = true;
  });
  return next;
}

/** Un-mark clicked copies of an interrupted in-progress set so it can restart. */
export function unclickColorSet(
  body: readonly number[],
  clicked: readonly boolean[],
  typeId: number,
): boolean[] {
  const next = clicked.slice();
  body.forEach((id, index) => {
    if (id === typeId) next[index] = false;
  });
  return next;
}

/**
 * Triple sets that can no longer finish because one of their copies popped
 * after a wrong tap. Finished sets are never lost.
 */
export function lostColorSets(
  body: readonly number[],
  colors: ReadonlyMap<number, string>,
  popped: readonly boolean[],
  done: readonly number[],
): Set<number> {
  const lost = new Set<number>();
  popped.forEach((isPopped, index) => {
    const typeId = body[index];
    if (!isPopped || typeId === undefined) return;
    if (colors.has(typeId) && !done.includes(typeId)) lost.add(typeId);
  });
  return lost;
}

export function outcomeForColorSets(completed: number): MatchGameOutcome {
  const prize = prizeForMatches(completed);
  return {
    matches: completed,
    prize,
    result: prize > 0 ? "win" : "lose",
  };
}

export function buildBodySymbols(
  kind: SymbolCardKind = "motion",
  count?: number,
): number[] {
  const total =
    count ??
    (kind === "photo" ? PHOTO_BODY_SYMBOL_COUNT : MOTION_BODY_SYMBOL_COUNT);
  if (kind === "photo") return buildPhotoBodySymbols(total);
  return randomSymbolIds(total, symbolPool(kind));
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
