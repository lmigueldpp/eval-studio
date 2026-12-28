import { GoogleGenAI, Type, type GenerateContentParameters, type Schema } from '@google/genai';
import type { EvalRowInput, RubricCriterion } from './types';

export type GeminiGenerateContentFn = (
  params: GenerateContentParameters,
) => Promise<{ text?: string | undefined }>;

interface GeminiJudgeOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  generateContent?: GeminiGenerateContentFn;
}

type GeminiJudgeCallResult =
  | { ok: true; rawText: string }
  | { ok: false; rawText: ''; error: string };

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_TIMEOUT_MS = 30_000;

const JUDGE_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    criterion_scores: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          key: { type: Type.STRING },
          score: { type: Type.NUMBER },
          rationale: { type: Type.STRING },
        },
        required: ['key', 'score', 'rationale'],
      },
    },
    confidence: { type: Type.NUMBER },
    rationale: { type: Type.STRING },
  },
  required: ['criterion_scores', 'confidence', 'rationale'],
};

function buildJudgePrompt(row: EvalRowInput, criteria: readonly RubricCriterion[]): string {
  const criteriaBlock = criteria
    .map((c) => `- key: "${c.key}", name: "${c.name}", weight: ${c.weight}, description: "${c.description}"`)
    .join('\n');
  return [
    'Score the model_output strictly against context_text and input_text for every rubric criterion.',
    'Return scores in [0, 1] and confidence in [0, 1] (< 0.78 when context is ambiguous or output hedges).',
    'Include exactly one criterion_scores entry for every criterion key listed.',
    '',
    'Rubric Criteria:',
    criteriaBlock,
    '',
    `Row ID: ${row.externalRowId}`,
    `Input Prompt: ${row.inputText}`,
    `Retrieved Context: ${row.contextText}`,
    `Model Output: ${row.modelOutput}`,
    row.referenceAnswer ? `Reference Answer: ${row.referenceAnswer}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function resolveGeminiApiKey(explicitKey?: string): Promise<string | undefined> {
  if (explicitKey !== undefined) return explicitKey;
  if ((globalThis as Record<symbol, unknown>)[Symbol.for('__cloudflare-context__')]) {
    try {
      const { getCloudflareContext } = await import('@opennextjs/cloudflare');
      const ctx = await getCloudflareContext({ async: true });
      if (ctx?.env?.GEMINI_API_KEY) return ctx.env.GEMINI_API_KEY;
    } catch {
      // Fallback to process.env below
    }
  }
  return process.env.GEMINI_API_KEY;
}

export async function evaluateWithGeminiJudge(
  row: EvalRowInput,
  criteria: readonly RubricCriterion[],
  options: GeminiJudgeOptions = {},
): Promise<GeminiJudgeCallResult> {
  const model = options.model ?? DEFAULT_GEMINI_MODEL;
  const apiKey = await resolveGeminiApiKey(options.apiKey);
  if (!options.generateContent && (!apiKey || apiKey.trim().length === 0)) {
    return { ok: false, rawText: '', error: 'GEMINI_API_KEY is not configured' };
  }

  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    const generateContent: GeminiGenerateContentFn =
      options.generateContent ?? ((params) => new GoogleGenAI({ apiKey }).models.generateContent(params));
    const timeoutPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`Gemini judge timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const response = await Promise.race([
      generateContent({
        model,
        contents: buildJudgePrompt(row, criteria),
        config: {
          responseMimeType: 'application/json',
          responseSchema: JUDGE_RESPONSE_SCHEMA,
          temperature: 0.1,
          abortSignal: controller.signal,
        },
      }),
      timeoutPromise,
    ]);
    const rawText = response.text ?? '';
    return rawText.trim().length === 0
      ? { ok: false, rawText: '', error: 'Gemini returned an empty response' }
      : { ok: true, rawText };
  } catch (err) {
    if (timedOut) {
      return { ok: false, rawText: '', error: `Gemini judge timed out after ${timeoutMs}ms` };
    }
    return { ok: false, rawText: '', error: err instanceof Error ? err.message : 'Gemini API call failed' };
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}
