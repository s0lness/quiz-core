import { dateChrono, defineScheduler, State, type Grade } from "ts-fsrs";
import {
  schedulerDesiredRetentionMiddleware, schedulerFuzzingMiddleware, schedulerLearningStepsMiddleware,
  schedulerMaximumIntervalMiddleware, schedulerMonotonicIntervalMiddleware, schedulerScheduledDaysMiddleware,
  schedulerStatsMiddleware,
} from "ts-fsrs/middlewares";
import { FSRS7_DEFAULT_WEIGHTS, FSRS7Model } from "ts-fsrs/models/fsrs-7";

export interface SCard {
  due: string;
  stability: number;
  difficulty: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  state: State;
  last_review?: string;
  traces?: [slow: number, fast: number];
}

export interface SchedulerOptions {
  retention?: number;
  weights?: readonly number[];
  steps?: boolean;
  fuzz?: boolean;
  maxDays?: number;
}

const DAY = 86_400_000;
const definition = defineScheduler({ model: FSRS7Model, chrono: dateChrono }).use(
  schedulerDesiredRetentionMiddleware, schedulerFuzzingMiddleware, schedulerStatsMiddleware, schedulerScheduledDaysMiddleware,
  schedulerLearningStepsMiddleware, schedulerMaximumIntervalMiddleware, schedulerMonotonicIntervalMiddleware,
);

const memory = (c: SCard) => ({ stability: c.traces?.[0] ?? c.stability, stabilityFast: c.traces?.[1] ?? c.stability, difficulty: c.difficulty });

export function createScheduler({ retention = 0.9, weights = FSRS7_DEFAULT_WEIGHTS, steps = true, fuzz = true, maxDays = 365 }: SchedulerOptions = {}) {
  const s = definition.create({
    config: {
      fractionalDays: true, weights: [...weights], enableShortTerm: steps, desiredRetention: retention,
      learningSteps: ["1m", "10m"], relearningSteps: ["10m"], allowModelOverride: false, enableFuzz: fuzz, maximumInterval: maxDays,
    },
  });

  function next(prev: SCard | null, grade: Grade, now: Date): SCard {
    const card = prev
      ? {
        ...memory(prev), state: prev.state, dueAt: new Date(prev.due), lastReviewAt: prev.last_review ? new Date(Math.min(Date.parse(prev.last_review), now.getTime())) : null,
        scheduleStatus: prev.state === State.New ? "new" as const : prev.state === State.Review ? "review" as const : "learning" as const,
        cardId: `${prev.due}${prev.stability}`, reps: prev.reps, lapses: prev.lapses, scheduledDays: 0, learningStep: prev.learning_steps,
      }
      : s.newCard({ now, cardId: now.toISOString() });
    const c = s.review({ card, grade, now }).card;
    const due = steps ? c.dueAt : new Date(now.getTime() + Math.max(1, Math.round(c.scheduledDays)) * DAY);
    return {
      due: due.toISOString(), stability: s.model.nextInterval(c, 0.9), difficulty: c.difficulty, learning_steps: c.learningStep,
      reps: c.reps, lapses: c.lapses, state: steps ? c.state : State.Review, last_review: now.toISOString(), traces: [c.stability, c.stabilityFast],
    };
  }

  const recall = (c: SCard, now: number): number =>
    c.last_review ? s.model.forgettingCurve(memory(c), Math.max(0, (now - Date.parse(c.last_review)) / DAY)) : 0;

  return { next, recall };
}
export type Scheduler = ReturnType<typeof createScheduler>;
