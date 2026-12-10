import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bot } from 'grammy';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { config } from '../config';
import type { BotContext, SessionData } from '../types';
import { habitCount, habitDay, HabitStore, ensureHabitSchema, habitSchedulePrompt, type Habit } from '../services/habits';
import { habitCard, registerHabitCallbacks, sendHabitCard } from '../handlers/habitCards';
import * as shared from '../handlers/shared';
import { registerTextMessageHandler } from '../handlers/textMessages';
import { registerDialogueLifecycle } from '../services/dialogueJobs';
import { DialogueJobRepository } from '../services/DialogueJobRepository';
import { ChatGroupRepository } from '../services/ChatGroupRepository';
import * as memory from '../utils/agentMemoryContext';
import * as history from '../utils/history';
import * as reconsolidation from '../services/MemoryReconsolidationService';
import { classifyMessage } from '../orchestrator';
import { runKiraRuntime, continueQuestionRuntime } from '../orchestration/runtime/kernel';
import * as completion from '../ai/chatCompletion';
import * as storage from '../services/SessionStorage';
import { llmCache } from '../utils/llmCache';
import { getZonedDateKey } from '../utils/time';
import { RecurringTaskEntity } from '../entity/RecurringTaskEntity';
import { RecurringTaskRepository } from '../services/RecurringTaskRepository';
import { executeRecurringTask } from '../services/recurringTaskScheduler';

const owner = 730002;
const chat = { id: owner, type: 'private' as const, first_name: 'Synthetic' };
const user = { id: owner, is_bot: false as const, first_name: 'Synthetic' };
const habit: Habit = { id: '36a5b919-3231-4493-9a28-c194ded5548f', title: 'Чтение', mode: 'streak', timezone: 'Europe/Moscow' };
const token = '1234567890:abcdefghijklmnopqrstuvwxyzABCDE';

test('calendar counters survive midnight, missed days, backfill, and daylight saving time', () => {
    const dates = ['2026-03-28', '2026-03-29'];
    const today = getZonedDateKey(new Date('2026-03-29T22:01:00Z'), 'Europe/Amsterdam');
    assert.equal(today, '2026-03-30');
    assert.equal(habitCount('streak', dates, today).count, 2);
    assert.equal(habitCount('streak', dates, '2026-03-31').count, 0);
    assert.equal(habitCount('streak', [...dates, today, today], '2026-03-31').count, 3);
    assert.equal(habitCount('since_event', dates, today).count, 1);
    assert.equal(habitCount('since_event', [...dates, today], today).count, 0);
    assert.equal(habitCount('since_event', [], today).count, null);
    assert.equal(habitDay('2026-02-30', today), undefined);
    assert.equal(habitDay('2026-03-31', today), undefined);
    assert.equal(habitDay('yesterday', today), '2026-03-29');
});

test('classified habit request reaches actual registry and card; Telegram callbacks are owned and idempotent', async t => {
    const prior = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = prior; });
    const mode = process.env.KIRA_ORCHESTRATION_MODE;
    process.env.KIRA_ORCHESTRATION_MODE = 'skills';
    t.after(() => {
        if (mode === undefined) delete process.env.KIRA_ORCHESTRATION_MODE;
        else process.env.KIRA_ORCHESTRATION_MODE = mode;
    });
    t.mock.method(ChatGroupRepository, 'findAll', async () => []);
    t.mock.method(DialogueJobRepository, 'beginTurn', async () => {});
    t.mock.method(shared, 'shouldRunProactiveHint', () => false);
    t.mock.method(reconsolidation, 'reconsolidateAfterResponse', async () => {});
    t.mock.method(memory, 'fetchAgentMemoryContext', async () => ({ domain: 'personal', context: '', recalledMemories: [] }));
    t.mock.method(history, 'addToHistory', async (ctx: BotContext, role: 'user' | 'bot', content: string) => {
        ctx.session.messageHistory.unshift({ role, content, timestamp: new Date() });
    });
    const dates = new Set<string>();
    const create = t.mock.method(HabitStore.prototype, 'create', async () => habit);
    t.mock.method(HabitStore.prototype, 'list', async () => [habit]);
    const snapshot = t.mock.method(HabitStore.prototype, 'snapshot', async (actor: number, id: string, now: Date, edit?: { day: string; fromCard?: boolean }) => {
        assert.equal(actor, owner);
        assert.equal(id, habit.id);
        const today = getZonedDateKey(now, habit.timezone);
        const stale = Boolean(edit?.fromCard && edit.day !== today);
        const changed = Boolean(edit && !stale && !dates.has(edit.day));
        if (changed) dates.add(edit!.day);
        return { habit, today, ...habitCount(habit.mode, [...dates], today), changed, stale, invalid: false };
    });
    t.mock.method(storage, 'persistAgentRuntime', async () => {});
    t.mock.method(llmCache, 'get', () => undefined);
    let classified = 0;
    let action: 'create' | 'show' = 'create';
    t.mock.method(completion, 'createJsonChatCompletionForTask', async (task: string, request: any) => {
        if (task === 'runtimePlanning') {
            assert.match(request.messages[0].content, /Скилл habits/u);
            const { observations } = JSON.parse(request.messages[1].content);
            return observations.length ? { finish: true } : {
                calls: [action === 'create'
                    ? { id: 'create', tool: 'habits.change', args: { action, query: 'Чтение', mode: 'streak' } }
                    : { id: 'show', tool: 'habits.show', args: { query: 'Чтение' } }],
            };
        }
        classified++;
        assert.ok(task === 'fastDialogue' || task === 'intentClassification');
        assert.match(request.messages[0].content, /ПРИВЫЧКИ[^\n]*habitAction/u);
        return { intent: 'ПРИВЫЧКИ', confidenceLevel: 'ВЫСОКИЙ', details: { habitAction: action, memoryNeed: 'none' }, fastReply: { mode: 'route' } };
    });
    const bot = new Bot<BotContext>(token, { botInfo: { id: 1234567890, is_bot: true, first_name: 'Synthetic', username: 'synthetic_bot' } as any });
    let text = '', button = '', widgets = 0, updateId = 0;
    bot.api.config.use(async (_previous, method, payload: any) => {
        if ((method as string) === 'sendWidget') {
            widgets++;
            text = payload.caption;
            button = payload.reply_markup.inline_keyboard[0][0].callback_data;
            return { ok: true, result: { chat, date: 0, message_id: widgets } } as any;
        }
        assert.ok(['answerCallbackQuery', 'sendChatAction'].includes(method));
        return { ok: true, result: true } as any;
    });
    bot.use(async (ctx, next) => {
        ctx.session = { messageHistory: [], reminders: [], domains: {}, dialogueSummary: '', lastSummarizedIndex: -1 } as SessionData;
        await next();
    });
    registerHabitCallbacks(bot);
    registerDialogueLifecycle(bot);
    registerTextMessageHandler(bot, { immediate: true });
    await bot.handleUpdate({ update_id: ++updateId, message: { message_id: 1, date: 0, chat, from: user, text: 'Отслеживай дни, когда я читаю' } });
    assert.equal(classified, 1);
    assert.equal(create.mock.callCount(), 1);
    assert.match(text, /Дней подряд: 0/u);
    const initialButton = button;
    async function press(data: string, from = user) {
        await bot.handleUpdate({ update_id: ++updateId, callback_query: {
            id: 'synthetic-' + updateId, data, from, chat_instance: 'synthetic', message: { message_id: 1, date: 0, chat },
        } });
    }
    await press(initialButton, { ...user, id: owner + 1 });
    assert.equal(snapshot.mock.callCount(), 1);
    await press(initialButton.replace(/\d{4}-\d{2}-\d{2}$/u, '2026-01-01'));
    assert.equal(dates.size, 0);
    await press(initialButton);
    await press(initialButton);
    assert.equal(dates.size, 1);
    assert.equal(widgets, 2);
    assert.match(text, /Дней подряд: 1/u);
    action = 'show';
    await bot.handleUpdate({ update_id: ++updateId, message: { message_id: 8, date: 0, chat, from: user, text: 'Сколько дней подряд я читаю?' } });
    assert.equal(classified, 2);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(dates.size, 1);
    assert.match(text, /Дней подряд: 1/u);
});

test('clarification restores the selected habit and missing schedule time', async t => {
    const old = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = old; });
    t.mock.method(storage, 'persistAgentRuntime', async () => {});
    t.mock.method(HabitStore.prototype, 'list', async () => [habit, { ...habit, id: randomUUID(), mode: 'since_event' as const }]);
    const scheduled = t.mock.method(HabitStore.prototype, 'schedule', async () => true);
    const ctx = { chat, from: user, session: { messageHistory: [], reminders: [], domains: {} } } as unknown as BotContext;
    const message = 'Присылай карточку чтения каждый вечер';
    const deps = { persist: async () => {}, decide: async ({ context }: any) => context.observations.some((o: any) => o.status === 'ok')
        ? { finish: true } : { calls: [{ id: 'schedule', tool: 'habits.change', args: { action: 'schedule', query: 'Чтение' } }] } };
    const result = await runKiraRuntime({ ctx, message, messageHistory: [], isForwarded: false, forwardFrom: '',
        classification: { intent: 'ПРИВЫЧКИ', confidenceLevel: 'ВЫСОКИЙ', details: { habitAction: 'schedule' } } }, deps);
    assert.match(result.responseText, /Какую привычку/u);
    const choose = await continueQuestionRuntime(ctx, '1', deps);
    assert.match(choose?.responseText ?? '', /Во сколько/u);
    const time = await continueQuestionRuntime(ctx, '21:30', deps);
    assert.match(time?.responseText ?? '', /ежедневно в 21:30/u);
    assert.deepEqual(scheduled.mock.calls[0].arguments.slice(0, 3), [owner, habit.id, '21:30']);
});

test('widget fallback is limited to explicit Telegram refusal and schedule advances before delivery', async t => {
    const old = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = old; });
    const view = { habit, today: '2026-12-09', stale: false, invalid: false, changed: false, ...habitCount('streak', [], '2026-12-09') };
    const result = habitCard(view);
    let status: number | undefined = 400;
    let sent = 0, advanced = false;
    const api = { raw: { sendWidget: async () => { throw Object.assign(Error('synthetic'), { error_code: status }); } },
        sendMessage: async () => { sent++; return { message_id: sent }; } };
    await sendHabitCard(api as any, owner, result);
    assert.equal(sent, 1);
    status = undefined;
    await assert.rejects(sendHabitCard(api as any, owner, result));
    assert.equal(sent, 1);
    t.mock.method(RecurringTaskRepository, 'completeRun', async () => { advanced = true; });
    t.mock.method(HabitStore.prototype, 'snapshot', async (_actor: number, id: string) => { assert.equal(id, habit.id); return view; });
    api.raw.sendWidget = async () => { assert.ok(advanced); throw Error('uncertain'); };
    await executeRecurringTask({ api } as any, {
        id: habit.id, prompt: habitSchedulePrompt(habit.id), chatId: owner, userId: owner, chatType: 'private',
        schedule: { type: 'daily', anchorDate: '2026-12-09', hour: 21, minute: 30 }, timezone: habit.timezone,
        nextRunAt: new Date(), runCount: 0,
    } as any);
    assert.equal(advanced, true);
    assert.equal(sent, 1);
});

test('PostgreSQL persists marks and schedule per owner, including after reconnect', { skip: !process.env.KIRA_PLATFORM_TEST_PG_PORT }, async () => {
    const schema = 'habits_test_' + randomUUID().replace(/-/g, '');
    const options = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.KIRA_PLATFORM_TEST_PG_PORT), username: 'postgres',
        password: 'synthetic-platform-test', database: 'postgres' };
    const admin = await new DataSource(options).initialize();
    let db: DataSource | undefined;
    try {
        await admin.query('CREATE SCHEMA ' + schema);
        const connect = () => new DataSource({ ...options, schema, extra: { options: '-c search_path=' + schema },
            entities: [RecurringTaskEntity], synchronize: true }).initialize();
        db = await connect();
        await db.transaction(ensureHabitSchema);
        const store = new HabitStore(db, 'synthetic');
        const now = new Date('2026-12-09T12:00:00Z');
        const row = await store.create(owner, 'Кофе', 'since_event', habit.timezone, '2026-12-07');
        const marks = await Promise.all([1, 2].map(() => store.snapshot(owner, row.id, now, { day: 'today' })));
        assert.equal(marks.filter(mark => mark?.changed).length, 1);
        assert.equal(await store.snapshot(owner + 1, row.id, now), undefined);
        assert.equal(await store.schedule(owner, row.id, '21:30', now), true);
        await db.destroy();
        db = await connect();
        const reopened = new HabitStore(db, 'synthetic');
        assert.equal((await reopened.snapshot(owner, row.id, now))?.count, 0);
        assert.equal((await reopened.snapshot(owner, row.id, now, { day: 'today', remove: true }))?.count, 2);
        assert.equal(await reopened.schedule(owner, row.id, null, now), true);
        assert.equal(await db.getRepository(RecurringTaskEntity).count(), 0);
        assert.equal((await reopened.snapshot(owner, row.id, now))?.count, 2);
    } finally {
        if (db?.isInitialized) await db.destroy();
        await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
        await admin.destroy();
    }
});

test('configured model distinguishes habit operations from reminders, advice and quoted commands', {
    skip: process.env.KIRA_HABITS_EVAL_LIVE !== '1',
}, async t => {
    t.mock.method(llmCache, 'get', () => undefined);
    const cases = [
        ['Отслеживай дни, когда я читаю', 'create'],
        ['Считай дни с последнего кофе', 'create'],
        ['Отметь чтение за вчера', 'mark'],
        ['Убери отметку чтения за понедельник', 'unmark'],
        ['Сколько дней подряд я учу слова?', 'show'],
        ['Каждый вечер присылай, сколько дней я читаю', 'schedule'],
        ['Перестань присылать счётчик чтения', 'unschedule'],
        ['Как выработать привычку читать?', undefined],
        ['Напомни почитать сегодня вечером', undefined],
        ['Не отмечай, что я сегодня читал', undefined],
        ['Переведи «отметь чтение за вчера» на английский', undefined],
    ] as const;
    for (const [message, action] of cases) {
        for (const fast of [undefined, {}]) {
            const result = await classifyMessage(message, false, '', [], undefined, fast);
            if (action) {
                assert.equal(result.intent, 'ПРИВЫЧКИ', message);
                assert.equal(result.details.habitAction, action, message);
                assert.ok(!result.fastReply || result.fastReply.mode === 'route', message);
            } else assert.notEqual(result.intent, 'ПРИВЫЧКИ', message);
        }
    }
});
