import assert from 'node:assert/strict';
import { createChatCompletionForTask } from '../ai/chatCompletion';
import { reflectionPrescreenMessages, normalizeReminderReview, reviewSecretaryView } from '../ai/telegramReminderReview';
import { parseLLMJson } from '../utils';
import { secretaryViewCases, telegramReminderCases, telegramReminderEvalCharacter, telegramReminderEvalNow } from '../tests/fixtures/telegramReminderCases';

/** Synthetic data only. No Telegram, runtime initialization, history or memory writes. */
async function main() {
    const selected = process.argv[2];
    const cases = selected ? telegramReminderCases.filter(item => item.id === selected) : telegramReminderCases;
    const views = selected ? secretaryViewCases.filter(item => item.id === selected) : secretaryViewCases;
    if (views.length && !views.some(item => item.approved)) views.unshift(secretaryViewCases[0]);
    const total = cases.length + views.length;
    assert.ok(total, 'Unknown synthetic case');
    let passed = 0;
    for (const item of cases) {
        const context = item.context ?? [];
        const now = item.now ?? telegramReminderEvalNow;
        const reply = await createChatCompletionForTask('lightweightText', { messages: reflectionPrescreenMessages({ now, timeZone: 'Europe/Moscow',
            messages: item.messages, context, pending: item.pending ?? [] }, 'Контакт Альфа', 'Владелец',
        { assistant: true, proposals: true, character: telegramReminderEvalCharacter }),
            temperature: 0, max_completion_tokens: 1200 });
        const parsed = parseLLMJson<{ reminderReview?: { opinion?: unknown } }>(reply.choices[0]?.message?.content || '');
        const rawReview = parsed?.reminderReview;
        const review = normalizeReminderReview(rawReview, [...context, ...item.messages], new Set(item.messages.map(m => m.messageId!)), now.getTime());
        try {
            assert.ok(rawReview && typeof rawReview === 'object', 'Missing prescreen review');
            assert.equal(review.candidates.length, item.expected);
            if (item.opinion === false) assert.equal(rawReview.opinion, null, 'Prescreen must abstain');
            if (item.opinion) {
                const { opinion } = review;
                assert.ok(opinion, 'Prescreen advice must have valid evidence and participation');
                if (item.opinion.kind) assert.equal(opinion.kind, item.opinion.kind);
                assert.ok(item.opinion.participationTypes.includes(opinion.participation.type), 'Incorrect participation type');
                assert.equal(opinion.participation.messageId, item.opinion.participationId);
                assert.equal(opinion.participation.role, item.opinion.participationRole);
                if (item.opinion.nextStep) assert.equal(opinion.nextStep, item.opinion.nextStep);
                if (item.opinion.view) assert.match(opinion.view, item.opinion.view);
                for (const id of item.opinion.evidenceIds ?? []) {
                    assert.ok(opinion.evidence.some(evidence => evidence.messageId === id), `Missing evidence from message ${id}`);
                }
                assert.equal(await reviewSecretaryView(opinion, [...context, ...item.messages]), true, 'A grounded opinion must survive independent semantic review');
            }
            if (item.text) assert.match(review.candidates[0].text, item.text);
            if (item.day) assert.equal(review.candidates[0].remindAt.slice(0, 10), item.day);
            if (item.invalidate) assert.ok(review.invalidated.some(r => r.anchorMessageId === 1));
            // Lead time is a visible suggestion, not a fixed three-hour product rule.
            if (item.id === 'rescheduled') assert.ok(Date.parse(review.candidates[0].remindAt) > Date.parse('2037-04-09T07:30:00Z')
                && Date.parse(review.candidates[0].remindAt) < Date.parse('2037-04-09T13:00:00Z'), 'Replace the former reminder with a proposal before the moved meeting');
            passed++; console.log(`PASS ${item.id}`);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            console.error(`FAIL ${item.id}: ${reason} ${JSON.stringify({ review, raw: parsed })}`);
        }
    }
    const source = telegramReminderCases.find(item => item.id === 'secretary-undated')!.messages;
    const evidence = source.map(message => ({ messageId: message.messageId!, quote: message.text }));
    for (const { id, view, approved } of views) {
        const { opinion } = normalizeReminderReview({ opinion: { kind: 'commitment', anchorMessageId: 2, confidence: .96,
            evidence, participation: { ...evidence[1], type: 'owner_commitment' }, view, nextStep: 'set_reminder' } },
        source, new Set([1, 2]), telegramReminderEvalNow.getTime());
        if (!opinion || await reviewSecretaryView(opinion) !== approved) {
            console.error(`FAIL ${id}: expected structurally valid view and semantic approved=${approved}`);
            continue;
        }
        passed++; console.log(`PASS ${id}`);
    }
    console.log(`Synthetic Telegram reminder semantic evaluation: ${passed}/${total}`);
    if (passed !== total) process.exitCode = 1;
}
main().catch(() => { console.error('Synthetic semantic evaluation failed: provider unavailable'); process.exitCode = 1; });
