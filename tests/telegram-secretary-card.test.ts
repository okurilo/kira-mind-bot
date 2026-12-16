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
    view: 'Для меня определённость с датой важнее выбора между утром & вечером.',
};

test('Both cards attribute escaped source quotes and render only the checked view', () => {
    const withFreeText = { ...advice, text: 'Ты выбрал утро.' };
    for (const render of [renderRichHtml, renderFallbackHtml]) {
        const adviceOnly = render(secretaryBlocks(proposal.chatTitle, withFreeText));
        const combined = render(proposalBlocks(proposal, withFreeText));
        for (const card of [adviceOnly, combined]) {
            assert.match(card, /Лена &lt;Альфа&gt;/);
            assert.match(card, /А если &lt;макет&gt; &amp; ключ не готовы, можно приехать завтра\?[^\n]*Ты написал\(а\)/);
            assert.match(card, /Я предпочитаю утро\. Уточни, пожалуйста, срок\.[^\n]*Собеседник написал\(а\)/);
            assert.match(card, /Для меня определённость с датой важнее выбора между утром &amp; вечером\./);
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

test('The server offers only one voluntary next step and asks for timed consent once', () => {
    const decision = renderPlainText(secretaryBlocks('', { ...advice, nextStep: 'confirm' }));
    assert.match(decision, /соберу в одну карточку.*Только факты из переписки/);
    assert.doesNotMatch(renderPlainText(secretaryBlocks('', { ...advice, kind: 'obstacle', nextStep: 'plan' })), /Хочешь|напомнить/);
    const reminderAdvice = { ...advice, nextStep: 'set_reminder' as const };
    const untimed = renderPlainText(secretaryBlocks('', reminderAdvice));
    assert.match(untimed, /Если хочешь, я могу напомнить/);
    assert.doesNotMatch(untimed, /соберу в одну карточку/);
    const combined = renderPlainText(proposalBlocks(proposal, reminderAdvice));
    assert.doesNotMatch(combined, /я могу напомнить|соберу в одну карточку/);
    assert.match(combined, /Создать это напоминание\?/);
});

test('different reasoning on the same kind of decision appears without template substitution', () => {
    const views = ['Мой критерий — время в пути, потому что расстояние почти одинаковое.',
        'У меня в приоритете предсказуемая оплата, когда срок заранее неизвестен.'];
    const cards = views.map(view => renderPlainText(secretaryBlocks('', { ...advice, view })));
    assert.ok(cards[0].includes(views[0]) && !cards[0].includes(views[1]));
    assert.ok(cards[1].includes(views[1]) && !cards[1].includes(views[0]));
});
