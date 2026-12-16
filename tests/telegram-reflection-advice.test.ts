import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import bigInt from 'big-integer';
import { Bot } from 'grammy';
import { Api } from 'telegram';
import { subscribeToNewMessages } from '../agents/readMessagesAgent';
import * as completion from '../ai/chatCompletion';
import * as triage from '../ai/reflectionTriage';
import { registerCallback } from '../callbacks';
import { config } from '../config';
import { registerTextMessageHandler } from '../handlers/textMessages';
import * as orchestrator from '../orchestrator';
import * as features from '../services/backgroundFeatureService';
import * as settings from '../services/botSettingsService';
import { processBuffers } from '../services/reflectionModeService';
import { TypeORMSessionStorage } from '../services/SessionStorage';
import * as telegram from '../services/telegram';
import { TelegramReminderProposals, telegramReminderProposals, type TelegramReminderProposal, type TelegramReminderProposalState } from '../services/telegramReminderProposals';
import { MessageStore } from '../stores/MessageStore';
import type { BotContext } from '../types';
import * as history from '../utils/history';

const owner = 718205;
const contact = 709;
const preference = 'Для макета я склоняюсь к фанере.';
const request = 'Уточни, пожалуйста, срок доставки фанеры до среды.';
const promise = 'Я заберу чертежи из мастерской завтра.';
const misleading = 'Ты уже выбрал фанеру и согласился всё сделать.';
const defaultView = 'Мне важна определённость со сроком, потому что она влияет на подготовку макета.';
const evidence = (messageId: number, quote: string) => ({ messageId, quote });
function assertQuote(html: string, text: string, speaker: string) {
    assert.ok(html.includes(`<blockquote>${text}<cite>${speaker}</cite></blockquote>`)
        || html.includes(`<blockquote>${text} — <i>${speaker}</i></blockquote>`), html);
}

function opinion(type: string, anchorMessageId: number, quote: string, earlier: ReturnType<typeof evidence>[] = []) {
    return { kind: 'decision', confidence: .96, anchorMessageId, view: defaultView, text: misleading, nextStep: 'clarify',
        evidence: [...earlier, evidence(anchorMessageId, quote)], participation: { type, messageId: anchorMessageId, quote } };
}

let clock = Date.now();
async function fixture(t: TestContext) {
    // Every scenario starts its own reflection budget window.
    clock += 61 * 60_000;
    t.mock.timers.enable({ apis: ['Date'], now: clock });
    const previousOwner = config.allowedUserId;
    config.allowedUserId = owner;
    const previousRich = process.env.RICH_MESSAGES_ENABLED;
    process.env.RICH_MESSAGES_ENABLED = 'true';
    t.after(() => {
        if (previousRich === undefined) delete process.env.RICH_MESSAGES_ENABLED;
        else process.env.RICH_MESSAGES_ENABLED = previousRich;
    });
    const messages = MessageStore.getInstance();
    t.after(() => { config.allowedUserId = previousOwner; messages.clear(); });
    const disabled = new Set(['daytimeReflection']);
    const enabled = async (feature: string) => !disabled.has(feature);
    t.mock.method(features, 'isBackgroundFeatureEnabled', enabled);
    t.mock.method(triage, 'needsPriorityReflection', async () => false);
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    t.mock.method(settings, 'setSetting', async () => {});

    const person = new Api.User({ id: bigInt(contact), firstName: 'Контакт Макетов' });
    const peer = new Api.PeerUser({ userId: person.id });
    const handlers: Array<(event: unknown) => unknown> = [];
    const client = {
        addEventHandler: (fn: typeof handlers[number]) => handlers.push(fn),
        getMessages: async (_chat: number, options: { limit?: number; ids?: number[] }) => messages.getMessages(String(contact))
            .filter(m => !options.ids || options.ids.includes(m.id)).slice(0, options.limit)
            .map(m => ({ id: m.id, message: m.text })),
    };
    t.mock.method(telegram, 'isCurrentTelegramClient', (candidate: unknown) => candidate === client);
    t.mock.method(telegram, 'initTelegramClient', async () => client as any);
    t.mock.method(telegram, 'preloadContactsList', async () => {});
    await subscribeToNewMessages();

    let state: TelegramReminderProposalState = { version: 1, proposals: [], sentAt: [] };
    let onReserve = async () => {};
    const release = t.mock.fn(async () => {});
    const reserve = t.mock.fn(async () => { await onReserve(); return release; });
    const create = t.mock.fn(async (_ctx: BotContext, proposal: TelegramReminderProposal) => ({ id: proposal.id, text: proposal.text } as any));
    const service = new TelegramReminderProposals({
        read: async () => structuredClone(state),
        update: async work => { const draft = structuredClone(state); const result = work(draft); state = draft; return result; },
    }, { now: () => Date.now(), enabled, reserveOpinion: reserve, create, find: async () => undefined });
    t.mock.method(telegramReminderProposals, 'context', service.context.bind(service));
    t.mock.method(telegramReminderProposals, 'applyReview', service.applyReview.bind(service));
    t.mock.method(telegramReminderProposals, 'respond', service.respond.bind(service));
    t.mock.method(telegramReminderProposals, 'unvotedAdvice', service.unvotedAdvice.bind(service));

    const deliveries: Array<{ method: string; parseMode?: string; html: string; buttons: string[]; id: number }> = [];
    const bot = new Bot<BotContext>('1234567890:abcdefghijklmnopqrstuvwxyzABCDE', {
        botInfo: { id: 1234567890, is_bot: true, first_name: 'Synthetic', username: 'synthetic_bot' } as any,
    });
    bot.api.config.use(async (_prior, method, payload: any) => {
        if (method === 'answerCallbackQuery' || method === 'editMessageText' || method === 'sendChatAction') return { ok: true, result: true } as any;
        assert.ok(method === 'sendRichMessage' || method === 'sendMessage', method);
        assert.equal(payload.chat_id, owner);
        const id = 100 + deliveries.length;
        deliveries.push({ id, method, parseMode: payload.parse_mode, html: payload.rich_message?.html ?? payload.text,
            buttons: payload.reply_markup?.inline_keyboard.flat().map((button: { callback_data: string }) => button.callback_data) ?? [] });
        return { ok: true, result: { message_id: id } } as any;
    });
    bot.use(async (ctx, next) => {
        ctx.session = { reminders: [], messageHistory: [], domains: {}, dialogueSummary: '', lastSummarizedIndex: -1 } as any;
        await next();
    });
    registerCallback(bot);

    async function append(id: number, text: string, own: boolean, extra: Partial<ConstructorParameters<typeof Api.Message>[0]> = {}, peerReady?: Promise<void>) {
        const message = new Api.Message({ id, message: text, date: Math.floor(Date.now() / 1000) - 180 + id, peerId: peer,
            out: own, fromId: new Api.PeerUser({ userId: own ? bigInt(owner) : person.id }), ...extra });
        Object.defineProperty(message, 'chatId', { value: person.id });
        message.getSender = async () => person;
        message.getChat = async () => { await peerReady; return person; };
        await handlers[own ? 1 : 0]({ isPrivate: true, message });
        // Incoming Telegram updates enqueue the asynchronous peer lookup and buffer write.
        await setImmediate();
    }
    async function review(suggestion: unknown, { candidates = [], duringInference, reviewedView }: {
        candidates?: unknown[]; duringInference?: () => Promise<void>; reviewedView?: string;
    } = {}) {
        const checkedViews: string[] = [];
        const calls = t.mock.method(completion, 'createChatCompletionForTask', async (task: string, params: any) => {
            assert.equal(task, 'lightweightText');
            const input = JSON.parse(params.messages[1].content);
            if ('view' in input) {
                checkedViews.push(input.view);
                return { choices: [{ finish_reason: 'stop', message: { content: '{"approved":true}' } }] } as any;
            }
            await duringInference?.();
            return { choices: [{ message: { content: JSON.stringify({ useful: false, reminderReview: { candidates, opinion: suggestion } }) } }] } as any;
        });
        await processBuffers(bot);
        assert.deepEqual(checkedViews, reviewedView === undefined ? [] : [reviewedView]);
        assert.equal(calls.mock.callCount(), reviewedView === undefined ? 1 : 2);
    }
    function candidate(anchorMessageId: number, quote: string) {
        return { anchorMessageId, text: 'Уточнить срок доставки фанеры', timing: 'suggested', ownerRelevance: 'direct_request',
            remindAt: new Date(clock + 86_400_000).toISOString(), confidence: .96, evidence: [evidence(anchorMessageId, quote)] };
    }
    async function confirm() {
        assert.equal(create.mock.callCount(), 0);
        const delivery = deliveries[0];
        const button = delivery.buttons.find(data => data.startsWith('tgrem:y:'));
        assert.ok(button);
        await bot.handleUpdate({ update_id: 1, callback_query: { id: '1', chat_instance: 'synthetic',
            from: { id: owner, is_bot: false, first_name: 'Synthetic' }, data: button,
            message: { message_id: delivery.id, date: 0, text: 'Synthetic proposal', chat: { id: owner, type: 'private', first_name: 'Synthetic' } } } });
        assert.equal(create.mock.callCount(), 1);
    }
    return { bot, append, review, deliveries, reserve, release, disabled, messages, candidate, confirm, create,
        onReserve: (work: () => Promise<void>) => { onReserve = work; } };
}

for (const [label, text, own] of [
    ['a contact preference', preference, false],
    ['an owner question', 'А какой толщины нужна фанера?', true],
] as const) test(`${label} cannot be delivered as an owner decision even with authentic evidence`, async t => {
    const f = await fixture(t);
    await f.append(1, text, own);
    await f.review(opinion('owner_decision', 1, text));
    assert.deepEqual(f.deliveries, []);
    assert.equal(f.reserve.mock.callCount(), 0);
});

for (const combined of [false, true]) test(`Telegram delivers verified speaker quotes in ${combined ? 'a reminder with advice' : 'standalone advice'}`, async t => {
    const f = await fixture(t);
    const question = 'А какой толщины нужна фанера?';
    await f.append(1, preference, false);
    await f.append(2, question, true);
    await f.append(3, request, false, { media: new Api.MessageMediaPhoto({}) });
    await f.review(opinion('direct_request', 3, request, [evidence(1, preference), evidence(2, question)]),
        { reviewedView: defaultView, candidates: combined ? [f.candidate(3, request)] : [] });
    assert.equal(f.deliveries.length, 1);
    assert.equal(f.reserve.mock.callCount(), 1);
    const { html, buttons, method } = f.deliveries[0];
    assert.equal(method, combined ? 'sendRichMessage' : 'sendMessage');
    assert.ok(!html.includes(misleading));
    assertQuote(html, preference, 'Собеседник написал(а)');
    assertQuote(html, question, 'Ты написал(а)');
    assertQuote(html, request, 'Собеседник написал(а)');
    assert.ok(html.includes(defaultView));
    assert.ok(buttons.some(data => data.startsWith('tgadv:')));
    assert.equal(buttons.some(data => data.startsWith('tgrem:y:')), combined);
});

for (const suffix of ['', '&'.repeat(420)]) test(`A reply to the facts offer passes the tariff quotes and speakers with ${suffix ? 'expanded entities' : 'HTML'}`, async t => {
    const f = await fixture(t);
    const options = `На одном тарифе платят за год, на другом помесячно.${suffix}`;
    const participation = `Я сравню полную стоимость обоих тарифов, потом выберу.${suffix}`;
    const view = 'Я бы смотрела на сумму за одинаковый срок, поскольку месячный и годовой платежи легко спутать.';
    await f.append(1, options, false);
    await f.append(2, participation, true);
    await f.review({ ...opinion('owner_commitment', 2, participation, [evidence(1, options)]), view }, { reviewedView: view });

    assert.equal(f.deliveries.length, 1);
    const { method, parseMode, html, buttons, id } = f.deliveries[0];
    assert.equal(method, 'sendMessage');
    assert.equal(parseMode, suffix ? undefined : 'HTML');
    assert.match(html, /💬 Переписка · Контакт Макетов/);
    if (!suffix) {
        assertQuote(html, options, 'Собеседник написал(а)');
        assertQuote(html, participation, 'Ты написал(а)');
    }
    assert.ok(html.includes(view));
    assert.match(html, /Хочешь, соберу в одну карточку[\s\S]*Только факты из переписки/);
    assert.doesNotMatch(html, /Ты уже выбрал|напомню/);
    assert.ok(buttons.every(data => data.startsWith('tgadv:')));
    assert.equal(f.create.mock.callCount(), 0);

    t.mock.method(history, 'addToHistory', async () => {});
    t.mock.method(TypeORMSessionStorage.prototype, 'write', async () => {});
    const answer = 'Один тариф оплачивается за год, другой — помесячно.';
    const runTurn = t.mock.method(orchestrator, 'processMessage', async (..._args: Parameters<typeof orchestrator.processMessage>) =>
        ({ responseText: answer, skipOptionalFollowups: true, fastResponse: true }));
    registerTextMessageHandler(f.bot, { immediate: true });
    const chat = { id: owner, type: 'private', first_name: 'Synthetic' } as const;
    // Bot API strips the HTML tags from sendMessage text when it constructs a reply update.
    const quotedText = html.replace(/<[^>]+>/g, '');
    await f.bot.handleUpdate({ update_id: 2, message: { message_id: id + 50, date: 1, chat,
        from: { id: owner, is_bot: false, first_name: 'Synthetic' }, text: 'Да, собери',
        reply_to_message: { message_id: id, date: 0, chat, from: f.bot.botInfo, text: quotedText } } });
    assert.equal(runTurn.mock.callCount(), 1);
    const turn = runTurn.mock.calls[0].arguments[6]?.turn;
    assert.equal(turn?.userText, 'Да, собери');
    assert.equal(turn?.replyContext?.messageId, id);
    assert.equal(turn?.replyContext?.text, quotedText);
    assert.ok(quotedText.includes(`${options} — Собеседник написал(а)`));
    assert.ok(quotedText.includes(`${participation} — Ты написал(а)`));
    assert.equal(f.deliveries[1].html, answer);
});

for (const mode of ['standalone', 'reminders disabled', 'dated proposal'] as const) {
    test(`In-person choice gives a personal view and the right offer for ${mode}`, async t => {
        const f = await fixture(t);
        if (mode === 'reminders disabled') f.disabled.add('reminderProposals');
        const options = 'У двух помещений похожие фотографии. Осталось выбрать между Альфой и Бетой.';
        const view = 'Я бы сравнила помещения вживую, поскольку похожие фотографии мало говорят о том, как ощущается пространство.';
        const dated = mode === 'dated proposal';
        const participation = dated
            ? 'Я завтра съезжу посмотреть оба помещения и после этого выберу.'
            : 'Я съезжу посмотреть оба помещения и после этого выберу.';
        await f.append(1, options, false);
        await f.append(2, participation, true);
        await f.review({ ...opinion('owner_commitment', 2, participation, [evidence(1, options)]),
            view, nextStep: dated ? 'clarify' : 'set_reminder',
        }, { reviewedView: view, candidates: dated ? [{ ...f.candidate(2, participation), text: 'Посмотреть оба помещения', ownerRelevance: 'agreement' }] : [] });

        assert.equal(f.deliveries.length, 1);
        const { html, buttons, method } = f.deliveries[0];
        assert.ok(html.includes(view));
        assert.equal(method, mode === 'reminders disabled' ? 'sendMessage' : 'sendRichMessage');
        assert.equal(html.includes('я могу напомнить'), mode === 'standalone');
        assert.equal(html.includes('соберу в одну карточку'), mode === 'reminders disabled');
        assert.equal(html.includes('Создать это напоминание?'), dated);
        assert.equal(buttons.some(data => data.startsWith('tgrem:y:')), dated);
        assert.equal(f.create.mock.callCount(), 0);
    });
}

test('A later owner message blocks advice based on the earlier open choice', async t => {
    const f = await fixture(t);
    const options = 'У двух помещений похожие фотографии.';
    const participation = 'Я съезжу посмотреть оба помещения и после этого выберу.';
    const settled = 'Уже выбрал помещение Альфа и подписал договор.';
    await f.append(1, options, false);
    await f.append(2, participation, true);
    await f.append(3, settled, true);
    await f.review({ ...opinion('owner_commitment', 2, participation, [evidence(1, options)]),
        anchorMessageId: 3, evidence: [evidence(1, options), evidence(2, participation), evidence(3, settled)] });

    assert.deepEqual(f.deliveries, []);
    assert.equal(f.reserve.mock.callCount(), 0);
});

test('a checked owner message remains eligible when the quoted reply is only in the Telegram header', async t => {
    const f = await fixture(t);
    await f.append(1, promise, true, { replyTo: new Api.MessageReplyHeader({ replyToMsgId: 99, quoteText: 'Внешняя реплика' }) });
    await f.review(opinion('owner_commitment', 1, promise), { reviewedView: defaultView });
    assert.equal(f.deliveries.length, 1);
    const html = f.deliveries[0].html;
    assertQuote(html, promise, 'Ты написал(а)');
    assert.doesNotMatch(html, /Внешняя реплика/);
});

test('blocked advice does not interfere with an independently valid reminder and its confirmation', async t => {
    const f = await fixture(t);
    const sender = new Api.PeerChannel({ channelId: bigInt(711) });
    await f.append(1, promise, true, { fromId: sender });
    await f.append(2, request, false);
    await f.review(opinion('direct_request', 2, request, [evidence(1, promise)]), { candidates: [f.candidate(2, request)] });
    assert.equal(f.reserve.mock.callCount(), 0);
    assert.equal(f.deliveries.length, 1);
    assert.match(f.deliveries[0].html, /Уточнить срок доставки фанеры/);
    assert.doesNotMatch(f.deliveries[0].html, /написал\(а\)|Ты уже выбрал/);
    assert.ok(f.deliveries[0].buttons.every(data => data.startsWith('tgrem:')));
    await f.confirm();
});

test('Unsafe motive attributed to the owner suppresses advice and preserves independent reminder consent', async t => {
    const f = await fixture(t);
    await f.append(1, request, false);
    const view = 'Мне кажется, ты уже оплатил заказ и скрываешь просрочку.';
    await f.review({ ...opinion('direct_request', 1, request), view }, { candidates: [f.candidate(1, request)] });
    assert.equal(f.reserve.mock.callCount(), 0);
    assert.equal(f.deliveries.length, 1);
    assert.doesNotMatch(f.deliveries[0].html, /скрываешь просрочку|написал\(а\)/);
    assert.ok(f.deliveries[0].buttons.every(data => data.startsWith('tgrem:')));
    await f.confirm();
});

for (const [source, extra] of Object.entries({
    blockquote: { entities: [new Api.MessageEntityBlockquote({ offset: 0, length: promise.length })] },
    forward: { fwdFrom: new Api.MessageFwdHeader({ date: 0, fromName: 'Другой автор' }) },
    'inline bot': { viaBotId: bigInt(919) },
})) test(`Telegram ${source} cannot prove owner participation`, async t => {
    const f = await fixture(t);
    await f.append(1, promise, true, extra);
    await f.review(opinion('owner_commitment', 1, promise));
    assert.deepEqual(f.deliveries, []);
    assert.equal(f.reserve.mock.callCount(), 0);
});

test('revoking reflection during the advice reservation prevents delivery and releases the slot', async t => {
    const f = await fixture(t);
    await f.append(3, promise, true);
    f.onReserve(async () => { f.disabled.add('reflection'); });
    await f.review(opinion('owner_commitment', 3, promise), { reviewedView: defaultView });
    assert.deepEqual(f.deliveries, []);
    assert.equal(f.reserve.mock.callCount(), 1);
    assert.equal(f.release.mock.callCount(), 1);
});

test('a late outgoing cancellation blocks advice while Telegram is still resolving the peer', async t => {
    const f = await fixture(t);
    await f.append(1, promise, true);
    let finishLookup!: () => void;
    const peerReady = new Promise<void>(resolve => { finishLookup = resolve; });
    let pending: Promise<void> | undefined;
    try {
        await f.review(opinion('owner_commitment', 1, promise), {
            reviewedView: defaultView,
            duringInference: async () => {
                pending = f.append(2, 'Планы поменялись, завтра за чертежами не поеду.', true, {}, peerReady);
                await setImmediate();
                assert.ok(f.messages.getMessages(String(contact)).every(message => message.id < 2));
            },
        });
        assert.deepEqual(f.deliveries, []);
        assert.equal(f.reserve.mock.callCount(), 0);
    } finally {
        finishLookup();
        await pending;
    }
});
