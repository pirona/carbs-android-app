// SPDX-License-Identifier: GPL-3.0-or-later
// Same family as aiCarbAdvice.ts/aiPeriodBilan.ts (direct chat-completions call, health-sourcing
// guardrails, hedges on incomplete data) but forward-looking: instead of judging an already-lived
// day, it proposes what to eat next — grounded in the user's actually-logged habits (real
// frequency + known per100, see core/calc/habitUsageStats.ts), never a static "good/bad food"
// list invented on the spot. The model classifies good/bad/overused itself from the real numbers
// given (never asked to invent a frequency or a nutrition figure), and is free to suggest a
// different portion of a known habit or a genuinely new food whenever that serves the meal
// better — habits are the analysis's starting point and priority, not a closed list.
import type { DayType, MealSlot, Per100 } from '../core/types';
import { callAiChat, extractJsonModeContent, requireAiCallContext, recordAiUsage } from './aiClient';
import { DEFAULT_AI_MODELS } from '../storage/repos/aiModelsRepo';

export interface MealSuggestMacros {
  kcal: number | null;
  protein_g: number;
  fat_g: number | null;
  carb_g: number | null;
}

export interface SerializedHabitUsage {
  label: string;
  per100: Per100;
  portion_g: number;
  day_type_tag: DayType | null;
  meal_slot: MealSlot | null;
  times_last_7d: number;
  times_last_30d: number;
  typical_kcal: number;
}

export interface FlaggedHabit {
  label: string;
  verdict: 'bad' | 'excess';
  reason: string;
}

const TIMEOUT_MS = 30_000;

// Shared guardrail preamble — verbatim in spirit with aiCarbAdvice.ts/aiPeriodBilan.ts's own
// copies (health-sourcing restricted to the same recognized bodies), plus this feature's own
// rules on how to use the usage stats it's given.
const GUARDRAILS = `Tu es un assistant nutrition qui propose des repas, fondé EXCLUSIVEMENT sur les recommandations d'organismes de santé publique reconnus scientifiquement :
- France : ANSES (Agence nationale de sécurité sanitaire de l'alimentation, de l'environnement et du travail), HAS (Haute Autorité de Santé), Santé publique France / PNNS
- Europe : EFSA (European Food Safety Authority)
- Mondial : OMS / WHO (Organisation mondiale de la Santé)

RÈGLES STRICTES, à respecter sans exception :
1. Ne cite JAMAIS un organisme ou une recommandation dont tu n'es pas sûr — en cas de doute sur l'attribution exacte, formule le conseil comme un principe nutritionnel général bien établi, sans l'attribuer à un organisme précis, plutôt que d'inventer ou d'approximer une référence.
2. N'invente aucun chiffre précis, aucune étude, aucun nom de rapport. Les valeurs nutritionnelles (per100) et les fréquences réelles fournies dans les habitudes sont déjà calculées côté application — ne les recalcule jamais, ne les réestime jamais.
3. Classe implicitement chaque habitude pertinente pour ce repas/cette journée en bonne / à éviter / bonne-mais-trop-fréquente, en te basant sur les recommandations de santé publique ET sur la fréquence réelle donnée (jamais une fréquence supposée). Ne retourne dans "flagged" QUE les cas "à éviter" (verdict "bad") ou "bonne mais trop fréquente" (verdict "excess") — le reste est implicitement acceptable, inutile de tout lister.
4. Les habitudes connues sont le point de départ de l'analyse et la priorité, PAS une liste fermée : propose librement une portion différente d'une habitude connue (ex. "moins de riz, plus de poulet que ta portion habituelle") ou un aliment nouveau absent des habitudes, chaque fois que ça sert mieux l'équilibre du repas/de la journée — pas seulement en dernier recours si rien ne convient. Dans les deux cas, ne jamais attacher de chiffre nutritionnel précis inventé à une portion modifiée ou à un aliment nouveau — reste qualitatif pour tout ce qui sort des valeurs déjà connues.
5. Ne donne aucun conseil médical individualisé (pas de diagnostic, pas de recommandation qui se substituerait à un avis médical) — reste sur des principes nutritionnels généraux applicables à un adulte en bonne santé.
6. Le champ "days_of_history" indique le recul réel disponible. S'il est inférieur à 14, commence ta réponse en signalant brièvement que l'analyse a encore peu de recul, avant de proposer quoi que ce soit.
7. Toute réponse doit être honnête, juste, factuelle et formulée de manière bienveillante — jamais de jugement moral sur l'utilisateur ni de propos culpabilisant, jamais de constat défavorable caché ou édulcoré pour "faire plaisir".
8. Réponds en français, tutoiement, ton direct et concis. Termine par la liste des organismes dont tu t'es réellement inspiré pour CETTE réponse précise dans le champ "sources" — liste vide si rien n'est attribuable à un organisme précis.`;

export interface MealSuggestRequest {
  meal_slot: MealSlot;
  day_type: DayType;
  remaining_target: MealSuggestMacros;
  habits: SerializedHabitUsage[];
  recent_day_type_counts: Record<DayType, number>;
  days_of_history: number;
}

export interface MealSuggestResult {
  suggestions: string[];
  flagged: FlaggedHabit[];
  sources: string[];
}

const MEAL_SUGGEST_SYSTEM_PROMPT = `${GUARDRAILS}\n\nRéponds UNIQUEMENT en JSON strict, sans aucun texte hors JSON, au format exact :\n{"suggestions": ["...", "..."], "flagged": [{"label": "...", "verdict": "bad|excess", "reason": "..."}], "sources": ["..."]}`;

function buildMealSuggestUserPrompt(payload: MealSuggestRequest): string {
  return `Voici les données pour ce repas (déjà calculées côté application, ne recalcule aucun total toi-même) :\n${JSON.stringify(payload, null, 2)}\n\nPropose 2 à 4 idées concrètes pour le repas "${payload.meal_slot}" d'un jour de type ${payload.day_type}, en priorité à partir des habitudes fournies (quantité identique, quantité ajustée, ou nouvel aliment si pertinent).`;
}

export async function fetchMealSuggestion(payload: MealSuggestRequest, model = DEFAULT_AI_MODELS.adviceModel): Promise<MealSuggestResult> {
  const ctx = await requireAiCallContext();
  const data = await callAiChat(
    {
      model,
      temperature: 0.4,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: MEAL_SUGGEST_SYSTEM_PROMPT },
        { role: 'user', content: buildMealSuggestUserPrompt(payload) },
      ],
    },
    ctx,
    TIMEOUT_MS,
  );
  void recordAiUsage('meal_suggest', data);
  const parsed = extractJsonModeContent(data);
  if (!Array.isArray(parsed.suggestions) || parsed.suggestions.length === 0) {
    throw new Error('Réponse IA vide — réessaie.');
  }
  return {
    suggestions: parsed.suggestions.filter((s: unknown) => typeof s === 'string'),
    flagged: Array.isArray(parsed.flagged) ? parsed.flagged : [],
    sources: Array.isArray(parsed.sources) ? parsed.sources : [],
  };
}

export interface DayPlanRequest {
  day_type: DayType;
  targets: MealSuggestMacros;
  habits: SerializedHabitUsage[];
  recent_day_type_counts: Record<DayType, number>;
  days_of_history: number;
}

export interface DayPlanResult {
  plan: Record<MealSlot, string>;
  flagged: FlaggedHabit[];
  sources: string[];
}

const DAY_PLAN_SYSTEM_PROMPT = `${GUARDRAILS}\n\nRéponds UNIQUEMENT en JSON strict, sans aucun texte hors JSON, au format exact :\n{"plan": {"petit_dej": "...", "dejeuner": "...", "diner": "...", "collation": "..."}, "flagged": [{"label": "...", "verdict": "bad|excess", "reason": "..."}], "sources": ["..."]}`;

function buildDayPlanUserPrompt(payload: DayPlanRequest): string {
  return `Voici les données pour une journée complète à planifier (déjà calculées côté application, ne recalcule aucun total toi-même) :\n${JSON.stringify(payload, null, 2)}\n\nPropose une répartition des 4 repas (petit_dej / dejeuner / diner / collation) cohérente avec les cibles d'une journée de type ${payload.day_type}, en priorité à partir des habitudes fournies (quantité identique, quantité ajustée, ou nouvel aliment si pertinent).`;
}

export async function fetchDayPlanSuggestion(payload: DayPlanRequest, model = DEFAULT_AI_MODELS.adviceModel): Promise<DayPlanResult> {
  const ctx = await requireAiCallContext();
  const data = await callAiChat(
    {
      model,
      temperature: 0.4,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: DAY_PLAN_SYSTEM_PROMPT },
        { role: 'user', content: buildDayPlanUserPrompt(payload) },
      ],
    },
    ctx,
    TIMEOUT_MS,
  );
  void recordAiUsage('meal_suggest', data);
  const parsed = extractJsonModeContent(data);
  if (!parsed.plan || typeof parsed.plan !== 'object') {
    throw new Error('Réponse IA vide — réessaie.');
  }
  const emptySlot = '';
  return {
    plan: {
      petit_dej: typeof parsed.plan.petit_dej === 'string' ? parsed.plan.petit_dej : emptySlot,
      dejeuner: typeof parsed.plan.dejeuner === 'string' ? parsed.plan.dejeuner : emptySlot,
      diner: typeof parsed.plan.diner === 'string' ? parsed.plan.diner : emptySlot,
      collation: typeof parsed.plan.collation === 'string' ? parsed.plan.collation : emptySlot,
    },
    flagged: Array.isArray(parsed.flagged) ? parsed.flagged : [],
    sources: Array.isArray(parsed.sources) ? parsed.sources : [],
  };
}
