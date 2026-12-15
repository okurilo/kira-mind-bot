import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bot } from 'grammy';
import { config } from '../config';
import type { BotContext } from '../types';
import { registerChatGroupCommands } from '../handlers/chatGroupCommands';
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
    let screen = '';
    let keys: Array<{ text: string; callback_data: string }> = [];
    bot.api.config.use(async (_previous, method, payload: any) => {
        if (method !== 'answerCallbackQuery') {
            assert.equal(payload.chat_id, owner);
            screen = JSON.stringify(payload);
            keys = payload.reply_markup.inline_keyboard.flat();
        }
        return { ok: true, result: true } as any;
    });
    bot.use(async (ctx, next) => { ctx.session = {} as BotContext['session']; await next(); });
    registerChatGroupCommands(bot);

    let mode: 'off' | 'selected' | 'all' = 'off';
    let ids: number[] = [];
    let reading = false, fail = false;
    const catalogue = Array.from({ length: 7 }, (_, index) => ({
        id: -1000000030000 - index, title: index < 5 ? `Группа ${index}` : 'Друзья', unknownSize: index === 6,
    }));
    const settings = t.mock.method(summary, 'getGroupSummarySettings', async () => ({ mode, ids }));
    const list = t.mock.method(summary, 'listSummaryGroups', async () => {
        if (fail) throw new Error('private error');
        return catalogue;
    });
    const set = t.mock.method(summary, 'setGroupSummaryMode', async (id: number, value: 'off' | 'selected' | 'all') => {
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
        const message = { message_id: 10, date: 1, chat, from, text: '/chatgroups',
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

    for (const data of [undefined, 'cg:mode:all', 'cg:pick:0', 'cg:choose:1:-1000000030006:1']) {
        await update(data, owner + 1);
        await update(data, owner, -100);
        await update(data, owner + 1, owner);
    }
    assert.equal(screen, '');
    for (const op of [settings, list, set, toggle]) assert.equal(op.mock.callCount(), 0);

    await update();
    assert.match(screen, /✓ Выкл/);
    assert.match(screen, /Фоновое чтение Telegram/);
    assert.match(screen, /подборки с включённым отслеживанием/);
    assert.match(screen, /\/topics/);
    assert.equal(list.mock.callCount(), 0);
    await click('Выбрать группы');
    assert.match(screen, /1\/2/);
    await click('▶️');
    assert.match(screen, /Размер уточняется/);
    const target = catalogue[6].id;
    const stale = keys.find(key => key.text.includes(String(target)))!.callback_data;
    await update(stale);
    assert.deepEqual(ids, [target]);
    assert.match(screen, /✅/);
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
    assert.match(screen, /Не удалось получить группы/);
    assert.doesNotMatch(screen, /private error/);
    fail = false;
    await click('Повторить');
    await click('Группа 2');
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
});
