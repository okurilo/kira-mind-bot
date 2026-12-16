import assert from 'node:assert/strict';
import { test } from 'node:test';
import bigInt from 'big-integer';
import { Api } from 'telegram';
import * as completion from '../ai/chatCompletion';
import { config } from '../config';
import { runKiraRuntime } from '../orchestration/runtime/kernel';
import type { KiraRuntimeInput } from '../orchestration/runtime/types';
import * as residence from '../services/kiraResidenceService';
import * as telegram from '../services/telegram';
import * as self from '../utils/kiraSelfMemory';

const range = { since: '2026-03-04T00:00:00.000Z', until: '2026-03-05T00:00:00.000Z' };
const owner = 901;
const firstContact = 902;
const otherContact = 903;
const firstTitle = 'Мирон Учебный';
const otherTitle = 'Лада Учебная';
const requestText = 'Можешь сверстать учебный плакат к четвергу? Макет нужен к четвергу, потому что печать назначена на пятницу.';
const answerText = 'Да, пришлю макет в четверг.';
const forwardedText = 'Я уже отправила образец жюри.';
const attachmentCaption = 'На фото учебный образец.';
const date = Date.parse(range.since) / 1000 + 10;

for (const scenario of ['complete', 'partial', 'empty-synthesis'] as const) {
    test(`private overview brings only attributable evidence to the conversation prompt (${scenario})`, async t => {
        const partial = scenario === 'partial';
        const oldOwner = config.allowedUserId;
        config.allowedUserId = owner;
        t.after(() => { config.allowedUserId = oldOwner; });
        const chats = [
            { id: firstContact, title: firstTitle, isUser: true, entity: new Api.User({ id: bigInt(firstContact), firstName: firstTitle }) },
            { id: otherContact, title: otherTitle, isUser: true, entity: new Api.User({ id: bigInt(otherContact), firstName: otherTitle }) },
        ];
        const messages = new Map([
            [String(firstContact), [
                { id: 21, date, message: forwardedText, out: true, fromId: { userId: owner }, fwdFrom: { fromName: 'Вера Учебная' } },
                { id: 20, date, message: answerText, out: true, fromId: { userId: owner }, replyTo: { replyToMsgId: 19 } },
                { id: 19, date, message: requestText, fromId: { userId: firstContact } },
            ]],
            [String(otherContact), [
                { id: 31, date, message: attachmentCaption + (partial ? ' х'.repeat(650) : ''), fromId: { userId: otherContact },
                    media: { className: 'MessageMediaPhoto' }, replyTo: { replyToMsgId: 18 } },
            ]],
        ]);
        t.mock.method(telegram, 'initTelegramClient', async () => ({
            async *iterDialogs() { yield* chats; },
            async getInputEntity(chatId: string) { return chatId; },
            async getMessages(chatId: string | undefined, args: { offsetId?: number; limit: number; ids?: number[] }) {
                const ids = args.ids;
                if (ids) {
                    return chats.flatMap(chat => (messages.get(String(chat.id)) ?? []).filter(message => ids.includes(message.id))
                        .map(message => ({ ...message, peerId: new Api.PeerUser({ userId: bigInt(chat.id) }), chat: chat.entity })));
                }
                if (!chatId) return [];
                return (messages.get(chatId) ?? []).filter(message => !args.offsetId || message.id < args.offsetId).slice(0, args.limit);
            },
        }) as any);
        const residenceRead = t.mock.method(residence, 'getKiraResidence', async () => { throw Error('Unexpected self residence read'); });
        const selfRead = t.mock.method(self, 'getRecentKiraSelfEvents', async () => { throw Error('Unexpected self memory read'); });

        const finalText = 'Мирон Учебный — попросил макет к четвергу, потому что печать назначена на пятницу. Ты согласился прислать макет. Ты также переслал сообщение Веры Учебной о том, что она отправила образец жюри.';
        const synthesis = t.mock.method(completion, 'createChatCompletionForTask', async (_task: string, request: any) => {
            const prompt = request.messages[1].content as string;
            assert.doesNotMatch(prompt, /СТАРАЯ_ПАМЯТЬ|СТАРЫЙ_ОТВЕТ|СТАРАЯ_СВОДКА/u);
            const section = prompt.split('Сообщения для обзора личных переписок Telegram:\n')[1];
            assert.ok(section);
            const overview = JSON.parse(section.split('\n')[0]);
            assert.equal(overview.since, range.since);
            assert.equal(overview.until, range.until);
            assert.equal(overview.complete, !partial);
            assert.deepEqual(overview.chats.map((chat: any) => [chat.chatId, chat.chatTitle]), [
                [String(firstContact), firstTitle], [String(otherContact), otherTitle],
            ]);
            const [first, other] = overview.chats;
            assert.deepEqual(first.messages.map((message: any) => [message.messageId, message.sender, message.text]), [
                [19, { role: 'contact', id: String(firstContact) }, requestText],
                [20, { role: 'owner', id: String(owner) }, answerText],
                [21, { role: 'owner', id: String(owner) }, forwardedText],
            ]);
            assert.equal(first.messages[1].replyToMessageId, 19);
            assert.deepEqual(first.messages[2].forward, { source: 'Вера Учебная' });
            assert.equal(other.messages[0].messageId, 31);
            assert.equal(other.messages[0].sender.role, 'contact');
            assert.equal(other.messages[0].mediaType, 'MessageMediaPhoto');
            assert.equal(other.messages[0].replyToMessageId, 18);
            assert.equal(Boolean(other.messages[0].textTruncated), partial);
            assert.match(other.messages[0].text, /^На фото учебный образец\./u);
            assert.equal(prompt.split(requestText).length, 2, 'The same source text appears once in the prompt');
            assert.match(prompt, /"incoming":1,"outgoing":2,"total":3/u);
            assert.match(prompt, /для каждого содержательного пункта назови конкретный чат его точным chatTitle/iu);
            assert.match(prompt, /кто отправил сообщение в этот чат, кто сказал процитированное и о ком шла речь/u);
            assert.match(prompt, /причину называй только если она указана/iu);
            assert.match(prompt, /срок, действие или его исполнитель неясны/u);
            return { choices: [{ message: { content: scenario === 'empty-synthesis' ? '' : finalText } }] } as any;
        });
        const input: KiraRuntimeInput = {
            ctx: {
                from: { id: owner }, chat: { id: owner, type: 'private' },
                session: { messageHistory: [], reminders: [], domains: {}, dialogueSummary: 'СТАРАЯ_СВОДКА', lastSummarizedIndex: -1 },
            } as unknown as KiraRuntimeInput['ctx'],
            message: 'Что важного произошло за день в личных переписках Telegram?',
            classification: {
                intent: 'ПРОВЕРКА_СООБЩЕНИЙ', confidenceLevel: 'ВЫСОКИЙ',
                details: { messagesCheckType: 'ANALYZE_CONVERSATION', memoryNeed: 'none' },
            },
            isForwarded: false, forwardFrom: '', recurringTaskRun: partial,
            enrichedContextFromMemory: 'СТАРАЯ_ПАМЯТЬ',
            messageHistory: [{ role: 'bot', content: 'СТАРЫЙ_ОТВЕТ', timestamp: new Date() }],
        };
        const decide = t.mock.fn(async () => ({ calls: [{ id: 'overview', tool: 'telegram.overviewPrivate', args: range }] }));
        const result = await runKiraRuntime(input, { decide, persist: async () => {} });
        assert.equal(decide.mock.callCount(), 1);
        assert.equal(synthesis.mock.callCount(), 1);
        assert.equal(residenceRead.mock.callCount(), 0);
        assert.equal(selfRead.mock.callCount(), 0);
        if (scenario === 'empty-synthesis') {
            assert.equal(result.operationStatus, 'failed');
            assert.match(result.responseText, /Не удалось сформировать ответ по полученной переписке/u);
            assert.equal(input.ctx.session.telegramOverviewFollowup, undefined);
            return;
        }
        assert.ok(result.responseText.startsWith(finalText));
        if (partial) assert.match(result.responseText, /Обзор частичный.*сокращ/u);
        else {
            assert.equal(result.responseText, finalText);
            const marker = input.ctx.session.telegramOverviewFollowup;
            assert.ok(marker);
            let followupPrompt = '';
            synthesis.mock.mockImplementation(async (_task: string, request: any) => {
                followupPrompt = request.messages[1].content;
                throw Error('Synthetic final model failure');
            });
            const followup = await runKiraRuntime({
                ...input, message: 'Кто отправил образец жюри?',
                messageHistory: [...input.messageHistory, { role: 'bot', content: result.responseText, timestamp: new Date() }],
                classification: { ...input.classification, details: { ...input.classification.details, telegramOverviewFollowup: true } },
            }, { decide, persist: async () => {} });
            assert.equal(followup.operationStatus, 'failed');
            assert.equal(input.ctx.session.telegramOverviewFollowup, marker);
            assert.equal(decide.mock.callCount(), 1);
            assert.equal(synthesis.mock.callCount(), 2);
            assert.match(followupPrompt, /только для определения пункта/u);
            assert.match(followupPrompt, /"source":"Вера Учебная"/u);
            assert.doesNotMatch(followupPrompt, /СТАРАЯ_ПАМЯТЬ|СТАРЫЙ_ОТВЕТ|СТАРАЯ_СВОДКА/u);
            assert.equal(residenceRead.mock.callCount(), 0);
            assert.equal(selfRead.mock.callCount(), 0);
        }
    });
}
