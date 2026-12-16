import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { config } from '../config';
import { buildIntentClassifierInput } from '../orchestration/intentPrompt';
import { runKiraRuntime } from '../orchestration/runtime/kernel';
import { findTelegramOverviewFollowup, rebindTelegramOverviewFollowup, rememberTelegramOverview } from '../orchestration/runtime/telegramOverviewFollowup';
import type { TelegramPrivateOverview } from '../services/telegramConversationHistory';
import type { BotContext, ConversationReplyContext, MessageHistory } from '../types';

const ownerId = 730072;
const now = Date.parse('2026-07-14T12:00:00Z');
const answer = 'В чате обсуждали, кто заберёт пробники.';
const range = { since: '2026-07-13T00:00:00.000Z', until: '2026-07-14T00:00:00.000Z' };
const overview: TelegramPrivateOverview = {
    ...range, catalogueComplete: true, found: 1, started: 1, completed: 1, unavailable: 0, truncated: false, complete: true,
    pages: [{
        ...range, chatId: '730073', chatTitle: 'Учебный чат №7', cursor: null, complete: true,
        items: [{ messageId: 55, at: '2026-07-13T12:00:00.000Z', isOwn: false, senderId: '730073', isForwarded: false, text: 'Учебное сообщение о пробниках.' }],
    }],
};

function ownerContext(t: TestContext): BotContext {
    const previous = config.allowedUserId;
    config.allowedUserId = ownerId;
    t.after(() => { config.allowedUserId = previous; });
    return {
        from: { id: ownerId }, chat: { id: ownerId, type: 'private' }, sessionStorageKey: 'api:synthetic-followup',
        session: { messageHistory: [], reminders: [], domains: {}, dialogueSummary: '', lastSummarizedIndex: -1 },
    } as unknown as BotContext;
}

function botAnswer(content: string, timestamp = now + 1): MessageHistory {
    return { role: 'bot', content, timestamp: new Date(timestamp) };
}

test('overview pointer survives serialization and binds an immediate follow-up within its original expiry', t => {
    const ctx = ownerContext(t);
    rememberTelegramOverview(ctx, answer, overview, now);
    const serialized = JSON.stringify(ctx.session);
    assert.doesNotMatch(serialized, /пробники|пробниках|Учебный чат/u);
    ctx.session = JSON.parse(serialized);
    const marker = ctx.session.telegramOverviewFollowup!;
    const followup = findTelegramOverviewFollowup(ctx, [botAnswer(answer)], undefined, now + 2);
    assert.equal(followup?.answer, answer);
    assert.equal(followup?.marker.source.since, range.since);
    assert.equal(followup?.marker.source.chats[0].messages[0].messageId, 55);
    assert.equal(findTelegramOverviewFollowup(ctx, [botAnswer(answer, now - 1)], undefined, now + 2), undefined);
    assert.equal(findTelegramOverviewFollowup(ctx, [botAnswer(answer), botAnswer('Ответ на новую тему', now + 2)], undefined, now + 3), undefined);

    const clarification = 'В исходном сообщении имя не названо.';
    rebindTelegramOverviewFollowup(ctx, marker, clarification, now + 3);
    assert.equal(ctx.session.telegramOverviewFollowup?.expiresAt, marker.expiresAt);
    assert.equal(findTelegramOverviewFollowup(ctx, [botAnswer(clarification, now + 4)], undefined, now + 5)?.answer, clarification);
    assert.equal(findTelegramOverviewFollowup(ctx, [botAnswer(clarification, now + 4)], undefined, marker.expiresAt), undefined);
});

test('overview replies resolve only to sent messages of the bound private owner channel', t => {
    const ctx = ownerContext(t);
    rememberTelegramOverview(ctx, answer, overview, now);
    const history = [botAnswer(answer), botAnswer('Ответ на новую тему', now + 2)];
    const reply: ConversationReplyContext = { messageId: 19, text: answer, kind: 'plain' };
    assert.equal(findTelegramOverviewFollowup(ctx, history, reply, now + 3), undefined);
    ctx.session.sentMessageContexts = { 19: { messageId: 19, text: answer, kind: 'plain', createdAt: now + 1 } };
    assert.equal(findTelegramOverviewFollowup(ctx, history, reply, now + 3)?.answer, answer);
    rebindTelegramOverviewFollowup(ctx, ctx.session.telegramOverviewFollowup!, 'В сообщениях имя не названо.', now + 3);
    assert.equal(findTelegramOverviewFollowup(ctx, history, reply, now + 4)?.answer, answer);
    for (const other of [
        { ...ctx, chat: { ...ctx.chat, type: 'group' } },
        { ...ctx, from: { ...ctx.from, id: ownerId + 1 } },
        { ...ctx, sessionStorageKey: 'synthetic-other-channel' },
    ]) assert.equal(findTelegramOverviewFollowup(other as BotContext, history, reply, now + 3), undefined);
});

test('classifier marks the bound answer in history and only includes a separate excerpt when needed', () => {
    const input = { message: 'Кто это?', dateTime: '12:00', mcpContext: '', telegramOverviewAnswer: answer };
    const recent = buildIntentClassifierInput({ ...input, messageHistory: [botAnswer(answer)] });
    assert.match(recent, /Бот \(обзор личных переписок Telegram\):/u);
    assert.equal(recent.split(answer).length, 2);
    const older = buildIntentClassifierInput({ ...input, messageHistory: [botAnswer('Ответ на новую тему')] });
    assert.match(older, /Ответ, связанный с источниками личного обзора Telegram/u);
    assert.equal(older.split(answer).length, 2);
});

test('a classified source question with an expired pointer does not guess or start a new overview', async t => {
    const ctx = ownerContext(t);
    const expiredAt = Date.now() - 2 * 60 * 60_000;
    rememberTelegramOverview(ctx, answer, overview, expiredAt);
    const unexpected = () => { throw Error('A source question without a valid pointer cannot call a model'); };
    const result = await runKiraRuntime({
        ctx, message: 'Кто это?', isForwarded: false, forwardFrom: '', messageHistory: [botAnswer(answer, expiredAt + 1)],
        classification: { intent: 'ПРОВЕРКА_СООБЩЕНИЙ', confidenceLevel: 'ВЫСОКИЙ',
            details: { messagesCheckType: 'ANALYZE_CONVERSATION', telegramOverviewFollowup: true } },
    }, { decide: unexpected, respond: unexpected });
    assert.equal(result.operationStatus, 'failed');
    assert.match(result.responseText, /исходн.*сообщени.*период/iu);
});
