import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { classifyWithDecisions } from '../ai/decisionRouting';
import * as resolver from '../ai/modelResolver';
import { ApiError } from '../api/contracts';
import { openaiProviderAdapter } from '../ai/providers/openai';
const decisionAdapter = openaiProviderAdapter as typeof openaiProviderAdapter & { createDecision: NonNullable<typeof openaiProviderAdapter.createDecision> };

function enabled(work: () => Promise<void>) {
    const previous = process.env.KIRA_DECISIONS_ENABLED;
    process.env.KIRA_DECISIONS_ENABLED = 'true';
    return work().finally(() => { if (previous === undefined) delete process.env.KIRA_DECISIONS_ENABLED; else process.env.KIRA_DECISIONS_ENABLED = previous; });
}

describe('optional Decisions routing adapter', () => {
    test('account quota refusal is terminal instead of trying the configured classifier again', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        const refusal = new ApiError(429, 'quota_exhausted', 'Synthetic quota');
        const call = t.mock.method(decisionAdapter, 'createDecision', async () => { throw refusal; });
        await enabled(async () => { await assert.rejects(classifyWithDecisions('Объясни учебную теорему.'), error => error === refusal); });
        assert.equal(call.mock.callCount(), 1);
    });
    test('feedback and availability predicates request the evidence-capable JSON classifier', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        let name = 'behavior_feedback';
        t.mock.method(decisionAdapter, 'createDecision', async () => ({ model: 'gpt-6-luna', answers: [{ type: 'predicate', name, probability: .96 }] }) as any);
        await enabled(async () => {
            assert.equal(await classifyWithDecisions('Синтетическая поправка'), null);
            name = 'availability';
            assert.equal(await classifyWithDecisions('Синтетический выбор места'), null);
        });
    });
    test('does no work unless explicitly enabled', async t => {
        const previous = process.env.KIRA_DECISIONS_ENABLED; delete process.env.KIRA_DECISIONS_ENABLED;
        const resolve = t.mock.method(resolver, 'resolveModelForTaskAsync', async () => { throw new Error('Unexpected routing lookup'); });
        try { assert.equal(await classifyWithDecisions('Привет'), null); assert.equal(resolve.mock.callCount(), 0); }
        finally { if (previous !== undefined) process.env.KIRA_DECISIONS_ENABLED = previous; }
    });

    test('preserves provider-pure Gemini and local routes', async t => {
        let provider: 'gemini' | 'lmstudio' = 'gemini';
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gemini-full', modelRef: { provider, model: 'synthetic-model' } }) as any);
        const call = t.mock.method(decisionAdapter, 'createDecision', async () => { throw new Error('OpenAI must not be called'); });
        await enabled(async () => {
            assert.equal(await classifyWithDecisions('Синтетический запрос'), null);
            provider = 'lmstudio'; assert.equal(await classifyWithDecisions('Синтетический запрос'), null);
            assert.equal(call.mock.callCount(), 0);
        });
    });

    test('does not replace a pinned free-dialogue classifier with Luna Decisions', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced',
            modelRef: { provider: 'openai', model: 'synthetic/service-free', allowFallback: false } }) as any);
        const call = t.mock.method(decisionAdapter, 'createDecision', async () => { throw new Error('No alternate classifier'); });
        await enabled(async () => { assert.equal(await classifyWithDecisions('Синтетический запрос'), null); assert.equal(call.mock.callCount(), 0); });
    });

    test('returns routing, independent actions and context signals in one request', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        let body: any;
        t.mock.method(decisionAdapter, 'createDecision', async (request: Record<string, unknown>) => {
            body = request;
            return { model: 'gpt-6-luna', answers: [
                { type: 'choice', name: 'intent', choice: 'ВЕБ_ПОИСК', confidence: 0.95, probabilities: [{ value: 'ВЕБ_ПОИСК', probability: 0.95 }, { value: 'РАЗГОВОР', probability: 0.05 }] },
                { type: 'choice', name: 'memory', choice: 'light' }, { type: 'choice', name: 'complexity', choice: 'complex' }, { type: 'choice', name: 'role', choice: 'мама' },
                { type: 'choice', name: 'reminder_action', choice: 'create', confidence: 0.98 },
                { type: 'predicate', name: 'action_0', probability: 0.99 },
            ], usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 } };
        });
        await enabled(async () => {
            const result = await classifyWithDecisions('Найди синтетическую афишу и напомни выбрать');
            assert.equal(body.model, 'gpt-6-luna'); assert.ok(body.questions.length > 4);
            assert.equal(result?.intent, 'ВЕБ_ПОИСК'); assert.equal(result?.details.memoryNeed, 'light');
            assert.equal(result?.details.responseComplexity, 'complex'); assert.equal(result?.details.relationshipRole, 'мама');
            assert.ok(result?.subIntents?.some(item => item.intent === 'НАПОМИНАНИЕ'));
        });
    });

    test('falls back to the configured classifier on gateway failure or refusal', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        const call = t.mock.method(decisionAdapter, 'createDecision', async () => { throw new Error('Unsupported gateway endpoint'); });
        await enabled(async () => { assert.equal(await classifyWithDecisions('Синтетический запрос'), null); });
        call.mock.restore();
        t.mock.method(decisionAdapter, 'createDecision', async () => ({ model: 'gpt-6-luna', answers: [{ type: 'refusal', name: 'intent' }] }));
        await enabled(async () => { assert.equal(await classifyWithDecisions('Синтетический запрос'), null); });
    });

    test('uses documented choice confidence and preserves reminder cancellation', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        t.mock.method(decisionAdapter, 'createDecision', async () => ({ model: 'gpt-6-luna', answers: [
            { type: 'choice', name: 'intent', choice: 'НАПОМИНАНИЕ', confidence: 0.95 },
            { type: 'choice', name: 'memory', choice: 'none' }, { type: 'choice', name: 'complexity', choice: 'routine' }, { type: 'choice', name: 'role', choice: 'none' },
            { type: 'choice', name: 'reminder_action', choice: 'cancel' },
        ] }));
        await enabled(async () => {
            const result = await classifyWithDecisions('Отмени синтетическое напоминание');
            assert.equal(result?.confidenceLevel, 'ВЫСОКИЙ'); assert.equal(result?.details.reminderAction, 'cancel');
        });
    });

    test('a categorical decision distinguishes the requested perspective from an explicit selfie', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        t.mock.method(decisionAdapter, 'createDecision', async () => ({ model: 'gpt-6-luna', answers: [
            { type: 'choice', name: 'intent', choice: 'ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ', confidence: 0.95 },
            { type: 'choice', name: 'character_moment', choice: 'photo', confidence: 0.95 },
            { type: 'choice', name: 'memory', choice: 'none' }, { type: 'choice', name: 'complexity', choice: 'routine' }, { type: 'choice', name: 'role', choice: 'none' },
        ] }));
        await enabled(async () => {
            const result = await classifyWithDecisions('Покажи со спины, как ты это делаешь');
            assert.equal(result?.details.characterMoment, 'photo');
        });
    });

    test('photo follow-up is resolved in the same decision only for personal photos', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        let moment = 'photo', probability = .95;
        const call = t.mock.method(decisionAdapter, 'createDecision', async () => ({ model: 'gpt-6-luna', answers: [
            { type: 'choice', name: 'intent', choice: moment === 'talk' ? 'РАЗГОВОР' : 'ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ', confidence: .95 },
            { type: 'choice', name: 'character_moment', choice: moment },
            { type: 'predicate', name: 'photo_follow_up', probability },
            { type: 'choice', name: 'memory', choice: 'none' }, { type: 'choice', name: 'complexity', choice: 'routine' }, { type: 'choice', name: 'role', choice: 'none' },
        ] }));
        await enabled(async () => {
            assert.equal((await classifyWithDecisions('Да, покажи мастерскую'))?.details.photoFollowUp, true);
            moment = 'selfie';
            probability = .05;
            assert.equal((await classifyWithDecisions('Сделай новое селфи'))?.details.photoFollowUp, false);
            moment = 'talk';
            probability = .99;
            assert.equal((await classifyWithDecisions('Как проходит вечер?'))?.details.photoFollowUp, undefined);
        });
        assert.equal(call.mock.callCount(), 3);
        const request = call.mock.calls[0].arguments[0] as { questions: { type: string; name: string }[] };
        assert.ok(request.questions.some(q => q.type === 'predicate' && q.name === 'photo_follow_up'));
    });

    test('carries MCP source selection in the same categorical request without inventing arguments', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        const call = t.mock.method(decisionAdapter, 'createDecision', async () => ({ model: 'gpt-6-luna', answers: [
            { type: 'choice', name: 'intent', choice: 'РАЗГОВОР', confidence: 0.95 },
            { type: 'choice', name: 'memory', choice: 'none' }, { type: 'choice', name: 'complexity', choice: 'routine' }, { type: 'choice', name: 'role', choice: 'none' },
            { type: 'choice', name: 'mcp_access', choice: 'read' },
        ] }));
        await enabled(async () => {
            const result = await classifyWithDecisions('Получи синтетические данные из MCP');
            assert.equal(result?.details.mcpAccess, 'read'); assert.equal(call.mock.callCount(), 1);
            assert.equal(result?.details.mcpAllowWeb, false);
            assert.equal((result?.details as any).mcpArguments, undefined);
        });
    });

    test('uses the existing OpenAI client transport for the new endpoint', async t => {
        const request = t.mock.method(openaiProviderAdapter.client, 'post', async () => ({ model: 'gpt-6-luna', answers: [] }) as any);
        await openaiProviderAdapter.createDecision!({ model: 'gpt-6-luna', input: 'synthetic', questions: [] });
        assert.equal(request.mock.calls[0].arguments[0], '/decisions');
        const options = request.mock.calls[0].arguments[1] as any;
        assert.equal(options.timeout, 5000); assert.equal(options.maxRetries, 0);
    });

    test('carries live Telegram profile lookup in the same decision request', async t => {
        t.mock.method(resolver, 'resolveModelForTaskAsync', async () => ({ presetName: 'gpt-balanced', modelRef: { provider: 'openai', model: 'synthetic-classifier' } }) as any);
        const call = t.mock.method(decisionAdapter, 'createDecision', async (request: any) => {
            assert.ok(request.questions.some((question: any) => question.name === 'telegram_profile'));
            return { model: 'gpt-6-luna', answers: [
                { type: 'choice', name: 'intent', choice: 'РАЗГОВОР', confidence: 0.95 },
                { type: 'choice', name: 'memory', choice: 'full' }, { type: 'choice', name: 'complexity', choice: 'routine' }, { type: 'choice', name: 'role', choice: 'none' },
                { type: 'predicate', name: 'telegram_profile', probability: 0.99 },
            ] } as any;
        });
        await enabled(async () => { assert.equal((await classifyWithDecisions('Подскажи его номер'))?.details.telegramProfile, true); assert.equal(call.mock.callCount(), 1); });
    });
});
