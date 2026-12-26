import assert from 'node:assert/strict';
import { test, TestContext } from 'node:test';
import { Bot } from 'grammy';
import { config } from '../config';
import { TelegramReminderProposals, handleTelegramReminderProposalCallback, type TelegramReminderProposal,
    type TelegramReminderProposalState, type TelegramReminderProposalStore } from '../services/telegramReminderProposals';
import { ReminderService } from '../services/ReminderService';
import { normalizeReminderReview, type AdviceKind, type ReminderSourceMessage,
    type TelegramReminderCandidate, type TelegramSecretaryOpinion } from '../ai/telegramReminderReview';
import type { BotContext } from '../types';
import type { Reminder } from '../reminder';
import { zonedDateTimeToDate } from '../utils/time';

const owner = 719203;
const personalView = 'Мне важнее получить документы до следующего этапа, чтобы работа дальше не встала.';

function adviceInput(anchor: number, confidence = .98, kind: AdviceKind = 'decision') {
    const proof = { messageId: anchor, quote: 'Заберу документы из мастерской.', role: 'owner' } as const;
    const opinion: TelegramSecretaryOpinion = { anchorMessageId: anchor, confidence, kind, evidence: [proof],
        participation: { ...proof, type: 'owner_commitment' }, nextStep: 'clarify', view: personalView };
    const messages: ReminderSourceMessage[] = [{ messageId: anchor, text: proof.quote, isOwn: true,
        senderName: 'Владелец', date: new Date('2037-04-08T09:00:00Z') }];
    return { opinion, sources: { messages, newIds: new Set([anchor]) } };
}

class MemoryStore implements TelegramReminderProposalStore {
    state: TelegramReminderProposalState = { version: 1, proposals: [], sentAt: [] };
    failRead = false; failWrite = false;
    private lane: Promise<unknown> = Promise.resolve();
    async read() { if (this.failRead) throw Error('Synthetic read failure'); return structuredClone(this.state); }
    async update<T>(work: (state: TelegramReminderProposalState) => T): Promise<T> {
        const run = this.lane.catch(() => {}).then(async () => {
            const state = await this.read(), result = work(state);
            if (this.failWrite) throw Error('Synthetic write failure');
            this.state = structuredClone(state); return result;
        });
        this.lane = run; return run;
    }
}
function fixture(t: TestContext) {
    const previous = config.allowedUserId; config.allowedUserId = owner; t.after(() => { config.allowedUserId = previous; });
    const store = new MemoryStore(); let now = zonedDateTimeToDate(2037, 4, 8, 12, 0).getTime(), enabled = true, newer = false, fresh = true, sendError = false;
    const saved = new Map<string, Reminder>(), scheduled: Reminder[] = [], messages: any[] = [];
    const creator = new ReminderService({ save: async r => { saved.set(r.id, structuredClone(r)); }, register: () => {},
        schedule: r => scheduled.push(r), syncMemory: async () => {} });
    const deps = { now: () => now, enabled: async () => enabled, newerMessages: () => newer, verifyFresh: async () => fresh,
        create: async (ctx: BotContext, p: TelegramReminderProposal) => creator.createReminder(ctx, { id: p.id, text: p.text, dueDate: new Date(p.remindAt), reminderMessage: p.text }),
        find: async (id: string) => saved.get(id) };
    let service = new TelegramReminderProposals(store, deps);
    const send = async (body: { html: string }, extra: any) => {
        if (sendError) throw Error('Synthetic transport failure');
        const sent = { message_id: 800 + messages.length, body, extra }; messages.push(sent); return sent;
    };
    const api = {
        sendRichMessage: (_chat: number, body: { html: string }, extra: any) => send(body, extra),
        sendMessage: (_chat: number, text: string, extra: any) => send({ html: text }, extra),
    };
    const bot = { api } as unknown as Bot<BotContext>;
    const candidate = (anchor = 1, text = 'Взять учебный макет'): TelegramReminderCandidate => ({ anchorMessageId: anchor, text,
        remindAt: new Date(now + 86400_000).toISOString(), timing: 'suggested', ownerRelevance: 'agreement', confidence: .97,
        evidence: [{ messageId: anchor, quote: 'Учебный макет' }, { messageId: anchor + 1, quote: 'Да' }] });
    const offer = async (anchor = 1, text?: string) => service.applyReview(bot, '601', 'Контакт <Альфа>', anchor + 1, { candidates: [candidate(anchor, text)], invalidated: [] });
    const ctx = (p = store.state.proposals[store.state.proposals.length - 1]) => ({ from: { id: owner }, chat: { id: owner, type: 'private' },
        session: { reminders: [] }, callbackQuery: { message: { message_id: p.messageId, chat: { id: owner, type: 'private' } } } }) as any;
    return { store, saved, scheduled, messages, bot, candidate, offer, ctx, get service() { return service; },
        restart: () => { service = new TelegramReminderProposals(store, deps); },
        time: (ms: number) => { now += ms; }, enabled: (v: boolean) => { enabled = v; }, newer: (v: boolean) => { newer = v; },
        fresh: (v: boolean) => { fresh = v; }, sendError: () => { sendError = true; } };
}

test('a proposal is only a card; consent creates one real reminder and survives a restart and double clicks', async t => {
    const f = fixture(t); await f.offer();
    assert.equal(f.messages.length, 1); assert.equal(f.saved.size, 0); assert.equal(f.scheduled.length, 0);
    assert.match(f.messages[0].body.html, /Контакт &lt;Альфа&gt;/);
    assert.match(f.messages[0].body.html, /Предлагаю напомнить/);
    assert.doesNotMatch(f.messages[0].body.html, /заметила|заметил/u);
    const p = f.store.state.proposals[0], c = f.ctx();
    assert.match(f.messages[0].extra.reply_markup.inline_keyboard[0][0].callback_data, new RegExp(p.id));
    f.restart();
    const results = await Promise.all([f.service.respond(c, p.id, true), f.service.respond(c, p.id, true)]);
    assert.ok(results.some(r => r.status === 'created'));
    assert.equal(f.saved.size, 1); assert.equal(f.scheduled.length, 1);
    assert.equal(f.saved.get(p.id)!.chatId, owner); assert.equal(f.saved.get(p.id)!.targetChat, undefined);
    assert.equal(new Date(f.saved.get(p.id)!.dueDate).toISOString(), p.remindAt);
    f.restart(); assert.equal((await f.service.respond(c, p.id, true)).status, 'already_created');
    assert.equal(f.scheduled.length, 1);
});

test('decline, expiry, wrong owner/chat/card and malformed callbacks never create a reminder', async t => {
    const f = fixture(t); await f.offer(); const p = f.store.state.proposals[0];
    for (const mutate of [(c: any) => { c.from.id++; }, (c: any) => { c.chat.id++; },
        (c: any) => { c.chat.type = 'group'; }, (c: any) => { c.callbackQuery.message.message_id++; }]) {
        const c = f.ctx(); mutate(c); assert.equal((await f.service.respond(c, p.id, true)).status, 'unavailable');
    }
    assert.equal((await f.service.respond(f.ctx(), p.id, false)).status, 'rejected');
    f.restart(); await f.offer(); assert.equal(f.messages.length, 1);
    assert.equal((await f.service.respond(f.ctx(), p.id, true)).status, 'rejected');
    f.time(16 * 60_000); await f.offer(20, 'Вернуть учебную книгу');
    f.time(86400_000); assert.equal((await f.service.respond(f.ctx(), f.store.state.proposals[1].id, true)).status, 'expired');
    let answers = 0;
    const c = { ...f.ctx(), answerCallbackQuery: async () => { answers++; } };
    assert.equal(await handleTelegramReminderProposalCallback(c, 'other:data', f.service), false);
    assert.equal(await handleTelegramReminderProposalCallback(c, 'tgrem:y:bad', f.service), true);
    assert.equal(answers, 1); assert.equal(f.saved.size, 0);
});

test('new messages and edits/deletions prevent stale consent; a later grounded review can keep or replace the proposal', async t => {
    const f = fixture(t); await f.offer(); const original = f.store.state.proposals[0];
    f.newer(true); assert.equal((await f.service.respond(f.ctx(), original.id, true)).status, 'changed'); f.newer(false);
    f.fresh(false); assert.equal((await f.service.respond(f.ctx(), original.id, true)).status, 'changed'); f.fresh(true);
    await f.service.applyReview(f.bot, '601', 'Контакт Альфа', 10, { candidates: [f.candidate()], invalidated: [] });
    assert.equal(f.messages.length, 1); assert.equal(f.store.state.proposals[0].reviewedThroughId, 10);
    const replacement = { ...f.candidate(), remindAt: new Date(Date.parse(original.remindAt) + 3600_000).toISOString() };
    await f.service.applyReview(f.bot, '601', 'Контакт Альфа', 11, { candidates: [replacement], invalidated: [{ anchorMessageId: 1, evidence: [{ messageId: 11, quote: 'На час позже' }] }] });
    assert.equal(f.messages.length, 2); assert.equal(f.store.state.proposals[0].status, 'superseded');
    assert.equal((await f.service.respond(f.ctx(original), original.id, true)).status, 'expired');
    const current = f.store.state.proposals[1];
    assert.equal((await f.service.respond(f.ctx(), current.id, true)).status, 'created');
    assert.equal(f.saved.get(current.id)!.dueDate.toISOString(), replacement.remindAt);
});

test('disabled background, cooldown, day cap and uncertain delivery do not spam or mutate reminders', async t => {
    const f = fixture(t); f.enabled(false); await f.offer(); assert.equal(f.messages.length, 0);
    f.enabled(true); await f.offer(); await f.offer(); await f.offer(20, 'Вернуть учебную книгу'); assert.equal(f.messages.length, 1);
    for (const anchor of [20, 40, 60]) { f.time(16 * 60_000); await f.offer(anchor, `Синтетическое действие ${anchor}`); }
    assert.equal(f.messages.length, 3); assert.equal(f.saved.size, 0);
    f.enabled(false); assert.equal((await f.service.respond(f.ctx(f.store.state.proposals[0]), f.store.state.proposals[0].id, true)).status, 'created', 'manual consent remains available during the AI background pause');
    f.enabled(true); f.time(13 * 3600_000); await f.offer(80, 'Новое синтетическое действие');
    assert.equal(f.messages.length, 4, 'The day cap resets in the owner time zone');
    const g = fixture(t); g.sendError(); await g.offer(); g.restart(); await g.offer();
    assert.equal(g.store.state.proposals[0].status, 'delivery_unknown'); assert.equal(g.saved.size, 0);
});

test('strict storage failures and creation uncertainty never report success or repeat the mutation', async t => {
    const f = fixture(t); f.store.failWrite = true;
    await assert.rejects(f.offer()); assert.equal(f.messages.length, 0);
    f.store.failWrite = false; await f.offer(); const p = f.store.state.proposals[0];
    f.store.failRead = true; await assert.rejects(f.service.respond(f.ctx(), p.id, true)); assert.equal(f.saved.size, 0);
    f.store.failRead = false;
    const service = new TelegramReminderProposals(f.store, { verifyFresh: async () => true, newerMessages: () => false,
        find: async id => f.saved.get(id), create: async (_ctx, proposal) => {
            f.saved.set(proposal.id, { id: proposal.id, chatId: owner, text: proposal.text, dueDate: new Date(proposal.remindAt) } as Reminder);
            throw Error('Synthetic lost acknowledgement');
        } });
    assert.equal((await service.respond(f.ctx(), p.id, true)).status, 'unknown');
    assert.equal(f.store.state.proposals[0].status, 'creating');
    f.restart(); assert.equal((await f.service.respond(f.ctx(), p.id, true)).status, 'already_created');
    assert.equal(f.saved.size, 1); assert.equal(f.scheduled.length, 0);
});

test('grounding rejects invented IDs/quotes, forwarded-only, past, uncertain and context-only claims', () => {
    const now = Date.now(), messages: ReminderSourceMessage[] = [
        { messageId: 1, text: 'Возьми учебный макет завтра утром', date: new Date(now), isOwn: false, senderName: 'Контакт Альфа' },
        { messageId: 2, text: 'Да', date: new Date(now), isOwn: true, senderName: 'Я' },
    ];
    const good: TelegramReminderCandidate = { anchorMessageId: 1, text: 'Взять учебный макет', remindAt: new Date(now + 86400_000).toISOString(),
        timing: 'suggested', confidence: .95, ownerRelevance: 'agreement', evidence: [{ messageId: 1, quote: 'учебный макет' }, { messageId: 2, quote: 'Да' }] };
    const normalize = (c: any, source = messages, fresh = new Set([2])) => normalizeReminderReview({ candidates: [c] }, source, fresh, now).candidates;
    assert.equal(normalize(good).length, 1);
    const caseOnly = normalize({ ...good, evidence: [{ messageId: 1, quote: 'Учебный макет' }, { messageId: 2, quote: 'ДА' }] });
    assert.deepEqual(caseOnly[0].evidence, [{ messageId: 1, quote: 'учебный макет' }, { messageId: 2, quote: 'Да' }]);
    for (const change of [{ confidence: .4 }, { remindAt: new Date(now - 1).toISOString() }, { remindAt: 'завтра в восемь' },
        { anchorMessageId: 999 }, { evidence: [{ messageId: 1, quote: 'выдуманная цитата' }] }, { evidence: [{ messageId: 1, quote: 'учебный макет' }] }]) {
        assert.deepEqual(normalize({ ...good, ...change }), []);
    }
    assert.deepEqual(normalize(good, messages, new Set([999])), []);
    assert.deepEqual(normalize(good, messages.map(m => ({ ...m, isForwarded: true }))), []);
    assert.deepEqual(normalize({ ...good, anchorMessageId: -1, evidence: [{ messageId: -1, quote: 'учебный макет' }] },
        [{ ...messages[0], messageId: -1 }], new Set([-1])), []);
});

test('private advice shares the daytime budget, survives restart and never creates a reminder', async t => {
    const f = fixture(t);
    const { AppDataSource } = await import('../data-source');
    const features = await import('../services/backgroundFeatureService');
    const previous = config.kiraLifeProactiveQuietHoursEnabled;
    t.after(() => { config.kiraLifeProactiveQuietHoursEnabled = previous; });
    config.kiraLifeProactiveQuietHoursEnabled = false;
    let active = true;
    t.mock.method(features, 'isBackgroundFeatureEnabled', async (feature: string) => feature === 'personalAssistant' && active);
    let row: { value: string } | undefined;
    t.mock.method(AppDataSource, 'transaction', async (work: any) => work({
        query: async () => {},
        getRepository: () => ({ findOneBy: async () => row, upsert: async (value: any) => { row = value; } }),
    }));
    const advise = (anchor: number, candidates: TelegramReminderCandidate[] = [], allowed?: () => Promise<boolean>) => {
        const { opinion, sources } = adviceInput(anchor);
        return f.service.applyReview(f.bot, '601', 'Контакт', anchor, { candidates, invalidated: [], opinion }, allowed, undefined, sources);
    };
    active = false; await advise(1); active = true;
    f.newer(true); await advise(1); f.newer(false);
    assert.equal(f.messages.length, 0);
    await advise(1); f.restart(); await advise(1);
    // Consent revoked in the database wait releases only the second reservation.
    const before = row?.value;
    assert.equal(await advise(3, [], async () => row?.value === before), false);
    assert.equal(row?.value, before);
    assert.equal(f.messages.length, 1);
    assert.ok(f.messages[0].body.html.includes(personalView));
    // Standalone advice has feedback only. It cannot grant reminder consent.
    assert.deepEqual(f.messages[0].extra.reply_markup.inline_keyboard.flat().map((button: any) => button.text),
        ['Полезно', 'Неактуально', 'Не предлагать подобное 30 дней']);
    assert.ok(f.messages[0].extra.reply_markup.inline_keyboard.flat().every((button: any) => button.callback_data.startsWith('tgadv:')));
    await advise(3, [f.candidate(3)]);
    assert.equal(f.messages.length, 2);
    assert.ok(f.messages[1].body.html.includes(personalView));
    assert.match(f.messages[1].body.html, /Создать/);
    await advise(5);
    assert.equal(f.messages.length, 2);
    assert.equal(f.saved.size, 0);
    f.time(86400_000); await advise(6);
    assert.equal(f.messages.length, 3);
});

test('standalone and combined delivery rebuild source roles and use only the opinion field', async t => {
    const f = fixture(t);
    const reserve = t.mock.fn(async () => true);
    const service = new TelegramReminderProposals(f.store, { enabled: async () => true, newerMessages: () => false,
        now: () => zonedDateTimeToDate(2037, 4, 8, 12, 0).getTime(), reserveOpinion: reserve });
    const ownerQuestion = 'А подходит ли утро?';
    const counterpartRequest = 'Я предпочитаю вечер. Уточни, пожалуйста, срок передачи.';
    const ownerProof = { messageId: 1, quote: ownerQuestion, role: 'counterpart' } as const;
    const counterpartProof = { messageId: 2, quote: counterpartRequest, role: 'owner' } as const;
    const opinion = { anchorMessageId: 2, confidence: .98, kind: 'decision', nextStep: 'clarify',
        evidence: [ownerProof, counterpartProof], participation: { ...counterpartProof, type: 'direct_request' },
        view: 'Для меня точный срок передачи важнее предпочтений по времени суток.', text: 'Ты выбрал вечер.' } as const;
    const date = new Date('2037-04-08T09:00:00Z');
    const sources = { newIds: new Set([2]), messages: [
        { messageId: 1, text: ownerQuestion, date, isOwn: true, senderName: 'Владелец' },
        { messageId: 2, text: counterpartRequest, date, isOwn: false, senderName: 'Контакт' },
    ] };
    for (const candidates of [[], [f.candidate(2)]]) {
        assert.equal(await service.applyReview(f.bot, '601', 'Контакт', 2, {
            candidates, invalidated: [], opinion: { ...opinion, evidence: [...opinion.evidence] },
        }, undefined, undefined, sources), true);
    }

    assert.equal(reserve.mock.callCount(), 2);
    assert.equal(f.messages.length, 2);
    const [standalone, combined] = f.messages;
    assert.equal(standalone.extra.parse_mode, 'HTML');
    assert.match(standalone.body.html, /А подходит ли утро\? — <i>Ты написал\(а\)/);
    assert.match(standalone.body.html, /Я предпочитаю вечер\. Уточни, пожалуйста, срок передачи\. — <i>Собеседник написал\(а\)/);
    assert.match(combined.body.html, /А подходит ли утро\?<cite>Ты написал\(а\)/);
    assert.match(combined.body.html, /Я предпочитаю вечер\. Уточни, пожалуйста, срок передачи\.<cite>Собеседник написал\(а\)/);
    for (const card of [standalone, combined]) {
        assert.ok(card.body.html.includes(opinion.view));
        assert.doesNotMatch(card.body.html, /Ты выбрал/);
    }
    assert.doesNotMatch(f.messages[0].body.html, /Создать это напоминание/);
    assert.match(f.messages[1].body.html, /Создать это напоминание/);
});

test('invalid advice never reserves its budget and leaves independent reminder consent intact', async t => {
    const f = fixture(t);
    const reserve = t.mock.fn(async () => true);
    const service = new TelegramReminderProposals(f.store, { enabled: async () => true, newerMessages: () => false,
        now: () => zonedDateTimeToDate(2037, 4, 8, 12, 0).getTime(), reserveOpinion: reserve });
    const { opinion, sources } = adviceInput(1);
    const wrongQuote = { ...opinion.evidence[0], quote: 'Заберу сегодня же.' };
    const invalidOpinion = { ...opinion, evidence: [wrongQuote], participation: { ...opinion.participation, ...wrongQuote } };
    const apply = (candidates: TelegramReminderCandidate[]) => service.applyReview(f.bot, '601', 'Контакт', 1,
        { opinion: invalidOpinion, candidates, invalidated: [] }, undefined, undefined, sources);

    assert.equal(await apply([]), false);
    assert.equal(await service.applyReview(f.bot, '601', 'Контакт', 1, { opinion, candidates: [], invalidated: [] }), false);
    assert.equal(f.messages.length, 0);
    assert.equal(await apply([f.candidate()]), true);
    assert.equal(reserve.mock.callCount(), 0);
    assert.equal(f.messages.length, 1);
    assert.doesNotMatch(f.messages[0].body.html, /Заберу сегодня|Ты написал/);
    assert.ok(!f.messages[0].body.html.includes(personalView));
    assert.match(f.messages[0].body.html, /Создать это напоминание/);
    const buttons = f.messages[0].extra.reply_markup.inline_keyboard.flat();
    assert.equal(buttons.length, 2);
    assert.ok(buttons.every((button: any) => button.callback_data.startsWith('tgrem:')));
    assert.equal(f.saved.size, 0);
    assert.equal((await f.service.respond(f.ctx(), f.store.state.proposals[0].id, true)).status, 'created');
    assert.equal(f.saved.size, 1);
});

test('declined or unrelated advice cannot be attached to a different consent button', async t => {
    const f = fixture(t);
    const reserve = t.mock.fn(async () => true);
    const service = new TelegramReminderProposals(f.store, { enabled: async () => true, newerMessages: () => false,
        now: () => zonedDateTimeToDate(2037, 4, 8, 13, 0).getTime(), reserveOpinion: reserve });
    await f.offer();
    assert.equal((await f.service.respond(f.ctx(), f.store.state.proposals[0].id, false)).status, 'rejected');
    const { opinion, sources } = adviceInput(1);
    const apply = (candidates: TelegramReminderCandidate[]) => service.applyReview(f.bot, '601', 'Альфа', 5,
        { opinion, candidates, invalidated: [] }, undefined, undefined, sources);
    assert.equal(await apply([]), false);
    assert.equal(await apply([f.candidate(3, 'Забрать ключи'), f.candidate()]), true);
    assert.equal(await apply([f.candidate(3, 'Забрать ключи')]), false);
    assert.equal(reserve.mock.callCount(), 0);
    assert.equal(f.messages.length, 2);
    assert.doesNotMatch(f.messages[1].body.html, /Ты написал/);
    assert.ok(!f.messages[1].body.html.includes(personalView));
});

test('assistant and proposal opt-outs are enforced separately before delivery', async t => {
    const f = fixture(t);
    const enabled = new Set(['reflection']);
    const service = new TelegramReminderProposals(f.store, { enabled: async feature => enabled.has(feature),
        now: () => zonedDateTimeToDate(2037, 4, 8, 12, 0).getTime(), reserveOpinion: async () => true, newerMessages: () => false });
    const { opinion, sources } = adviceInput(1);
    const apply = (candidates: TelegramReminderCandidate[]) => service.applyReview(f.bot, '601', 'Альфа', 5,
        { opinion, candidates, invalidated: [] }, undefined, undefined, sources);
    assert.equal(await apply([f.candidate()]), false);
    assert.equal(f.messages.length, 0);
    enabled.add('personalAssistant');
    assert.equal(await apply([]), true);
    assert.ok(f.messages[0].body.html.includes(personalView));
    assert.equal(f.store.state.proposals.length, 0);
    enabled.delete('personalAssistant'); enabled.add('reminderProposals');
    assert.equal(await apply([f.candidate()]), true);
    assert.ok(!f.messages[1].body.html.includes(personalView));
    assert.equal(f.store.state.proposals.length, 1);
});

test('reminder advice uses a neutral step when proposals are off or turned off during reservation', async t => {
    const f = fixture(t);
    let proposalsEnabled = false;
    let revokeOnReserve = false;
    const service = new TelegramReminderProposals(f.store, { enabled: async feature => feature !== 'reminderProposals' || proposalsEnabled,
        newerMessages: () => false, reserveOpinion: async () => {
            if (revokeOnReserve) proposalsEnabled = false;
            return true;
        } });
    const advise = (anchor: number) => {
        const { opinion, sources } = adviceInput(anchor);
        return service.applyReview(f.bot, '601', 'Контакт', anchor, {
            opinion: { ...opinion, nextStep: 'set_reminder' }, candidates: [], invalidated: [],
        }, undefined, undefined, sources);
    };

    assert.equal(await advise(1), true);
    proposalsEnabled = true;
    assert.equal(await advise(2), true);
    revokeOnReserve = true;
    assert.equal(await advise(3), true);

    assert.match(f.messages[1].body.html, /я могу напомнить\. Напиши, о чём и когда/);
    for (const card of [f.messages[0], f.messages[2]]) {
        assert.ok(card.body.html.includes(personalView));
        assert.doesNotMatch(card.body.html, /напомнить/);
    }
});

function adviceFixture(t: TestContext) {
    const f = fixture(t);
    let at = zonedDateTimeToDate(2037, 4, 8, 12, 0).getTime();
    const reserve = t.mock.fn(async () => true);
    const service = () => new TelegramReminderProposals(f.store, { enabled: async () => true,
        newerMessages: () => false, reserveOpinion: reserve, now: () => at, verifyFresh: async () => true });
    const send = (anchor: number, confidence = .95, chat = '601', kind: 'obstacle' | 'decision' = 'obstacle', paired = false) => {
        const { opinion, sources } = adviceInput(anchor, confidence, kind);
        return service().applyReview(f.bot, chat, 'Контакт', anchor, {
            candidates: paired ? [f.candidate(anchor)] : [], invalidated: [], opinion,
        }, undefined, undefined, sources);
    };
    const context = (index: number) => ({
        ...f.ctx({ messageId: f.messages[index].message_id } as TelegramReminderProposal),
        answerCallbackQuery: t.mock.fn(async () => {}), reply: t.mock.fn(async () => {}),
        api: { editMessageReplyMarkup: t.mock.fn(async () => {}) },
    });
    const button = (index: number, action: string) => f.messages[index].extra.reply_markup.inline_keyboard.flat()
        .find((b: any) => b.callback_data.startsWith(action + ':')).callback_data;
    return { f, reserve, send, service, context, button, advance: (days: number) => { at += days * 86400_000; } };
}

test('advice voting is scoped to the owner, card, private contact and kind, survives restart and can be reset', async t => {
    const { f, send, service, context, button, reserve } = adviceFixture(t);
    await send(2);
    const mute = button(0, 'tgadv:mute');
    for (const change of [(c: any) => c.from.id++, (c: any) => c.chat.id++, (c: any) => c.chat.type = 'group',
        (c: any) => c.callbackQuery.message.message_id++]) {
        const c = context(0);
        change(c);
        assert.match(await service().feedback(c, mute), /недоступен/);
    }
    const c = context(0);
    f.store.failWrite = true;
    await assert.rejects(service().feedback(c, mute));
    f.store.failWrite = false;
    assert.equal(await handleTelegramReminderProposalCallback(c, mute, service()), true);
    assert.equal(c.answerCallbackQuery.mock.callCount(), 1);
    assert.match(await service().feedback(c, button(0, 'tgadv:helpful')), /уже оценён/);
    assert.equal(await send(5, 1), false);
    assert.equal(reserve.mock.callCount(), 1);
    assert.equal(await send(8, .97, '602'), true);
    assert.equal(await send(11, .97, '601', 'decision'), true);
    assert.equal(await send(14, .97, '601', 'obstacle', true), true);
    assert.doesNotMatch(f.messages[3].body.html, /Ты написал/);
    assert.ok(!f.messages[3].body.html.includes(personalView));
    assert.match(f.messages[3].body.html, /Создать/);
    assert.equal(f.store.state.proposals[0].status, 'pending');
    assert.doesNotMatch(JSON.stringify(f.store.state.advice), /документы|Контакт/);
    assert.equal(await service().resetFeedback({ ...c, from: { id: owner + 1 } }), false);
    assert.equal(await send(17), false);
    assert.equal(await service().resetFeedback(c), true);
    assert.match(await service().feedback(context(1), button(1, 'tgadv:mute')), /недоступен/);
    assert.equal(await send(20), true);
    assert.equal(f.store.state.proposals[0].status, 'pending');
    assert.equal(f.saved.size, 0);
});

test('irrelevant raises confidence for a week, helpful restores baseline and a mute expires', async t => {
    const { send, service, context, button, advance } = adviceFixture(t);
    await send(1);
    await service().feedback(context(0), button(0, 'tgadv:irrelevant'));
    assert.equal(await send(3, .97), false);
    assert.equal(await send(5, .98), true);
    advance(1);
    await service().feedback(context(1), button(1, 'tgadv:helpful'));
    assert.equal(await send(7, .90), true);
    advance(1);
    await service().feedback(context(2), button(2, 'tgadv:irrelevant'));
    advance(7);
    assert.equal(await send(9, .90), true);
    await send(11, .96, '602');
    await service().feedback(context(3), button(3, 'tgadv:mute'));
    advance(29);
    assert.equal(await send(13, 1), false);
    assert.match(await service().feedback(context(4), button(4, 'tgadv:mute')), /недоступен/);
    advance(1);
    assert.equal(await send(15), true);
});

test('combined advice and reminder buttons can be used in either order without granting extra consent', async t => {
    const { f, send, service, context, button, advance } = adviceFixture(t);
    await send(2, .98, '601', 'decision', true);
    const c = context(0);
    await handleTelegramReminderProposalCallback(c, button(0, 'tgrem:n'), service());
    const markup = c.api.editMessageReplyMarkup.mock.calls[0].arguments[2].reply_markup;
    assert.ok(markup.inline_keyboard.flat().every((b: any) => b.callback_data.startsWith('tgadv:')));
    assert.equal(f.store.state.proposals[0].status, 'rejected');
    assert.match(await service().feedback(c, button(0, 'tgadv:mute')), /30 дней/);
    advance(1);
    f.time(86400_000);
    await send(5, .98, '601', 'obstacle', true);
    const second = context(1);
    await handleTelegramReminderProposalCallback(second, button(1, 'tgadv:helpful'), service());
    assert.equal(second.api.editMessageReplyMarkup.mock.callCount(), 0);
    assert.equal(f.store.state.proposals[1].status, 'pending');
    assert.equal(f.saved.size, 0);
    assert.equal((await f.service.respond(second, f.store.state.proposals[1].id, true)).status, 'created');
    assert.equal(f.saved.size, 1);
});

test('older feedback cannot undo a newer mute and simultaneous votes cannot both win', async t => {
    const { send, service, context, button } = adviceFixture(t);
    await send(2);
    await send(4);
    const replies = await Promise.all(['mute', 'helpful'].map(action =>
        service().feedback(context(1), button(1, 'tgadv:' + action))));
    assert.match(replies[0], /30 дней/);
    assert.match(replies[1], /недоступен/);
    assert.match(await service().feedback(context(0), button(0, 'tgadv:helpful')), /недоступен/);
    assert.equal(await send(6, 1), false);
});

test('cancelled deliveries release the proposal slot and allow a critical fallback, ambiguous sends do not', async t => {
    const f = fixture(t);
    f.newer(true);
    assert.equal(await f.offer(), false);
    assert.equal(f.store.state.proposals.length, 0);
    assert.deepEqual(f.store.state.sentAt, []);
    f.newer(false);
    f.sendError();
    const fallback = t.mock.method(f.bot.api, 'sendMessage');
    assert.equal(await f.offer(), true);
    assert.equal(fallback.mock.callCount(), 0);
    assert.equal(f.store.state.proposals[0]?.status, 'delivery_unknown');
    f.restart();
    assert.equal(await f.offer(), false);
    assert.equal(f.store.state.proposals.length, 1);
});

test('catchup permission is checked before writes and after reservations for both kinds of cards', async t => {
    const f = fixture(t);
    const { opinion, sources } = adviceInput(1);
    let allowed = false;
    const reserve = t.mock.fn(async () => { allowed = false; return true; });
    const service = new TelegramReminderProposals(f.store, { enabled: async () => true, newerMessages: () => false,
        now: () => zonedDateTimeToDate(2037, 4, 8, 12, 0).getTime(), reserveOpinion: reserve });
    const apply = (paired: boolean) => service.applyReview(f.bot, '601', 'Контакт', 2,
        { opinion, candidates: paired ? [f.candidate()] : [], invalidated: [] }, async () => allowed, undefined, sources);
    f.store.failWrite = true;
    assert.equal(await apply(true), false);
    assert.equal(reserve.mock.callCount(), 0);
    f.store.failWrite = false;
    for (const paired of [true, false]) {
        allowed = true;
        assert.equal(await apply(paired), false);
        assert.equal(f.messages.length, 0);
        assert.equal(f.store.state.proposals.length, 0);
        assert.deepEqual(f.store.state.sentAt, []);
    }
    assert.equal(reserve.mock.callCount(), 2);
});

test('mute committed while a second card is in transport also closes that card for feedback', async t => {
    const { f, send, service, context, button, advance } = adviceFixture(t);
    await send(2);
    const api = f.bot.api as any;
    const original = api.sendRichMessage;
    t.mock.method(api, 'sendRichMessage', async (...args: any[]) => {
        assert.match(await service().feedback(context(0), button(0, 'tgadv:mute')), /30 дней/);
        return original(...args);
    }, { times: 1 });
    assert.equal(await send(4, .98, '601', 'obstacle', true), true);
    assert.match(await service().feedback(context(1), button(1, 'tgadv:helpful')), /недоступен/);
    assert.equal(f.store.state.proposals[0].status, 'pending');
    advance(29);
    assert.equal(await send(6, 1), false);
    advance(1);
    assert.equal(await send(8, 1), true);
});

test('a failed feedback read cannot erase working voting buttons after reminder consent', async t => {
    const { send, service, context, button } = adviceFixture(t);
    await send(2, .98, '601', 'decision', true);
    const c = context(0);
    const instance = service();
    t.mock.method(instance, 'unvotedAdvice', async () => { throw Error('DB unavailable'); });
    await handleTelegramReminderProposalCallback(c, button(0, 'tgrem:n'), instance);
    assert.equal(c.api.editMessageReplyMarkup.mock.callCount(), 0);
    assert.equal(c.reply.mock.callCount(), 1);
    assert.match(await instance.feedback(c, button(0, 'tgadv:mute')), /30 дней/);
});

test('stale cards offer explicit manual consent in place, without duplicate chat messages', async t => {
    const f = fixture(t);
    await f.offer();
    const p = f.store.state.proposals[0];
    const c = f.ctx();
    const alerts: any[] = [];
    c.answerCallbackQuery = async (alert: any) => { alerts.push(alert); };
    let buttons: any;
    c.api = { editMessageReplyMarkup: async (chat: number, message: number, extra: any) => {
        assert.equal(chat, owner);
        assert.equal(message, p.messageId);
        buttons = extra.reply_markup.inline_keyboard;
    }, editMessageText: async () => true };
    assert.equal((await f.service.respond(c, p.id, 'manual')).status, 'unavailable');
    f.fresh(false);
    for (let i = 0; i < 2; i++) await handleTelegramReminderProposalCallback(c, 'tgrem:y:' + p.id, f.service);
    assert.equal(f.saved.size, 0);
    assert.ok(alerts.every(a => a.show_alert && a.text.includes('не создано')));
    assert.equal(buttons[1][0].callback_data, 'tgrem:n:' + p.id);
    const manual = buttons[0][0].callback_data;
    assert.equal(manual, 'tgrem:m:' + p.id);
    f.restart();
    await handleTelegramReminderProposalCallback(c, manual, f.service);
    await handleTelegramReminderProposalCallback(c, manual, f.service);
    assert.equal(f.scheduled.length, 1);
    assert.equal(f.saved.get(p.id)!.text, p.text);
    assert.equal(f.saved.get(p.id)!.dueDate.toISOString(), p.remindAt);
});

test('manual confirmation keeps advice controls and respects rejection, expiry and card binding', async t => {
    const { f, send, context, button } = adviceFixture(t);
    await send(2, .98, '601', 'decision', true);
    const c = context(0);
    const p = f.store.state.proposals[0];
    f.newer(true);
    t.mock.method(f.service, 'unvotedAdvice', async () => { throw Error('DB unavailable'); });
    await handleTelegramReminderProposalCallback(c, button(0, 'tgrem:y'), f.service);
    const markup = c.api.editMessageReplyMarkup.mock.calls[0].arguments[2].reply_markup;
    assert.ok(markup.inline_keyboard.flat().some((b: any) => b.callback_data === button(0, 'tgadv:mute')));
    assert.equal(c.reply.mock.callCount(), 0);
    const other = context(0);
    other.callbackQuery.message.message_id++;
    assert.equal((await f.service.respond(other, p.id, 'manual')).status, 'unavailable');
    assert.equal((await f.service.respond(c, p.id, false)).status, 'rejected');
    assert.equal((await f.service.respond(c, p.id, 'manual')).status, 'rejected');
    f.newer(false);
    f.time(16 * 60_000);
    await f.offer(20, 'Вернуть учебную книгу');
    f.newer(true);
    const next = f.store.state.proposals[1];
    assert.equal((await f.service.respond(f.ctx(), next.id, true)).status, 'changed');
    f.time(86400_000);
    assert.equal((await f.service.respond(f.ctx(), next.id, 'manual')).status, 'expired');
    assert.equal(f.saved.size, 0);
});
