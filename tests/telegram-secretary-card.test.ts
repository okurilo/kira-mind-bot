import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TelegramSecretaryOpinion } from '../ai/telegramReminderReview';
import { USER_TIMEZONE } from '../constants';
import type { TelegramReminderProposal } from '../services/telegramReminderProposals';
import { renderFallbackHtml, renderPlainText, renderRichHtml } from '../utils/richMessage';
import { proposalBlocks, secretaryBlocks } from '../utils/telegramSecretaryCard';

const proposal: TelegramReminderProposal = {
    id: 'example', chatId: '51', chatTitle: 'Лена\n<Альфа>', anchorMessageId: 7, reviewedThroughId: 9,
    text: 'Забрать <макет> & ключ', timing: 'suggested', remindAt: '2030-07-12T10:15:00Z',
    sourceEvidence: [{ messageId: 7, quote: 'Приватная цитата' }],
    createdAt: 0, expiresAt: 1, status: 'pending', ownerId: 42,
};
const ownerQuote = { messageId: 7, role: 'owner', quote: 'А если <макет> & ключ не готовы, можно приехать завтра?' } as const;
const requestQuote = { messageId: 9, role: 'counterpart', quote: 'Я предпочитаю утро. Уточни, пожалуйста, срок.' } as const;
const advice: TelegramSecretaryOpinion = {
    kind: 'decision', anchorMessageId: 9, confidence: .98,
    evidence: [ownerQuote, requestQuote],
    participation: { ...requestQuote, type: 'direct_request' },
    nextStep: 'clarify',
};

test('Both cards attribute escaped source quotes and use the same server template', () => {
    const withFreeText = { ...advice, text: 'Ты выбрал утро.' };
    for (const render of [renderRichHtml, renderFallbackHtml]) {
        const adviceOnly = render(secretaryBlocks(proposal.chatTitle, withFreeText));
        const combined = render(proposalBlocks(proposal, withFreeText));
        for (const card of [adviceOnly, combined]) {
            assert.match(card, /Лена &lt;Альфа&gt;/);
            assert.match(card, /А если &lt;макет&gt; &amp; ключ не готовы, можно приехать завтра\?[^\n]*Ты написал\(а\)/);
            assert.match(card, /Я предпочитаю утро\. Уточни, пожалуйста, срок\.[^\n]*Собеседник написал\(а\)/);
            assert.match(card, /стоит уточнить детали, если вопрос ещё открыт\./);
            assert.doesNotMatch(card, /Приватная цитата/);
            assert.doesNotMatch(card, /Ты выбрал/);
        }
        assert.doesNotMatch(adviceOnly, /напоминание|Забрать/);
        assert.match(combined, /Забрать &lt;макет&gt; &amp; ключ/);
        assert.match(combined, /Предлагаю напомнить/);
        assert.ok(combined.includes(USER_TIMEZONE));
        assert.match(combined, /Создать это напоминание\?/);
    }
});

test('Plain fallback keeps the action and agreed time separate from optional advice', () => {
    const card = renderPlainText(proposalBlocks({ ...proposal, timing: 'explicit' }));
    assert.ok(card.includes(proposal.text));
    assert.doesNotMatch(card, /Предлагаю/);
    const time = new Date(proposal.remindAt).toLocaleTimeString('ru-RU', {
        timeZone: USER_TIMEZONE, hour: '2-digit', minute: '2-digit',
    });
    assert.ok(card.includes(time));
    const plainAdvice = renderPlainText(secretaryBlocks('', advice));
    assert.ok(plainAdvice.includes('Личная переписка'));
    assert.ok(plainAdvice.includes(ownerQuote.quote));
    assert.ok(plainAdvice.includes(requestQuote.quote));
});

test('Other suggestions give the owner room to choose, and a timed proposal asks for consent once', () => {
    assert.match(renderPlainText(secretaryBlocks('', { ...advice, nextStep: 'confirm' })), /Можно заглянуть в переписку и сверить детали/);
    assert.match(renderPlainText(secretaryBlocks('', { ...advice, nextStep: 'plan' })), /проще разобраться, если выбрать один ближайший шаг/);
    const reminderAdvice = { ...advice, nextStep: 'set_reminder' as const };
    assert.match(renderPlainText(secretaryBlocks('', reminderAdvice)), /Если хочешь, я могу напомнить/);
    const combined = renderPlainText(proposalBlocks(proposal, reminderAdvice));
    assert.doesNotMatch(combined, /я могу напомнить/);
    assert.match(combined, /Создать это напоминание\?/);
});

test('the reason for a comparison follows the selected criterion', () => {
    const route = renderPlainText(secretaryBlocks('', { ...advice, decisionApproach: 'compare_route' }));
    assert.match(route, /сколько времени займёт дорога/);
    const priorities = renderPlainText(secretaryBlocks('', { ...advice, decisionApproach: 'compare_facts' }));
    assert.match(priorities, /без чего точно не обойтись/);
    assert.doesNotMatch(priorities, /дорога|платежей/);
});
