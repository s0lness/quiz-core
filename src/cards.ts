import { Rating, State, type Grade } from "ts-fsrs";
import type { Io } from "./io";
import { createScheduler, type SCard, type Scheduler } from "./scheduler";
import { createStore, type Wire as WireOf } from "./store";

export const MASTERED_DAYS = 21;
export const SOLID_DAYS = 7;
export const BUCKETS = ["maîtrisé", "solide", "à revoir", "en apprentissage", "jamais vu"] as const;
export const GRADES: Grade[] = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy];

export type { SCard };
/** `intro`: local day of the first review. `del`: tombstone of a reset. */
export interface Rec { c?: SCard; intro?: string; del?: 1; ts: number }
export type RecState = Omit<Rec, "ts">;
export type Wire = WireOf<Rec>;
export interface Seen { id: string; stability: number; reps: number; lapses: number }
export interface Counts { due: number; fresh: number }

const F = createScheduler();

export const cardKey = (deck: string, mode: string, id: string): string => `${deck}:${mode}:${id}`;

export function today(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function fmtInterval(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(ms / 3_600_000);
  if (h < 24) return `${h} h`;
  const d = Math.round(ms / 86_400_000);
  if (d < 31) return `${d} j`;
  if (d < 365) return `${Math.round(d / 30.4)} mois`;
  const y = Math.round(d / 36.5) / 10;
  return `${String(y).replace(".", ",")} an${y >= 2 ? "s" : ""}`;
}

/** Due at its time, never early. */
export const isDue = (c: SCard, now: number): boolean => Date.parse(c.due) <= now;

export const retrievability = (c: SCard, now: number): number => F.recall(c, now);

export interface FsrsParams { retention?: number; weights?: readonly number[] }

export interface CardsOptions {
  /** storage key prefix: `<prefix>:fsrs`, `<prefix>:fsrs:dirty` */
  prefix: string;
  io: Io;
  /** a correct answer slower than `slowMs` is rated Hard, faster than `fastMs` Easy */
  slowMs: number;
  fastMs: number;
  /** read at every rating (target retention, FSRS weights); without them, the ts-fsrs defaults */
  params?: () => FsrsParams;
}

export function createCards({ prefix, io, slowMs, fastMs, params }: CardsOptions) {
  const store = createStore<Rec>({ storageKey: `${prefix}:fsrs`, io });
  let paramsKey = "", scheduler = F;
  const currentScheduler = (): Scheduler => {
    if (!params) return F;
    const p = params(), k = JSON.stringify([p.retention, p.weights]);
    if (k !== paramsKey) {
      paramsKey = k;
      scheduler = createScheduler(p);
    }
    return scheduler;
  };

  function live(key: string): SCard | null {
    const r = store.get(key);
    return r && !r.del && r.c ? r.c : null;
  }

  function gradeFor(ok: boolean, ms: number): Grade {
    if (!ok) return Rating.Again;
    if (ms > slowMs) return Rating.Hard;
    if (ms < fastMs) return Rating.Easy;
    return Rating.Good;
  }

  /** For a chosen grade (flashcards); pass the same `now` as previewIntervals to keep the interval shown. */
  function rateGrade(key: string, g: Grade, now = new Date()): Grade {
    const prev = live(key);
    const intro = prev ? (store.get(key)?.intro ?? today(now)) : today(now);
    store.set(key, { c: currentScheduler().next(prev, g, now), intro, ts: Date.now() });
    return g;
  }

  const rate = (key: string, ok: boolean, ms: number, now = new Date()): Grade => rateGrade(key, gradeFor(ok, ms), now);

  function previewIntervals(key: string, now = new Date()): Record<number, number> {
    const prev = live(key);
    const out: Record<number, number> = {};
    for (const g of GRADES) out[g] = Date.parse(currentScheduler().next(prev, g, now).due) - now.getTime();
    return out;
  }

  function counts(deck: string, mode: string, ids: string[]): Counts {
    const now = Date.now();
    let due = 0, fresh = 0;
    for (const id of ids) {
      const c = live(cardKey(deck, mode, id));
      if (!c) fresh++;
      else if (isDue(c, now)) due++;
    }
    return { due, fresh };
  }

  function nextDue(deck: string, mode: string, ids: string[]): Date | null {
    let min = Infinity;
    for (const id of ids) {
      const c = live(cardKey(deck, mode, id));
      if (c) min = Math.min(min, Date.parse(c.due));
    }
    return Number.isFinite(min) ? new Date(min) : null;
  }

  const mastered = (deck: string, mode: string, ids: string[]): number =>
    ids.filter((id) => (live(cardKey(deck, mode, id))?.stability ?? 0) >= MASTERED_DAYS).length;

  /** One bucket per card, the first that fits: never seen, mastered (as mastered), due (as counts), solid, learning. */
  function progress(deck: string, mode: string, ids: string[]): { buckets: number[]; seen: Seen[] } {
    const now = Date.now();
    const buckets = [0, 0, 0, 0, 0];
    const seen: Seen[] = [];
    for (const id of ids) {
      const c = live(cardKey(deck, mode, id));
      if (!c) { buckets[4]!++; continue; }
      seen.push({ id, stability: c.stability, reps: c.reps, lapses: c.lapses });
      const b = c.stability >= MASTERED_DAYS ? 0 : isDue(c, now) ? 2 : c.state === State.Review && c.stability >= SOLID_DAYS ? 1 : 3;
      buckets[b]!++;
    }
    return { buckets, seen };
  }

  /** Tombstones, so that the reset reaches the other devices instead of being resurrected. */
  function resetDeck(deck: string, modes: string[], ids: string[]): void {
    const ts = Date.now(), tombstones: [string, Rec][] = [];
    for (const mode of modes) for (const id of ids) {
      const k = cardKey(deck, mode, id);
      if (store.get(k)) tombstones.push([k, { del: 1, ts }]);
    }
    store.setMany(tombstones);
  }

  const { pending, markSent, mergeRemote, hasPending, wipeLocal, snapshot, restore, keyPrefix, entries } = store;
  /** The recall probability of a card now, with the current parameters. */
  const recall = (c: SCard, now: number): number => currentScheduler().recall(c, now);

  return {
    live, gradeFor, rate, rateGrade, previewIntervals, counts, nextDue, mastered, progress, resetDeck, recall,
    entries, snapshot, restore, keyPrefix, pending, markSent, mergeRemote, hasPending, wipeLocal,
  };
}

export type Cards = ReturnType<typeof createCards>;
