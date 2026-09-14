// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const secureStore = new Map<string, string>();
const prefsStore = new Map<string, string>();

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: {
    async get(key: string) {
      return secureStore.has(key) ? secureStore.get(key)! : null;
    },
    async set(key: string, value: string) {
      secureStore.set(key, value);
    },
    async remove(key: string) {
      secureStore.delete(key);
    },
  },
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    async get({ key }: { key: string }) {
      return { value: prefsStore.has(key) ? prefsStore.get(key)! : null };
    },
    async set({ key, value }: { key: string; value: string }) {
      prefsStore.set(key, value);
    },
    async remove({ key }: { key: string }) {
      prefsStore.delete(key);
    },
    async keys() {
      return { keys: [...prefsStore.keys()] };
    },
  },
}));

import { MissingAiKeyError } from '../aiClient';
import { fetchMealSuggestion, fetchDayPlanSuggestion, type MealSuggestRequest, type DayPlanRequest } from '../aiMealSuggest';

const HABITS = [
  { label: 'Poulet riz', per100: { kcal: 150, protein_g: 15, fat_g: 3, carb_g: 18 }, portion_g: 250, day_type_tag: null, meal_slot: 'dejeuner' as const, times_last_7d: 3, times_last_30d: 10, typical_kcal: 375 },
];

const MEAL_PAYLOAD: MealSuggestRequest = {
  meal_slot: 'dejeuner',
  day_type: 'medium',
  remaining_target: { kcal: 700, protein_g: 40, fat_g: 20, carb_g: 60 },
  habits: HABITS,
  recent_day_type_counts: { high: 2, medium: 5, low: 3, plaisir: 0 },
  days_of_history: 20,
};

const DAY_PLAN_PAYLOAD: DayPlanRequest = {
  day_type: 'medium',
  targets: { kcal: 2000, protein_g: 130, fat_g: 80, carb_g: 200 },
  habits: HABITS,
  recent_day_type_counts: { high: 2, medium: 5, low: 3, plaisir: 0 },
  days_of_history: 20,
};

describe('fetchMealSuggestion', () => {
  beforeEach(() => {
    secureStore.clear();
    prefsStore.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('throws MissingAiKeyError without any network call when no key is set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(fetchMealSuggestion(MEAL_PAYLOAD)).rejects.toBeInstanceOf(MissingAiKeyError);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('sends the json_object request with the guardrail prompt and maps the parsed content', async () => {
    secureStore.set('mistral_api_key', 'sk-abc');
    let sentBody: any;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sentBody = JSON.parse(init.body as string);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ suggestions: ['Poulet + riz (portion habituelle)', 'Poisson + quinoa'], flagged: [], sources: ['ANSES'] }) } }],
          }),
          { status: 200 },
        );
      }),
    );

    const result = await fetchMealSuggestion(MEAL_PAYLOAD);

    expect(sentBody.response_format).toEqual({ type: 'json_object' });
    expect(sentBody.messages[0].role).toBe('system');
    expect(sentBody.messages[0].content).toContain('ANSES');
    expect(sentBody.messages[0].content).toContain('honnête, juste, factuelle et formulée de manière bienveillante');
    expect(sentBody.messages[1].content).toContain('"meal_slot": "dejeuner"');
    expect(result).toEqual({ suggestions: ['Poulet + riz (portion habituelle)', 'Poisson + quinoa'], flagged: [], sources: ['ANSES'] });
  });

  it('throws when the model returns no suggestions', async () => {
    secureStore.set('mistral_api_key', 'sk-abc');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ suggestions: [], sources: [] }) } }] }), { status: 200 })));
    await expect(fetchMealSuggestion(MEAL_PAYLOAD)).rejects.toThrow('Réponse IA vide');
  });
});

describe('fetchDayPlanSuggestion', () => {
  beforeEach(() => {
    secureStore.clear();
    prefsStore.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('sends the json_object request and maps a full day plan', async () => {
    secureStore.set('mistral_api_key', 'sk-abc');
    let sentBody: any;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sentBody = JSON.parse(init.body as string);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    plan: { petit_dej: 'Yaourt + fruits', dejeuner: 'Poulet + riz', diner: 'Poisson + légumes', collation: 'Amandes' },
                    flagged: [{ label: 'Chips', verdict: 'excess', reason: 'trop fréquent cette semaine' }],
                    sources: ['HAS'],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const result = await fetchDayPlanSuggestion(DAY_PLAN_PAYLOAD);

    expect(sentBody.messages[1].content).toContain('"day_type": "medium"');
    expect(result.plan).toEqual({ petit_dej: 'Yaourt + fruits', dejeuner: 'Poulet + riz', diner: 'Poisson + légumes', collation: 'Amandes' });
    expect(result.flagged).toEqual([{ label: 'Chips', verdict: 'excess', reason: 'trop fréquent cette semaine' }]);
  });

  it('throws when the model returns no plan object', async () => {
    secureStore.set('mistral_api_key', 'sk-abc');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ sources: [] }) } }] }), { status: 200 })));
    await expect(fetchDayPlanSuggestion(DAY_PLAN_PAYLOAD)).rejects.toThrow('Réponse IA vide');
  });
});
