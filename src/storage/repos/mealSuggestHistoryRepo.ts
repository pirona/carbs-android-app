// SPDX-License-Identifier: GPL-3.0-or-later
import type { StorageAdapter } from '../StorageAdapter';
import type { DayType, MealSlot } from '../../core/types';
import type { FlaggedHabit } from '../../integrations/aiMealSuggest';

const MEAL_SUGGEST_HISTORY_KEY = 'meal_suggest_history';
const MAX_ENTRIES = 60; // text-only entries, same order of magnitude as CarbAdviceHistoryRepo

// A single-meal suggestion is keyed by date+meal_slot ('petit_dej'/'dejeuner'/'diner'/
// 'collation'); a full-day plan uses the 'day_plan' sentinel instead — same date can hold both
// kinds of entries side by side without colliding.
export type MealSuggestMode = MealSlot | 'day_plan';

export interface MealSuggestHistoryEntry {
  key: string; // `${date}:${mode}`
  date: string;
  mode: MealSuggestMode;
  day_type: DayType;
  generated_at: number;
  suggestions?: string[];
  day_plan?: Record<MealSlot, string>;
  flagged: FlaggedHabit[];
  sources: string[];
}

export function mealSuggestKey(date: string, mode: MealSuggestMode): string {
  return `${date}:${mode}`;
}

// Persists a generated suggestion per (date, mode) — the Propositions screen checks this
// before ever calling the AI again for a key it already has an entry for (explicit
// "Régénérer" bypasses that), and its full list backs the screen's history section. Same
// replace-on-key-collision/cap pattern as CarbAdviceHistoryRepo.
export class MealSuggestHistoryRepo {
  private storage: StorageAdapter;

  constructor(storage: StorageAdapter) {
    this.storage = storage;
  }

  async load(): Promise<MealSuggestHistoryEntry[]> {
    const raw = await this.storage.get(MEAL_SUGGEST_HISTORY_KEY);
    if (!raw) return [];
    try {
      return JSON.parse(raw) as MealSuggestHistoryEntry[];
    } catch {
      return [];
    }
  }

  async findByKey(key: string): Promise<MealSuggestHistoryEntry | null> {
    const all = await this.load();
    return all.find((e) => e.key === key) ?? null;
  }

  async save(entry: MealSuggestHistoryEntry): Promise<void> {
    const existing = await this.load();
    const withoutKey = existing.filter((e) => e.key !== entry.key);
    const capped = [entry, ...withoutKey].slice(0, MAX_ENTRIES);
    await this.storage.set(MEAL_SUGGEST_HISTORY_KEY, JSON.stringify(capped));
  }
}
