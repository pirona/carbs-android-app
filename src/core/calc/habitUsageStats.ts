// SPDX-License-Identifier: GPL-3.0-or-later
// Feeds the Propositions screen's AI calls (aiMealSuggest.ts) with real, already-computed usage
// facts — never a guess — so the model classifies good/bad/overused from actual frequency data
// instead of inventing it. Only entries logged against a saved Habit (entry.habit_id set) count
// toward frequency: a one-off search/scan/AI food never saved as a habit isn't something to
// judge as "recurring", so it's deliberately excluded here rather than matched by label.
import type { Habit } from '../types';
import type { FoodLogHistoryEntry } from '../../storage/repos/foodLogHistoryRepo';
import { computeFoodMacros } from './food';
import { formatDateKey } from './date';

export interface HabitUsageStat {
  habit: Habit;
  timesLast7d: number;
  timesLast30d: number;
  lastLoggedDate: string | null;
  typicalKcal: number;
}

function daysAgo(referenceDate: Date, n: number): string {
  const d = new Date(referenceDate);
  d.setDate(d.getDate() - n);
  return formatDateKey(d);
}

export function computeHabitUsageStats(habits: Habit[], logHistory: FoodLogHistoryEntry[], referenceDate: Date): HabitUsageStat[] {
  const since7d = daysAgo(referenceDate, 7);
  const since30d = daysAgo(referenceDate, 30);

  // habit_id -> sorted dates it was logged on (across the whole 30-day window kept by
  // FoodLogHistoryRepo), built once instead of re-scanning logHistory per habit.
  const datesByHabit = new Map<string, string[]>();
  for (const day of logHistory) {
    for (const entry of day.entries) {
      if (!entry.habit_id) continue;
      const list = datesByHabit.get(entry.habit_id);
      if (list) list.push(day.date);
      else datesByHabit.set(entry.habit_id, [day.date]);
    }
  }

  return habits.map((habit) => {
    const dates = datesByHabit.get(habit.id) ?? [];
    const timesLast7d = dates.filter((d) => d >= since7d).length;
    const timesLast30d = dates.filter((d) => d >= since30d).length;
    const lastLoggedDate = dates.length > 0 ? dates.reduce((a, b) => (a > b ? a : b)) : null;
    return {
      habit,
      timesLast7d,
      timesLast30d,
      lastLoggedDate,
      typicalKcal: computeFoodMacros(habit.per100, habit.portion_g).kcal,
    };
  });
}

// How many distinct days actually have logged data, out of the up-to-30 kept by
// FoodLogHistoryRepo — a fresh install or a big gap means fewer days than the repo's cap, and
// the AI prompt uses this to hedge its confidence rather than treat a thin history as solid.
export function daysOfHistoryAvailable(logHistory: FoodLogHistoryEntry[]): number {
  return logHistory.length;
}
