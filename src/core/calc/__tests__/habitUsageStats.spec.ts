// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { computeHabitUsageStats, daysOfHistoryAvailable } from '../habitUsageStats';
import type { Habit, LogEntry } from '../../types';
import type { FoodLogHistoryEntry } from '../../../storage/repos/foodLogHistoryRepo';

function habit(id: string, per100 = { kcal: 200, protein_g: 10, fat_g: 5, carb_g: 20 }, portion_g = 100): Habit {
  return {
    id,
    label: id,
    off_code: null,
    source: 'manual',
    portion_g,
    per100,
    day_type_tag: null,
    meal_slot: null,
    updated_at: 0,
  };
}

function entry(habitId: string | null, label = habitId ?? 'ad-hoc'): LogEntry {
  return {
    entry_id: `${label}-${Math.random()}`,
    habit_id: habitId,
    label,
    portion_g: 100,
    per100: { kcal: 0, protein_g: 0, fat_g: 0, carb_g: 0 },
    kcal: 0,
    protein_g: 0,
    fat_g: 0,
    carb_g: 0,
    source: 'manual',
    updated_at: 0,
    meal_slot: 'dejeuner',
  };
}

const REF = new Date(2026, 7, 31); // 2026-08-31

describe('computeHabitUsageStats', () => {
  it('counts occurrences within the 7d and 30d windows separately', () => {
    const h = habit('rice');
    const history: FoodLogHistoryEntry[] = [
      { date: '2026-08-31', entries: [entry('rice')] }, // today, in both windows
      { date: '2026-08-26', entries: [entry('rice')] }, // 5d ago, in both windows
      { date: '2026-08-15', entries: [entry('rice')] }, // 16d ago, only in 30d window
      { date: '2026-07-01', entries: [entry('rice')] }, // >30d ago, in neither
    ];
    const [stat] = computeHabitUsageStats([h], history, REF);
    expect(stat.timesLast7d).toBe(2);
    expect(stat.timesLast30d).toBe(3);
    expect(stat.lastLoggedDate).toBe('2026-08-31');
  });

  it('returns zero counts and a null last-logged date for a habit never logged', () => {
    const h = habit('never-eaten');
    const [stat] = computeHabitUsageStats([h], [], REF);
    expect(stat.timesLast7d).toBe(0);
    expect(stat.timesLast30d).toBe(0);
    expect(stat.lastLoggedDate).toBeNull();
  });

  it('ignores ad-hoc entries with no habit_id — they never count toward any habit\'s frequency', () => {
    const h = habit('rice');
    const history: FoodLogHistoryEntry[] = [{ date: '2026-08-30', entries: [entry(null, 'one-off search result')] }];
    const [stat] = computeHabitUsageStats([h], history, REF);
    expect(stat.timesLast7d).toBe(0);
    expect(stat.timesLast30d).toBe(0);
  });

  it('computes typicalKcal from the habit\'s own per100 and portion_g', () => {
    const h = habit('bread', { kcal: 250, protein_g: 8, fat_g: 2, carb_g: 45 }, 50);
    const [stat] = computeHabitUsageStats([h], [], REF);
    expect(stat.typicalKcal).toBe(125); // 250 * 50/100
  });
});

describe('daysOfHistoryAvailable', () => {
  it('returns the number of distinct archived days', () => {
    const history: FoodLogHistoryEntry[] = [
      { date: '2026-08-31', entries: [] },
      { date: '2026-08-30', entries: [] },
    ];
    expect(daysOfHistoryAvailable(history)).toBe(2);
  });

  it('returns 0 for an empty history', () => {
    expect(daysOfHistoryAvailable([])).toBe(0);
  });
});
