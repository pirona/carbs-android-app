// SPDX-License-Identifier: GPL-3.0-or-later
// Forward-looking counterpart to ConseilsScreen: instead of judging an already-lived day, this
// proposes what to eat next — a single meal or a full day's plan — grounded in the user's real
// habits (usage frequency from habitUsageStats.ts, never invented) and the same AI-guardrail
// discipline as aiCarbAdvice.ts/aiPeriodBilan.ts. No hard completeness gate + confirmation dialog
// like Conseils (that gate exists because Conseils analyzes a specific already-lived day and
// misrepresenting it matters) — here a thin history/habit set only gets a non-blocking info
// banner, since a forward-looking suggestion is never "wrong" in the same way a past-day advice
// on partial data would be.
import type { DayEntry, DayType, MealSlot, Profile } from '../../core/types';
import { t, type StringKey } from '../i18n/strings';
import { computeHabitUsageStats, daysOfHistoryAvailable, type HabitUsageStat } from '../../core/calc/habitUsageStats';
import { calcPeriodStats } from '../../core/calc/periodBilan';
import { calcMacros } from '../../core/calc/macros';
import { foodTotals } from '../../core/calc/mealGroup';
import { guessMealSlot, formatDateKey } from '../../core/calc/date';
import type { HabitsRepo } from '../../storage/repos/habitsRepo';
import type { FoodLogHistoryRepo } from '../../storage/repos/foodLogHistoryRepo';
import type { FoodLogRepo } from '../../storage/repos/foodLogRepo';
import type { DayHistoryRepo } from '../../storage/repos/dayHistoryRepo';
import type { ProfileRepo } from '../../storage/repos/profileRepo';
import { MealSuggestHistoryRepo, mealSuggestKey, type MealSuggestHistoryEntry } from '../../storage/repos/mealSuggestHistoryRepo';
import {
  fetchMealSuggestion,
  fetchDayPlanSuggestion,
  type MealSuggestRequest,
  type MealSuggestResult,
  type DayPlanRequest,
  type DayPlanResult,
  type SerializedHabitUsage,
  type FlaggedHabit,
} from '../../integrations/aiMealSuggest';
import { MissingAiKeyError, MissingAiBaseUrlError, loadAiModels } from '../../integrations/aiClient';
import { renderMealSlotSelectHtml } from '../forms/foodEntryForm';
import { escapeHtml } from '../util';
import { fmt } from '../format';

export interface PropositionsScreenRepos {
  habits: HabitsRepo;
  foodLogHistory: FoodLogHistoryRepo;
  foodLog: FoodLogRepo;
  dayHistory: DayHistoryRepo;
  profile: ProfileRepo;
  mealSuggestHistory: MealSuggestHistoryRepo;
}

type PlanDayType = Exclude<DayType, 'plaisir'>;
const PLAN_DAY_TYPES: PlanDayType[] = ['high', 'medium', 'low'];
const DAYTYPE_LABEL_KEY: Record<PlanDayType, StringKey> = { high: 'day.dayType.high', medium: 'day.dayType.medium', low: 'day.dayType.low' };
const VERDICT_LABEL_KEY: Record<FlaggedHabit['verdict'], StringKey> = { bad: 'propositions.verdict.bad', excess: 'propositions.verdict.excess' };

function serializeHabitUsage(stats: HabitUsageStat[]): SerializedHabitUsage[] {
  return stats.map((s) => ({
    label: s.habit.label,
    per100: s.habit.per100,
    portion_g: s.habit.portion_g,
    day_type_tag: s.habit.day_type_tag,
    meal_slot: s.habit.meal_slot,
    times_last_7d: s.timesLast7d,
    times_last_30d: s.timesLast30d,
    typical_kcal: s.typicalKcal,
  }));
}

export function renderPropositionsScreen(container: HTMLElement, repos: PropositionsScreenRepos): void {
  let profile: Profile;
  let currentDay: DayEntry | null = null;
  let todayEntries: import('../../core/types').LogEntry[] = [];
  let usageStats: HabitUsageStat[] = [];
  let recentDayTypeCounts: Record<DayType, number> = { high: 0, medium: 0, low: 0, plaisir: 0 };
  let daysHistory = 0;

  let mode: 'meal' | 'day' = 'meal';
  let mealSlot: MealSlot = guessMealSlot(new Date());
  let manualDayType: PlanDayType = 'medium';

  let mealResult: MealSuggestResult | null = null;
  let mealLoading = false;
  let mealError: string | null = null;

  let dayPlanResult: DayPlanResult | null = null;
  let dayPlanLoading = false;
  let dayPlanError: string | null = null;

  let history: MealSuggestHistoryEntry[] = [];
  let historyExpanded = false;

  function effectiveDayType(): DayType {
    return currentDay?.dayType ?? manualDayType;
  }

  function today(): string {
    return formatDateKey(new Date());
  }

  function flaggedSectionHtml(flagged: FlaggedHabit[]): string {
    if (flagged.length === 0) return '';
    return `
      <div class="form-block">
        <div class="list-header"><span style="font-size:13px;font-weight:600">${t('propositions.flaggedTitle')}</span></div>
        ${flagged
          .map(
            (f) => `
          <div class="log-entry-row">
            <div class="log-entry-info">
              <div class="list-header" style="margin-bottom:0;gap:8px">
                <span class="log-entry-label" style="flex:1;min-width:0">${escapeHtml(f.label)}</span>
                <span class="day-badge" style="background:var(--plaisir);flex-shrink:0;white-space:nowrap">${t(VERDICT_LABEL_KEY[f.verdict])}</span>
              </div>
              <div class="log-entry-sub">${escapeHtml(f.reason)}</div>
            </div>
          </div>`,
          )
          .join('')}
      </div>`;
  }

  function sourcesHtml(sources: string[]): string {
    if (sources.length === 0) return '';
    return `<div class="empty-hint" style="padding-top:6px">${t('propositions.sources', { list: sources.map((s) => escapeHtml(s)).join(' · ') })}</div>`;
  }

  function notEnoughHistoryBannerHtml(): string {
    if (usageStats.length >= 3 && daysHistory >= 7) return '';
    return `<div class="completeness-banner">${t('propositions.notEnoughHistory', { habits: usageStats.length, days: daysHistory })}</div>`;
  }

  function dayTypePickerHtml(idPrefix: string): string {
    if (currentDay?.dayType && currentDay.dayType !== 'plaisir') return '';
    return `
      <div class="form-block">
        ${!currentDay?.dayType ? `<div class="empty-hint" style="padding:0 0 6px">${t('propositions.dayTypeNotDetected')}</div>` : ''}
        <label class="field-label">${t('propositions.dayTypeLabel')}</label>
        <select id="${idPrefix}-daytype">
          ${PLAN_DAY_TYPES.map((dt) => `<option value="${dt}" ${manualDayType === dt ? 'selected' : ''}>${t(DAYTYPE_LABEL_KEY[dt])}</option>`).join('')}
        </select>
      </div>`;
  }

  function mealActionHtml(): string {
    if (mealLoading) return `<button class="btn-cta" style="margin-top:10px" disabled>${t('propositions.analyzing')}</button>`;
    if (mealResult) return `<button class="btn-secondary" data-action="regenerate-meal">${t('propositions.regenerateSuggestion')}</button>`;
    return `<button class="btn-cta" style="margin-top:10px" data-action="get-meal">${t('propositions.getSuggestion')}</button>`;
  }

  function mealResultHtml(): string {
    if (mealError) return `<div class="form-block empty-hint error-text">${escapeHtml(mealError)}</div>`;
    if (!mealResult) return '';
    return `
      <div class="ai-banner">
        <div class="ai-banner-title">${t('propositions.suggestionsTitle')}</div>
        <ul style="margin:4px 0 0;padding-left:18px">${mealResult.suggestions.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
        ${sourcesHtml(mealResult.sources)}
      </div>
      ${flaggedSectionHtml(mealResult.flagged)}`;
  }

  function mealModeHtml(): string {
    const weightKg = currentDay?.weight_kg ?? profile.weight_default_kg;
    const dayType = effectiveDayType();
    const macros = calcMacros(dayType === 'plaisir' ? 'medium' : dayType, weightKg, profile);
    const already = foodTotals(todayEntries);
    const remaining = { kcal: macros.kcal !== null ? Math.round(macros.kcal - already.kcal) : null, protein_g: Math.round((macros.protein_g - already.protein_g) * 10) / 10, fat_g: macros.fat_g !== null ? Math.round((macros.fat_g - already.fat_g) * 10) / 10 : null, carb_g: macros.carb_g !== null ? Math.round((macros.carb_g - already.carb_g) * 10) / 10 : null };
    return `
      <div class="form-block">
        ${renderMealSlotSelectHtml('prop-meal-slot', mealSlot)}
      </div>
      ${dayTypePickerHtml('prop-meal')}
      ${remaining.kcal !== null ? `<div class="empty-hint">${t('propositions.remainingBudget', { kcal: fmt(remaining.kcal), prot: remaining.protein_g, fat: remaining.fat_g ?? 0, carb: remaining.carb_g ?? 0 })}</div>` : ''}
      ${notEnoughHistoryBannerHtml()}
      ${mealActionHtml()}
      ${mealResultHtml()}`;
  }

  function dayPlanActionHtml(): string {
    if (dayPlanLoading) return `<button class="btn-cta" style="margin-top:10px" disabled>${t('propositions.analyzing')}</button>`;
    if (dayPlanResult) return `<button class="btn-secondary" data-action="regenerate-day-plan">${t('propositions.regenerateSuggestion')}</button>`;
    return `<button class="btn-cta" style="margin-top:10px" data-action="get-day-plan">${t('propositions.getSuggestion')}</button>`;
  }

  const PLAN_SLOT_ORDER: { slot: MealSlot; icon: string }[] = [
    { slot: 'petit_dej', icon: '☀️' },
    { slot: 'dejeuner', icon: '🍽️' },
    { slot: 'diner', icon: '🌙' },
    { slot: 'collation', icon: '🍎' },
  ];

  function dayPlanResultHtml(): string {
    if (dayPlanError) return `<div class="form-block empty-hint error-text">${escapeHtml(dayPlanError)}</div>`;
    if (!dayPlanResult) return '';
    return `
      <div class="ai-banner">
        <div class="ai-banner-title">${t('propositions.dayPlanTitle')}</div>
        ${PLAN_SLOT_ORDER.map(({ slot, icon }) => `<div style="margin-top:6px"><strong>${icon} ${t(`mealSlot.${slot}`)}</strong> — ${escapeHtml(dayPlanResult!.plan[slot] || '—')}</div>`).join('')}
        ${sourcesHtml(dayPlanResult.sources)}
      </div>
      ${flaggedSectionHtml(dayPlanResult.flagged)}`;
  }

  function dayModeHtml(): string {
    const weightKg = currentDay?.weight_kg ?? profile.weight_default_kg;
    const dayType = effectiveDayType();
    const macros = calcMacros(dayType === 'plaisir' ? 'medium' : dayType, weightKg, profile);
    return `
      ${dayTypePickerHtml('prop-day')}
      ${macros.kcal !== null ? `<div class="empty-hint">${t('propositions.dayTargets', { kcal: fmt(macros.kcal), prot: macros.protein_g, fat: macros.fat_g ?? 0, carb: macros.carb_g ?? 0 })}</div>` : ''}
      ${notEnoughHistoryBannerHtml()}
      ${dayPlanActionHtml()}
      ${dayPlanResultHtml()}`;
  }

  function historyEntryHtml(entry: MealSuggestHistoryEntry): string {
    const body =
      entry.mode === 'day_plan'
        ? PLAN_SLOT_ORDER.map(({ slot, icon }) => `<div>${icon} ${t(`mealSlot.${slot}`)} — ${escapeHtml(entry.day_plan?.[slot] || '—')}</div>`).join('')
        : `<ul style="margin:4px 0 0;padding-left:18px">${(entry.suggestions ?? []).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>`;
    return `
      <div class="form-block">
        <div class="list-header">
          <span style="font-size:14px;font-weight:600">${entry.date} · ${entry.mode === 'day_plan' ? t('propositions.modeDay') : t(`mealSlot.${entry.mode}`)}</span>
        </div>
        ${body}
      </div>`;
  }

  function historySectionHtml(): string {
    if (history.length === 0) return '';
    return `
      <div class="card" style="margin-top:10px">
        <button class="list-header" style="width:100%;background:none;border:none;padding:0" data-action="toggle-history">
          <span style="font-size:15px;font-weight:600">${t('propositions.historyTitle', { n: history.length })}</span>
          <span class="row-chevron${historyExpanded ? ' expanded' : ''}">▸</span>
        </button>
        ${historyExpanded ? [...history].sort((a, b) => b.generated_at - a.generated_at).map(historyEntryHtml).join('') : ''}
      </div>`;
  }

  function render() {
    container.innerHTML = `
      <p class="hint">${t('propositions.hint')}</p>
      <div class="card">
        <div class="form-actions" style="margin-top:0">
          <button class="sort-btn ${mode === 'meal' ? 'active' : ''}" data-action="set-mode" data-mode="meal">${t('propositions.modeMeal')}</button>
          <button class="sort-btn ${mode === 'day' ? 'active' : ''}" data-action="set-mode" data-mode="day">${t('propositions.modeDay')}</button>
        </div>
        ${mode === 'meal' ? mealModeHtml() : dayModeHtml()}
      </div>
      ${historySectionHtml()}`;
  }

  async function generateMealSuggestion() {
    const dayType = effectiveDayType();
    const weightKg = currentDay?.weight_kg ?? profile.weight_default_kg;
    const macros = calcMacros(dayType === 'plaisir' ? 'medium' : dayType, weightKg, profile);
    const already = foodTotals(todayEntries);
    const payload: MealSuggestRequest = {
      meal_slot: mealSlot,
      day_type: dayType,
      remaining_target: {
        kcal: macros.kcal !== null ? Math.round(macros.kcal - already.kcal) : null,
        protein_g: Math.round((macros.protein_g - already.protein_g) * 10) / 10,
        fat_g: macros.fat_g !== null ? Math.round((macros.fat_g - already.fat_g) * 10) / 10 : null,
        carb_g: macros.carb_g !== null ? Math.round((macros.carb_g - already.carb_g) * 10) / 10 : null,
      },
      habits: serializeHabitUsage(usageStats),
      recent_day_type_counts: recentDayTypeCounts,
      days_of_history: daysHistory,
    };

    mealLoading = true;
    mealError = null;
    mealResult = null;
    render();
    try {
      const models = await loadAiModels();
      const result = await fetchMealSuggestion(payload, models.adviceModel);
      mealResult = result;
      const key = mealSuggestKey(today(), mealSlot);
      await repos.mealSuggestHistory.save({ key, date: today(), mode: mealSlot, day_type: dayType, generated_at: Date.now(), suggestions: result.suggestions, flagged: result.flagged, sources: result.sources });
      history = await repos.mealSuggestHistory.load();
    } catch (err) {
      mealError = err instanceof MissingAiKeyError || err instanceof MissingAiBaseUrlError ? err.message : t('propositions.err.failed', { message: (err as Error).message });
    }
    mealLoading = false;
    render();
  }

  async function generateDayPlan() {
    const dayType = effectiveDayType();
    const weightKg = currentDay?.weight_kg ?? profile.weight_default_kg;
    const macros = calcMacros(dayType === 'plaisir' ? 'medium' : dayType, weightKg, profile);
    const payload: DayPlanRequest = {
      day_type: dayType,
      targets: { kcal: macros.kcal, protein_g: macros.protein_g, fat_g: macros.fat_g, carb_g: macros.carb_g },
      habits: serializeHabitUsage(usageStats),
      recent_day_type_counts: recentDayTypeCounts,
      days_of_history: daysHistory,
    };

    dayPlanLoading = true;
    dayPlanError = null;
    dayPlanResult = null;
    render();
    try {
      const models = await loadAiModels();
      const result = await fetchDayPlanSuggestion(payload, models.adviceModel);
      dayPlanResult = result;
      const key = mealSuggestKey(today(), 'day_plan');
      await repos.mealSuggestHistory.save({ key, date: today(), mode: 'day_plan', day_type: dayType, generated_at: Date.now(), day_plan: result.plan, flagged: result.flagged, sources: result.sources });
      history = await repos.mealSuggestHistory.load();
    } catch (err) {
      dayPlanError = err instanceof MissingAiKeyError || err instanceof MissingAiBaseUrlError ? err.message : t('propositions.err.failed', { message: (err as Error).message });
    }
    dayPlanLoading = false;
    render();
  }

  container.addEventListener('click', async (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
    if (!target) return;

    switch (target.dataset.action) {
      case 'toggle-history':
        historyExpanded = !historyExpanded;
        render();
        break;
      case 'set-mode':
        mode = target.dataset.mode === 'day' ? 'day' : 'meal';
        render();
        break;
      case 'get-meal':
      case 'regenerate-meal':
        await generateMealSuggestion();
        break;
      case 'get-day-plan':
      case 'regenerate-day-plan':
        await generateDayPlan();
        break;
    }
  });

  // Re-reads whatever's already in the (already-loaded) history for the current meal_slot —
  // called on mount and whenever mealSlot changes, so switching slots reflects an already-cached
  // suggestion for that slot instead of showing a stale one from the previously selected slot.
  function refreshMealResultFromHistory() {
    const stored = history.find((h) => h.key === mealSuggestKey(today(), mealSlot));
    mealResult = stored?.suggestions ? { suggestions: stored.suggestions, flagged: stored.flagged, sources: stored.sources } : null;
    mealError = null;
  }

  container.addEventListener('change', (e) => {
    const target = e.target as HTMLSelectElement;
    if (target.id === 'prop-meal-slot') {
      mealSlot = target.value as MealSlot;
      refreshMealResultFromHistory();
      render();
    } else if (target.id === 'prop-meal-daytype' || target.id === 'prop-day-daytype') {
      manualDayType = target.value as PlanDayType;
      render();
    }
  });

  (async () => {
    const [habits, logHistory, dayHistoryEntries, loadedCurrentDay, todayLog, loadedProfile, loadedHistory] = await Promise.all([
      repos.habits.load(),
      repos.foodLogHistory.load(),
      repos.dayHistory.loadHistory(),
      repos.dayHistory.loadCurrentDay(),
      repos.foodLog.loadToday(),
      repos.profile.load(),
      repos.mealSuggestHistory.load(),
    ]);
    profile = loadedProfile;
    currentDay = loadedCurrentDay;
    todayEntries = todayLog.entries;
    usageStats = computeHabitUsageStats(habits, logHistory, new Date());
    daysHistory = daysOfHistoryAvailable(logHistory);
    const since30d = new Date();
    since30d.setDate(since30d.getDate() - 30);
    recentDayTypeCounts = calcPeriodStats(dayHistoryEntries, currentDay, formatDateKey(since30d), today(), profile).dayTypeCounts;
    history = loadedHistory;

    refreshMealResultFromHistory();

    const dayPlanKeyStored = history.find((h) => h.key === mealSuggestKey(today(), 'day_plan'));
    if (dayPlanKeyStored?.day_plan) dayPlanResult = { plan: dayPlanKeyStored.day_plan, flagged: dayPlanKeyStored.flagged, sources: dayPlanKeyStored.sources };

    render();
  })();
}
