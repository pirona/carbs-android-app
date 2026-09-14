// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { MealSuggestHistoryRepo, mealSuggestKey, type MealSuggestHistoryEntry } from '../mealSuggestHistoryRepo';
import { InMemoryStorageAdapter } from '../../InMemoryStorageAdapter';

function entry(overrides: Partial<MealSuggestHistoryEntry> = {}): MealSuggestHistoryEntry {
  return {
    key: mealSuggestKey('2026-08-31', 'dejeuner'),
    date: '2026-08-31',
    mode: 'dejeuner',
    day_type: 'medium',
    generated_at: Date.now(),
    suggestions: ['Poulet + riz'],
    flagged: [],
    sources: [],
    ...overrides,
  };
}

describe('mealSuggestKey', () => {
  it('combines date and mode', () => {
    expect(mealSuggestKey('2026-08-31', 'dejeuner')).toBe('2026-08-31:dejeuner');
    expect(mealSuggestKey('2026-08-31', 'day_plan')).toBe('2026-08-31:day_plan');
  });
});

describe('MealSuggestHistoryRepo', () => {
  it('returns an empty array when nothing is stored', async () => {
    const repo = new MealSuggestHistoryRepo(new InMemoryStorageAdapter());
    expect(await repo.load()).toEqual([]);
  });

  it('saves and prepends entries (newest-first)', async () => {
    const repo = new MealSuggestHistoryRepo(new InMemoryStorageAdapter());
    await repo.save(entry({ key: 'a' }));
    await repo.save(entry({ key: 'b' }));
    const history = await repo.load();
    expect(history.map((e) => e.key)).toEqual(['b', 'a']);
  });

  it('replaces an existing entry with the same key instead of duplicating it', async () => {
    const repo = new MealSuggestHistoryRepo(new InMemoryStorageAdapter());
    await repo.save(entry({ suggestions: ['Poulet + riz'] }));
    await repo.save(entry({ suggestions: ['Autre chose'] }));
    const history = await repo.load();
    expect(history).toHaveLength(1);
    expect(history[0].suggestions).toEqual(['Autre chose']);
  });

  it('lets a single-meal entry and a day-plan entry coexist for the same date', async () => {
    const repo = new MealSuggestHistoryRepo(new InMemoryStorageAdapter());
    await repo.save(entry({ key: mealSuggestKey('2026-08-31', 'dejeuner'), mode: 'dejeuner' }));
    await repo.save(entry({ key: mealSuggestKey('2026-08-31', 'day_plan'), mode: 'day_plan', suggestions: undefined, day_plan: { petit_dej: '', dejeuner: '', diner: '', collation: '' } }));
    const history = await repo.load();
    expect(history).toHaveLength(2);
  });

  it('finds an entry by key, or null if absent', async () => {
    const repo = new MealSuggestHistoryRepo(new InMemoryStorageAdapter());
    await repo.save(entry({ key: 'a' }));
    expect(await repo.findByKey('a')).not.toBeNull();
    expect(await repo.findByKey('missing')).toBeNull();
  });

  it('caps at 60 entries, dropping the oldest', async () => {
    const repo = new MealSuggestHistoryRepo(new InMemoryStorageAdapter());
    for (let i = 0; i < 61; i++) {
      await repo.save(entry({ key: `k${i}` }));
    }
    const history = await repo.load();
    expect(history).toHaveLength(60);
    expect(history.find((e) => e.key === 'k0')).toBeUndefined();
    expect(history.find((e) => e.key === 'k60')).toBeDefined();
  });
});
