import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bot } from 'grammy';
import { config } from '../config';
import type { BotContext } from '../types';
import { registerChatGroupCommands } from '../handlers/chatGroupCommands';
import * as ranking from '../services/groupRanking';
import * as summary from '../services/groupSummarySettings';
import * as features from '../services/backgroundFeatureService';
import * as tracker from '../services/chatGroupTracker';
import { ChatGroupRepository } from '../services/ChatGroupRepository';

test('/chatgroups exposes the private owner menu, persists separate modes and paginates actual groups by ID', async t => {
    const owner = 511905;
    const original = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = original; });
    const bot = new Bot<BotContext>('1234567890:abcdefghijklmnopqrstuvwxyzABCDE', {
        botInfo: { id: 1234567890, is_bot: true, first_name: 'Synthetic', username: 'test_bot' } as any,
    });
    let expired = false;
    let screen = '';
    let keys: Array<{ text: string; callback_data: string }> = [];
    bot.api.config.use(async (_previous, method, payload: any) => {
        if (method === 'answerCallbackQuery' && expired) throw Error('query is too old');
        if (method !== 'answerCallbackQuery') {
            assert.equal(payload.chat_id, owner);
            screen = JSON.stringify(payload);
            keys = payload.reply_markup.inline_keyboard.flat();
        }
        return { ok: true, result: true } as any;
    });
    bot.use(async (ctx, next) => { ctx.session = {} as BotContext['session']; await next(); });
    registerChatGroupCommands(bot);

    let mode: summary.GroupSummaryMode = 'off';
    let ids: number[] = [], excluded: number[] = [];
    let complete = true;
    let feedbackRows: typeof keys[] | undefined;
    let reading = false, fail = false;
    const catalogue = Array.from({ length: 14 }, (_, index) => ({
        id: -1000000030000 - index, title: index < 12 ? `Группа ${index}` : 'Друзья', unknownSize: index === 13, dialog: { id: -1000000030000 - index },
    }));
    const settings = t.mock.method(summary, 'getGroupSummarySettings', async () => ({ mode, ids, excluded }));
    const vote = t.mock.method(summary, 'recordGroupFeedback', async (id: number, chat: number, action: string) => {
        assert.equal(id, owner);
        if (action === 'mute') excluded.push(chat);
        if (action === 'restore') excluded = excluded.filter(item => item !== chat);
    });
    const rank = t.mock.method(ranking, 'rankGroups', async (_id: number, dialogs: { id: number }[]) => {
        assert.deepEqual(dialogs, catalogue.map(item => item.dialog));
        return catalogue.filter(group => !excluded.includes(group.id)).map(item => ({
            ...item, title: '<Обсуждения>', reason: 'есть упоминания', category: 'Обращения', score: 60,
        }));
    });
    const list = t.mock.method(summary, 'listSummaryGroups', async () => {
        if (fail) throw new Error('private error');
        return { groups: catalogue, complete };
    });
    const set = t.mock.method(summary, 'setGroupSummaryMode', async (id: number, value: summary.GroupSummaryMode) => {
        assert.equal(id, owner);
        mode = value;
    });
    const toggle = t.mock.method(summary, 'toggleSummaryGroup', async (id: number, chat: number, selected: boolean) => {
        assert.equal(id, owner);
        ids = selected ? [...ids, chat] : ids.filter(item => item !== chat);
    });
    const notify = t.mock.method(tracker, 'notifyChatGroupTrackerChange', () => {});
    t.mock.method(features, 'isBackgroundFeatureEnabled', async () => reading);
    t.mock.method(ChatGroupRepository, 'findAll', async () => []);
    let sequence = 0;
    async function update(data?: string, user = owner, chatId = user) {
        const from = { id: user, is_bot: false, first_name: 'Synthetic' };
        const chat = { id: chatId, type: chatId < 0 ? 'group' : 'private', first_name: 'Synthetic' };
        const message = { message_id: 10, date: 1, chat, text: '/chatgroups',
            from: feedbackRows ? bot.botInfo : from,
            reply_markup: feedbackRows ? { inline_keyboard: feedbackRows } : undefined,
            entities: [{ type: 'bot_command', offset: 0, length: 11 }] };
        await bot.handleUpdate({ update_id: ++sequence, ...(data ? { callback_query: {
            id: String(sequence), chat_instance: 'test', from, message, data,
        } } : { message }) } as any);
    }
    const click = (label: string) => {
        const button = keys.find(item => item.text.includes(label));
        assert.ok(button, label);
        return update(button.callback_data);
    };

    for (const data of [undefined, 'cg:mode:all', 'cg:mode:smart', 'cg:recommend:0', 'cg:excluded:0',
        'cg:fb:up:-123:0123456789abcdef', 'cg:block:0:-1000000030000:1', 'cg:pick:0', 'cg:choose:1:-1000000030006:1']) {
        await update(data, owner + 1);
        await update(data, owner, -100);
        await update(data, owner + 1, owner);
    }
    assert.equal(screen, '');
    for (const op of [settings, list, set, toggle, rank, vote]) assert.equal(op.mock.callCount(), 0);

    await update();
    assert.match(screen, /✓ Выкл/);
    assert.match(screen, /до 20 групп/);
    assert.match(screen, /за два часа/);
    assert.match(screen, /Фоновое чтение Telegram/);
    assert.match(screen, /подборки с включённым отслеживанием/);
    assert.match(screen, /\/topics/);
    assert.equal(list.mock.callCount(), 0);
    await click('Выбрать группы');
    assert.match(screen, /1\/2/);
    assert.equal(keys.filter(key => key.callback_data.startsWith('cg:choose:')).length, 12);
    expired = true;
    await click('▶️');
    assert.match(screen, /Размер уточняется/);
    const target = catalogue[13].id;
    const stale = keys.find(key => key.text.includes(String(target)))!.callback_data;
    await update(stale);
    assert.deepEqual(ids, [target]);
    assert.match(screen, /1\/2/);
    assert.ok(keys[0].text.startsWith('✅') && keys[0].text.includes(String(target)));
    assert.equal(keys.filter(key => key.callback_data.includes(String(target))).length, 1);
    expired = false;
    assert.equal(mode, 'off');
    await update(stale);
    assert.equal(toggle.mock.callCount(), 1);
    await click(String(target));
    assert.deepEqual(ids, []);
    catalogue.pop();
    await update(stale);
    assert.match(screen, /больше недоступна/);
    assert.deepEqual(ids, []);

    fail = true;
    await click('◀️');
    assert.match(screen, /Список групп пока недоступен/);
    assert.doesNotMatch(screen, /private error/);
    fail = false;
    await click('Повторить');
    fail = true;
    await click('Группа 2');
    assert.deepEqual(ids, []);
    fail = false;
    await click('Повторить');
    assert.deepEqual(ids, [catalogue[2].id]);
    reading = true;
    await click('Назад к режимам');
    assert.doesNotMatch(screen, /Фоновое чтение Telegram/);
    for (const [label, expected] of [['Выбранные', 'selected'], ['Все подходящие', 'all'], ['Выкл', 'off']]) {
        await click(label);
        assert.equal(mode, expected);
        assert.deepEqual(ids, [catalogue[2].id]);
    }
    assert.deepEqual(notify.mock.calls.map(call => call.arguments), [[target], [target], [catalogue[2].id], [], [], []]);
    await click('Подборки чатов');
    assert.match(screen, /Новая группа/);
    await click('Назад к режимам');
    assert.match(screen, /✓ Выкл/);
    complete = false;
    await click('Посмотреть рекомендации');
    assert.equal(mode, 'off');
    assert.match(screen, /предварительный просмотр/);
    assert.match(screen, /есть упоминания/);
    assert.doesNotMatch(screen, /<Обсуждения>/);
    complete = true;
    await click('Обновить рекомендации');
    await click('▶️');
    await click('6 · Закрепить');
    assert.deepEqual(ids, [catalogue[2].id, catalogue[5].id]);
    await click('🔕 Исключить');
    assert.deepEqual(excluded, [catalogue[5].id]);
    await click('Включить умный выбор');
    assert.equal(mode, 'smart');
    assert.match(screen, /Выбрать группы · 1/);
    fail = true;
    await click('Исключения');
    await click('Вернуть');
    assert.deepEqual(excluded, []);
    fail = false;
    await click('Назад к режимам');
    await click('Выбрать группы');
    await click('Исключить группы');
    await click('Группа 2');
    assert.deepEqual(excluded, [catalogue[2].id]);
    await click('Группа 2');
    assert.deepEqual(excluded, []);
    const token = '0123456789abcdef';
    const row = (id: number) => ['up', 'down', 'mute'].map(action => ({
        text: action, callback_data: `cg:fb:${action}:${id}:${token}`,
    }));
    const first = row(catalogue[1].id);
    const second = row(catalogue[2].id);
    const before = vote.mock.callCount();
    await update(first[0].callback_data);
    feedbackRows = [first, second];
    await update(row(-123)[0].callback_data);
    await update(first[0].callback_data, owner + 1);
    assert.equal(vote.mock.callCount(), before);
    await update(first[0].callback_data);
    assert.equal(keys[0].text, '✓ up');
    assert.deepEqual(keys.slice(3), second);
    await update(first[1].callback_data);
    await update(second[2].callback_data);
    assert.deepEqual(vote.mock.calls.slice(before).map(c => c.arguments), [
        [owner, catalogue[1].id, 'up', token], [owner, catalogue[1].id, 'down', token],
        [owner, catalogue[2].id, 'mute', token],
    ]);
    assert.deepEqual(excluded, [catalogue[2].id]);
    assert.deepEqual(keys.slice(0, 3), first);

    feedbackRows = undefined;
    const saved = catalogue[12];
    ids = [catalogue[2].id, saved.id];
    const recommended = [saved, catalogue[10], catalogue[4]];
    const snapshot = { groups: catalogue.slice(), complete: true };
    list.mock.mockImplementation(async () => complete && catalogue.includes(saved) ? snapshot : { groups: catalogue, complete });
    rank.mock.mockImplementation(async () => recommended.map(item =>
        ({...item, reason: 'общение', category: 'планы', score: 60})));
    await update();
    await click('Выбрать группы · 1');
    assert.ok(keys[0].text.startsWith('✅ Друзья'));
    assert.deepEqual(keys.slice(1, 5).map(k => k.text), [
        '⭐ Группа 10', '⭐ Группа 4', '▫️ Группа 0', '▫️ Группа 1',
    ]);
    assert.equal(keys.filter(k => k.text.startsWith('✅')).length, 1);
    const rankedCalls = rank.mock.callCount();
    await click('▶️');
    await click('◀️');
    assert.equal(rank.mock.callCount(), rankedCalls);
    assert.equal(snapshot.groups[0].title, 'Группа 0');
    complete = false;
    catalogue.pop();
    await update('cg:pick:0');
    assert.equal(keys[0].text, `✅ Загружается · ${saved.id}`);
    assert.doesNotMatch(screen, /недоступна/);
    complete = true;
    await click('Обновить список');
    assert.equal(keys[0].text, `✅ Недоступна · ${saved.id}`);
    await click(String(saved.id));
    assert.deepEqual(ids, [catalogue[2].id]);
    await click('Назад к режимам');
    assert.match(screen, /Выбрать группы · 0/);

});

test('owner commands interrupt collection editing before any writes, including explicit opt-out', async t => {
    const { registerCommandHandlers } = await import('../handlers/commands');
    const { telegramReminderProposals } = await import('../services/telegramReminderProposals');
    const topics = await import('../services/topicTracker');
    const budget = await import('../services/budgetModeService');
    const owner = 511905;
    const original = config.allowedUserId;
    const account = process.env.KIRA_PUBLIC_ACCOUNT;
    config.allowedUserId = owner;
    process.env.KIRA_PUBLIC_ACCOUNT = 'true';
    t.after(() => {
        config.allowedUserId = original;
        if (account === undefined) delete process.env.KIRA_PUBLIC_ACCOUNT;
        else process.env.KIRA_PUBLIC_ACCOUNT = account;
    });
    const bot = new Bot<BotContext>('1234567890:abcdefghijklmnopqrstuvwxyzABCDE', {
        botInfo: { id: 1234567890, is_bot: true, first_name: 'Synthetic', username: 'test_bot' } as any,
    });
    const session = {} as BotContext['session'];
    bot.use(async (ctx, next) => { ctx.session = session; await next(); });
    const replies: string[] = [];
    bot.api.config.use(async (_previous, _method, payload: any) => {
        replies.push(payload.text);
        return {ok:true,result:true} as any;
    });
    t.mock.method(budget, 'isMaximumSavingsEnabled', async () => false);
    t.mock.method(features, 'getBackgroundFeaturePreference', async (key: string) => key === 'reflection');
    t.mock.method(features, 'isBackgroundFeatureEnabled', async () => false);
    const change = t.mock.method(features, 'setBackgroundFeatureEnabled', async () => {});
    t.mock.method(topics, 'listTopics', async () => []);
    const reset = t.mock.method(telegramReminderProposals, 'resetFeedback', async () => true);
    const find = t.mock.method(ChatGroupRepository, 'findAll', async () => [
        { id: 1, name: 'Планы', chatNames: ['Друзья'], isTracking: true }, { id: 2, name: 'Другие' },
    ] as any);
    const rename = t.mock.method(ChatGroupRepository, 'rename', async () => true);
    const remove = t.mock.method(ChatGroupRepository, 'delete', async () => {});
    const save = t.mock.method(ChatGroupRepository, 'save', async () => { throw Error('unexpected save'); });
    registerCommandHandlers(bot);
    let seq = 0;
    const send = (text: string) => bot.handleUpdate({ update_id: ++seq, message: {
        message_id: seq, date: 1, chat: { id: owner, type: 'private', first_name: 'Test' },
        from: { id: owner, is_bot: false, first_name: 'Test' }, text,
        entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] : [],
    } });
    for (const [step, text] of [['awaiting_name','/topics off'], ['awaiting_chats','/advice_reset'],
        ['awaiting_remove_chat','/reflection@test_bot']] as const) {
        session.chatGroupState = { step, editGroupId: 1, editGroupName: 'Планы' };
        await send(text);
        assert.equal(session.chatGroupState, undefined);
    }
    assert.equal(find.mock.callCount(), 0);
    assert.deepEqual(change.mock.calls.map(c => c.arguments), [['telegramTopics', false]]);
    assert.equal(reset.mock.callCount(), 1);
    assert.match(replies.at(-1)!, /включи «Предлагать напоминания» отдельно/);
    session.chatGroupState = { step: 'awaiting_name', editGroupId: 1 };
    await send('Другие');
    assert.equal(rename.mock.callCount(), 0);
    await send('Поездки');
    assert.deepEqual(rename.mock.calls.map(c => c.arguments), [[1,owner,'Поездки']]);
    assert.equal(remove.mock.callCount() + save.mock.callCount(), 0);
});
