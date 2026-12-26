import assert from 'node:assert/strict';
import { test, TestContext } from 'node:test';
import { defaultBackgroundFeatureEnabled } from '../ai/backgroundFeatures';
import { cacheBackgroundFeaturePreferences } from '../services/backgroundFeatureService';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import type { Reminder } from '../reminder';
import { ReminderRegistry } from '../stores/ReminderRegistry';
import { ReminderStatus } from '../types/reminderTypes';
import { zonedDateTimeToDate } from '../utils/time';
import { ReminderRepository } from '../services/ReminderRepository';
import { runOverdueReminderDigest } from '../services/overdueReminders';


const owner = 491732;
const at = (day: number, hour = 10) => zonedDateTimeToDate(2038, 3, day, hour, 0);
function fixture(t: TestContext) {
    const registry = ReminderRegistry.getInstance();
    cacheBackgroundFeaturePreferences({ overdueReminders: true, dmReport: false });
    t.after(() => cacheBackgroundFeaturePreferences({ overdueReminders: false }));
    const previous = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = previous; });
    const data = new Map<string, Reminder>();
    function add(id: string, extra: Partial<Reminder> = {}) {
        const r: Reminder = { id, chatId: owner, status: ReminderStatus.Expired, dueDate: at(1),
            createdAt: at(1), text: `Проверить <${id}>`, ...extra };
        registry.add(r);
        data.set(id, structuredClone(r));
        t.after(() => registry.remove(id));
        return r;
    }
    const rows = new Map<string, any>();
    const settings = { findOneBy: ({ key }: any) => rows.get(key), upsert: (row: any) => rows.set(row.key, row) };
    t.mock.method(AppDataSource, 'getRepository', () => settings as any);
    t.mock.method(AppDataSource, 'transaction', async (work: any) => work({ query: async () => {}, getRepository: () => settings }));
    t.mock.method(ReminderRepository, 'findById', async (id: string) => data.get(id));
    const notify = t.mock.fn(() => {});
    const sent: any[] = [];
    const send = async (id: number, content: any, options: any) => {
        sent.push({ id, text: content.html ?? content, options });
        return { message_id: 1 };
    };
    const bot = { api: { sendRichMessage: send, sendMessage: send } } as any;
    return { add, sent, data, bot, notify, tick: (date: Date) => runOverdueReminderDigest(bot, notify, date) };
}

test('overdue digest uses local daytime, owner-only data and a durable rotating daily batch', async t => {
    const { add, tick, sent, bot, notify } = fixture(t);
    add('foreign', { chatId: owner + 1 });
    add('group', { chatId: -4567 });
    add('new', { dueDate: at(6, 9) });
    add('repeat', { recurrence: { type: 'daily', interval: 1 } });
    add('closed', { status: ReminderStatus.Completed });
    add('later', { status: ReminderStatus.Postponed, dueDate: at(8) });
    assert.equal(await tick(at(6)), false);
    add('a', { targetChat: { type: 'group', groupName: 'Чужой чат' }, targetChatNotifyStatus: 'enabled' });
    add('b'); add('c'); add('d');
    assert.equal(await tick(at(6, 9)), false);
    assert.equal(await tick(at(6)), true);
    assert.equal(await runOverdueReminderDigest({ ...bot }, notify, at(6, 13)), false);
    assert.equal(sent.length, 1);
    assert.equal(notify.mock.callCount(), 1);
    assert.equal(sent[0].id, owner);
    assert.match(sent[0].text, /&lt;a&gt;[\s\S]*&lt;b&gt;[\s\S]*&lt;c&gt;/);
    assert.doesNotMatch(sent[0].text, /foreign|group|repeat|closed|later|new|&lt;d&gt;|Чужой чат/);
    assert.equal(sent[0].options.reply_markup.inline_keyboard[0][0].callback_data, `reminder_chat_${owner}`);
    assert.equal(await tick(at(7, 20)), false);
    assert.equal(await tick(at(8)), true);
    assert.match(sent[1].text, /&lt;d&gt;/);
});

test('stale entries cannot resurface completed, deleted or rescheduled tasks', async t => {
    const { add, tick, sent, data } = fixture(t);
    add('completed'); add('removed'); const moved = add('moved');
    data.get('completed')!.status = ReminderStatus.Completed;
    data.delete('removed');
    t.mock.method(ReminderRepository, 'findById', async (id: string) => {
        moved.status = ReminderStatus.Postponed;
        return data.get(id);
    });
    assert.equal(await tick(at(6)), false);
    assert.equal(sent.length, 0);
});

test('an uncertain send cannot trigger another batch on restart the same day', async t => {
    const { add, bot, tick } = fixture(t);
    add('a');
    let attempts = 0;
    bot.api.sendMessage = bot.api.sendRichMessage = async () => { attempts++; throw Error('timeout'); };
    await assert.rejects(tick(at(6)), /timeout/);
    assert.equal(await tick(at(6, 15)), false);
    assert.equal(attempts, 1);
});

test('daily repeats are opt-in and disabled ticks do not consume the daily receipt', async t => {
    assert.equal(defaultBackgroundFeatureEnabled('overdueReminders'), false);
    const { add, tick, sent, notify } = fixture(t);
    add('a');
    cacheBackgroundFeaturePreferences({ overdueReminders: false });
    assert.equal(await tick(at(6)), false);
    assert.equal(sent.length, 0);
    assert.equal(notify.mock.callCount(), 0);
    cacheBackgroundFeaturePreferences({ overdueReminders: true });
    assert.equal(await tick(at(6, 11)), true);
});

test('turning off repeats during a lookup suppresses both delivery channels', async t => {
    const { add, tick, sent, notify } = fixture(t);
    const r = add('a');
    t.mock.method(ReminderRepository, 'findById', async () => {
        cacheBackgroundFeaturePreferences({ overdueReminders: false });
        return r;
    });
    assert.equal(await tick(at(6)), false);
    assert.equal(sent.length, 0);
    assert.equal(notify.mock.callCount(), 0);
});

test('disabled repeats preserve the initial expiry signal after long downtime', async t => {
    const { restoreReminderAfterRestart } = await import('../reminder');
    const { add, bot, sent } = fixture(t);
    t.mock.method(ReminderRepository, 'update', async () => {});
    const restore = (id: string) => restoreReminderAfterRestart(bot, add(id, {
        status: ReminderStatus.Sent, messageId: 7, dueDate: new Date(0),
    }));
    cacheBackgroundFeaturePreferences({ overdueReminders: false });
    restore('first');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].options.reply_to_message_id, 7);
    cacheBackgroundFeaturePreferences({ overdueReminders: true });
    restore('grouped');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 1);
});

test('a failed database read leaves the same day available for another poll', async t => {
    const { add, tick, sent, data } = fixture(t);
    add('a');
    let fail = true;
    t.mock.method(ReminderRepository, 'findById', async (id: string) => {
        if (fail) throw Error('database unavailable');
        return data.get(id);
    });
    await assert.rejects(tick(at(6)), /database unavailable/);
    assert.equal(sent.length, 0);
    fail = false;
    assert.equal(await tick(at(6, 11)), true);
    assert.equal(sent.length, 1);
});

test('a fully stale page does not consume the day and later valid items fill all slots', async t => {
    const { add, tick, sent, data } = fixture(t);
    add('closed'); add('deleted'); add('postponed');
    data.get('closed')!.status = ReminderStatus.Completed;
    data.delete('deleted');
    data.get('postponed')!.status = ReminderStatus.Postponed;
    assert.equal(await tick(at(6)), false);
    add('a'); add('b'); add('c'); add('d');
    assert.equal(await tick(at(6, 12)), true);
    assert.match(sent[0].text, /&lt;a&gt;[\s\S]*&lt;b&gt;[\s\S]*&lt;c&gt;/);
    assert.doesNotMatch(sent[0].text, /closed|deleted|postponed|&lt;d&gt;/);
    assert.equal(await tick(at(7)), true);
    assert.match(sent[1].text, /&lt;d&gt;/);
});

test('a definitive Telegram rejection still allows HTML delivery', async t => {
    const { add, tick, sent, bot } = fixture(t);
    add('a');
    bot.api.sendRichMessage = async () => { throw { error_code: 400, description: 'Bad Request: invalid rich message' }; };
    assert.equal(await tick(at(6)), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].options.parse_mode, 'HTML');
});

test('a Telegram rate limit preserves rotation and delays retries without consuming the day', async t => {
    const { add, tick, bot, sent, notify } = fixture(t);
    add('a'); add('b'); add('c'); add('d');
    assert.equal(await tick(at(6)), true);
    const send = bot.api.sendRichMessage;
    bot.api.sendRichMessage = async () => { throw { error_code: 429, parameters: { retry_after: 7200 } }; };
    await assert.rejects(tick(at(7)), { error_code: 429 });
    bot.api.sendRichMessage = send;
    assert.equal(await tick(at(7, 11)), false);
    assert.equal(await tick(at(7, 12)), true);
    assert.equal(await tick(at(7, 13)), false);
    assert.equal(notify.mock.callCount(), 2);
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /&lt;d&gt;[\s\S]*&lt;a&gt;[\s\S]*&lt;b&gt;/);
});
