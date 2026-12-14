import assert from 'node:assert/strict';
import { test } from 'node:test';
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
const advice = 'Уточни <адрес> до выезда.';

test('Private advice and reminder cards escape source and model text in both Telegram HTML formats', () => {
    for (const render of [renderRichHtml, renderFallbackHtml]) {
        const adviceOnly = render(secretaryBlocks(proposal.chatTitle, advice));
        const combined = render(proposalBlocks(proposal, advice));
        for (const card of [adviceOnly, combined]) {
            assert.match(card, /Лена &lt;Альфа&gt;/);
            assert.match(card, /Уточни &lt;адрес&gt; до выезда/);
            assert.doesNotMatch(card, /Приватная цитата/);
        }
        assert.doesNotMatch(adviceOnly, /напоминание|макет/);
        assert.match(combined, /Забрать &lt;макет&gt; &amp; ключ/);
        assert.match(combined, /Предлагаю напомнить/);
        assert.ok(combined.includes(USER_TIMEZONE));
        assert.match(combined, /Создать это напоминание\?/);
    }
});

test('Plain fallback keeps the action and agreed time separate from optional advice', () => {
    const card = renderPlainText(proposalBlocks({ ...proposal, timing: 'explicit' }, '  '));
    assert.ok(card.includes(proposal.text));
    assert.doesNotMatch(card, /Предлагаю/);
    const time = new Date(proposal.remindAt).toLocaleTimeString('ru-RU', {
        timeZone: USER_TIMEZONE, hour: '2-digit', minute: '2-digit',
    });
    assert.ok(card.includes(time));
    assert.ok(renderPlainText(secretaryBlocks('', advice)).includes('Личная переписка'));
});
