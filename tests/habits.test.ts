import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bot, Context } from 'grammy';
import { authorizedStateSkills } from '../orchestration/runtime/authorization';
import { habitTools } from '../orchestration/runtime/habitTools';
import { handleRecurringTaskText, parseInlineRecurringTaskCreation } from '../services/recurringTaskService';
import { ApiTransport } from '../api/transport';
import { ApiFiles } from '../api/files';
import { ApiActionTokens } from '../api/actionTokens';
import * as background from '../services/backgroundFeatureService';
import * as analytics from '../services/productAnalytics';
import { randomUUID } from 'node:crypto';
import { AppDataSource } from '../data-source';
import { getActiveBotProfile } from '../utils/botIdentity';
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
    t.mock.method(storage.TypeORMSessionStorage.prototype, 'write', async () => {});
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
    let action: 'create' | 'show' | 'schedule' = 'create';
    t.mock.method(completion, 'createJsonChatCompletionForTask', async (task: string, request: any) => {
        if (task === 'intentDedup') return { isDuplicate: true, confidence: 1 };
        if (task === 'runtimePlanning') {
            assert.match(request.messages[0].content, /Скилл habits/u);
            const { observations } = JSON.parse(request.messages[1].content);
            return observations.length ? { finish: true } : {
                calls: [action === 'schedule' ? { id: 'schedule', tool: 'habits.change', args: { action, query: 'Чтение' } }
                    : action === 'create'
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
        if (method === 'sendMessage') {
            text = payload.text;
            return { ok: true, result: { chat, date: 0, message_id: 25 } } as any;
        }
        if ((method as string) === 'sendWidget') {
            widgets++;
            text = payload.caption;
            button = payload.reply_markup.inline_keyboard[0][0].callback_data;
            return { ok: true, result: { chat, date: 0, message_id: widgets } } as any;
        }
        assert.ok(['answerCallbackQuery', 'sendChatAction'].includes(method));
        return { ok: true, result: true } as any;
    });
    const session = { messageHistory: [], reminders: [], domains: {}, dialogueSummary: '', lastSummarizedIndex: -1 } as SessionData;
    bot.use(async (ctx, next) => {
        ctx.session = session;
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
    action = 'show';
    await bot.handleUpdate({ update_id: ++updateId, message: { message_id: 5, date: 0, chat, from: user, text: 'Сколько дней подряд я читаю?' } });
    assert.match(text, /Дней подряд: 0/u);
    await press(initialButton);
    await press(initialButton);
    assert.equal(dates.size, 1);
    assert.equal(widgets, 3);
    assert.match(text, /Дней подряд: 1/u);
    action = 'show';
    await bot.handleUpdate({ update_id: ++updateId, message: { message_id: 8, date: 0, chat, from: user, text: 'Сколько дней подряд я читаю?' } });
    assert.equal(classified, 3);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(dates.size, 1);
    assert.match(text, /Дней подряд: 1/u);
    const skills = authorizedStateSkills({ message: 'Присылай карточку чтения каждый вечер',
        classification: { intent: 'ПРИВЫЧКИ', confidenceLevel: 'ВЫСОКИЙ', details: { habitAction: 'schedule' } } });
    assert.ok(skills.has('habits') && !skills.has('recurring-tasks'));
    assert.ok(authorizedStateSkills({ message: 'Присылай новости каждый вечер',
        classification: { intent: 'ВЕБ_ПОИСК', confidenceLevel: 'ВЫСОКИЙ', details: {} } }).has('recurring-tasks'));
    const generic = t.mock.method(RecurringTaskRepository, 'create', async () => { throw Error('unexpected generic task'); });
    const scheduled = t.mock.method(HabitStore.prototype, 'schedule', async () => true);
    t.mock.method(background, 'isBackgroundFeatureEnabled', async () => false);
    action = 'schedule';
    await bot.handleUpdate({ update_id: ++updateId, message: { message_id: 10, date: 0, chat, from: user, text: 'Присылай карточку чтения каждый вечер' } });
    assert.match(text, /Во сколько/u);
    assert.equal(classified, 4);
    assert.equal(scheduled.mock.callCount(), 0);
    await bot.handleUpdate({ update_id: ++updateId, message: { message_id: 11, date: 0, chat, from: user, text: '21:30' } });
    assert.deepEqual(scheduled.mock.calls[0].arguments.slice(0, 3), [owner, habit.id, '21:30']);
    assert.equal(generic.mock.callCount(), 0);
    assert.match(text, /Расписание.*сохранено.*21:30.*приостановлена/u);
    assert.doesNotMatch(text, /будет приходить/u);
});

test('clarification restores the selected habit and missing schedule time', async t => {
    t.mock.method(background, 'isBackgroundFeatureEnabled', async () => true);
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
    const api = { raw: { sendWidget: async (): Promise<{ message_id: number }> => { throw Object.assign(Error('synthetic'), { error_code: status }); } },
        sendMessage: async () => { sent++; return { message_id: sent }; } };
    await sendHabitCard(api as any, owner, result);
    assert.equal(sent, 1);
    status = undefined;
    await assert.rejects(sendHabitCard(api as any, owner, result));
    assert.equal(sent, 1);
    const reserve = t.mock.method(RecurringTaskRepository, 'advanceSlot', async () => { advanced = true; return true; });
    const complete = t.mock.method(RecurringTaskRepository, 'completeRun', async (..._args: Parameters<typeof RecurringTaskRepository.completeRun>) => true);
    const failed = t.mock.method(RecurringTaskRepository, 'failRun', async (..._args: Parameters<typeof RecurringTaskRepository.failRun>) => undefined);
    const delivered = t.mock.method(analytics, 'recordBackgroundDelivery', async () => {});
    t.mock.method(HabitStore.prototype, 'snapshot', async (_actor: number, id: string) => { assert.equal(id, habit.id); return view; });
    api.raw.sendWidget = async () => { assert.ok(advanced); throw Error('uncertain'); };
    const task = {
        id: habit.id, prompt: habitSchedulePrompt(habit.id), chatId: owner, userId: owner, chatType: 'private',
        schedule: { type: 'daily', anchorDate: '2026-12-09', hour: 21, minute: 30 }, timezone: habit.timezone,
        nextRunAt: new Date(), runCount: 0,
        consecutiveFailures: 2,
    } as any;
    await executeRecurringTask({ api } as any, task);
    assert.equal(advanced, true);
    assert.equal(failed.mock.calls[0].arguments[1].pauseAfterFailure, true);
    assert.equal(complete.mock.callCount(), 0);
    assert.equal(delivered.mock.callCount(), 0);
    api.raw.sendWidget = async () => ({ message_id: ++sent });
    reserve.mock.mockImplementationOnce(async () => false);
    await executeRecurringTask({ api } as any, task);
    assert.equal(sent, 1);
    await executeRecurringTask({ api } as any, task);
    assert.equal(complete.mock.calls[0].arguments[1].runCount, 1);
    assert.equal(delivered.mock.callCount(), 1);
    assert.equal(sent, 2);
    complete.mock.mockImplementationOnce(async () => { throw Error('connection lost after delivery'); });
    await executeRecurringTask({ api } as any, task);
    assert.equal(sent, 3);
    assert.equal(failed.mock.callCount(), 1);
    assert.equal(delivered.mock.callCount(), 2);
});

test('PostgreSQL persists marks and schedule per owner, including after reconnect', { skip: !process.env.KIRA_PLATFORM_TEST_PG_PORT }, async t => {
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
        const store = new HabitStore(db, getActiveBotProfile());
        const now = new Date('2026-12-09T12:00:00Z');
        const row = await store.create(owner, 'Кофе', 'since_event', habit.timezone, '2026-12-07');
        const marks = await Promise.all([1, 2].map(() => store.snapshot(owner, row.id, now, { day: 'today' })));
        assert.equal(marks.filter(mark => mark?.changed).length, 1);
        assert.equal(await store.snapshot(owner + 1, row.id, now), undefined);
        assert.equal(await store.schedule(owner, row.id, '21:30', now), true);
        await db.destroy();
        db = await connect();
        const reopened = new HabitStore(db, getActiveBotProfile());
        assert.equal((await reopened.snapshot(owner, row.id, now))?.count, 0);
        assert.equal((await reopened.snapshot(owner, row.id, now, { day: 'today', remove: true }))?.count, 2);
        t.mock.method(AppDataSource, 'getRepository', db.getRepository.bind(db));
        const tasks = db.getRepository(RecurringTaskEntity);
        const task = await tasks.findOneByOrFail({ id: row.id });
        const next = new Date(task.nextRunAt.getTime() + 86_400_000);
        const oldClaim = new Date(Date.now() - 10_000);
        await tasks.update(row.id, { lockedAt: oldClaim });
        const claim = await RecurringTaskRepository.refreshLock(row.id, oldClaim);
        assert.ok(claim);
        assert.equal(await RecurringTaskRepository.refreshLock(row.id, oldClaim), null);
        assert.equal(await RecurringTaskRepository.advanceSlot(row.id, task.nextRunAt, next, oldClaim), false);
        assert.equal(await RecurringTaskRepository.completeRun(row.id, { claim: oldClaim, scheduledFor: task.nextRunAt,
            nextRunAt: next, completedAt: new Date(), lastResult: 'stale', runCount: 10 }), false);
        assert.equal(await RecurringTaskRepository.failRun(row.id, { claim: oldClaim, scheduledFor: task.nextRunAt,
            nextRunAt: next, error: 'stale', consecutiveFailures: 3, pauseAfterFailure: true }), undefined);
        assert.equal(await RecurringTaskRepository.update(row.id, { nextRunAt: next }, owner, oldClaim), undefined);
        const intact = await tasks.findOneByOrFail({ id: row.id });
        assert.equal(intact.lockedAt?.getTime(), claim.getTime());
        assert.equal(intact.nextRunAt.getTime(), task.nextRunAt.getTime());
        assert.equal(intact.status, 'active');
        await db.query(`UPDATE recurring_tasks SET "nextRunAt"="nextRunAt"+interval '123 microseconds' WHERE id=$1`, [row.id]);
        const slots = await Promise.all([1, 2].map(() => RecurringTaskRepository.advanceSlot(row.id, task.nextRunAt, next, claim)));
        assert.equal(slots.filter(Boolean).length, 1);
        assert.equal(await reopened.schedule(owner, row.id, null, now), false);
        await RecurringTaskRepository.failRun(row.id, { claim, scheduledFor: task.nextRunAt, nextRunAt: next,
            error: 'synthetic failure', consecutiveFailures: 1, pauseAfterFailure: false });
        const failed = await tasks.findOneByOrFail({ id: row.id });
        assert.equal(failed.nextRunAt.getTime(), next.getTime());
        assert.equal(failed.runCount, 0);
        assert.equal(failed.consecutiveFailures, 1);
        t.mock.method(AppDataSource, 'transaction', db.transaction.bind(db));
        const expired = new Date(Date.now() - 31 * 60_000);
        await tasks.update(row.id, { lockedAt: expired, nextRunAt: expired });
        const workers = await Promise.all([RecurringTaskRepository.claimDue(), RecurringTaskRepository.claimDue()]);
        const claimed = workers.flat();
        assert.equal(claimed.length, 1);
        const fresh = claimed[0].lockedAt!;
        assert.ok(fresh > expired);
        assert.equal(await RecurringTaskRepository.advanceSlot(row.id, expired, next, expired), false);
        assert.equal(await RecurringTaskRepository.advanceSlot(row.id, expired, next, fresh), true);
        assert.equal(await RecurringTaskRepository.completeRun(row.id, { claim: fresh, scheduledFor: expired,
            nextRunAt: next, completedAt: new Date(), lastResult: 'sent', runCount: 1 }), true);
        const completed = await tasks.findOneByOrFail({ id: row.id });
        assert.equal(completed.runCount, 1);
        assert.equal(completed.consecutiveFailures, 0);
        assert.equal(completed.lockedAt, null);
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
        ['Присылай карточку чтения каждый вечер', 'schedule'],
        ['Показывай счётчик привычки чтения ежедневно в 21:30', 'schedule'],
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

test('API habit result is a plain message and API-only schedules do not use Telegram widgets', async t => {
    const bot = new Bot(token, { botInfo: { id: 123, is_bot: true, first_name: 'Synthetic' } as any });
    const transport = new ApiTransport(token, owner, new ApiActionTokens('synthetic', owner), new ApiFiles(), bot.api);
    const ctx = new Context({ update_id: 1, message: { message_id: 2, chat, date: 0, from: user, text: 'Чтение' } }, transport.api, bot.botInfo) as BotContext;
    ctx.sessionStorageKey = 'api:' + owner;
    ctx.session = { messageHistory: [], reminders: [], domains: {} } as unknown as SessionData;
    const view = { habit, today: '2026-12-09', stale: false, invalid: false, changed: false, ...habitCount('streak', [], '2026-12-09') };
    const [show] = habitTools({ list: async () => [habit], snapshot: async () => view } as unknown as HabitStore);
    const output = await show.execute({}, { ctx } as any);
    await shared.sendResultToUser(ctx, output.result!);
    assert.match(transport.result().messages[0].text!, /отметь сегодня/u);
    assert.equal(transport.result().messages[0].buttons, undefined);
    for (const [key, value] of Object.entries({ KIRA_RUNTIME_MODE: 'api_only', KIRA_TENANT_ID: randomUUID(), KIRA_RUNTIME_PRINCIPAL: '-700' })) {
        const old = process.env[key];
        t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
        process.env[key] = value;
    }
    const prior = config.allowedUserId;
    config.allowedUserId = -700;
    t.after(() => { config.allowedUserId = prior; });
    t.mock.method(HabitStore.prototype, 'snapshot', async () => view);
    t.mock.method(RecurringTaskRepository, 'advanceSlot', async () => true);
    const complete = t.mock.method(RecurringTaskRepository, 'completeRun', async () => true);
    t.mock.method(analytics, 'recordBackgroundDelivery', async () => {});
    const inbox = t.mock.fn(async () => ({ message_id: 1 }));
    await executeRecurringTask({ api: { sendMessage: inbox } } as any, {
        id: habit.id, chatId: -700, userId: -700, chatType: 'private', prompt: habitSchedulePrompt(habit.id),
        nextRunAt: new Date(), runCount: 0, timezone: habit.timezone,
        schedule: { type: 'daily', hour: 21, minute: 30, anchorDate: '2026-12-09' },
    } as any);
    assert.equal(complete.mock.callCount(), 1);
    assert.equal(inbox.mock.callCount(), 1);
});

test('selection filters duplicates before paging and binds the ordinal to the displayed ID', async () => {
    const records = Array.from({ length: 22 }, (_, i) => ({ ...habit, id: randomUUID(), title: i < 10 ? 'А' + i : habit.title }));
    const [show] = habitTools({ list: async () => records, snapshot: async (_: number, id: string) => ({
        habit: records.find(item => item.id === id), today: '2026-12-09', count: 0,
    }) } as unknown as HabitStore);
    const ctx = { from: user };
    const args = { query: habit.title };
    const first = await show.execute(args, { ctx } as any);
    assert.doesNotMatch(first.question!, /А0/u);
    assert.match(first.question!, /дальше/u);
    const second = await show.execute(args, { ctx, clarificationObservation: first, continuationAnswer: 'дальше' } as any);
    const selected = await show.execute(args, { ctx, clarificationObservation: second, continuationAnswer: '2' } as any);
    assert.deepEqual(selected.data, records[21]);
});

test('card prompt is immutable in task editor and evening clock is preserved', async t => {
    const task = { id: habit.id, title: habit.title, timezone: habit.timezone, prompt: habitSchedulePrompt(habit.id) };
    const ctx = { chat, from: user, reply: async () => {}, session: { pendingRecurringTaskEdit: { taskId: task.id, expiresAt: Date.now() + 60000 } } } as unknown as BotContext;
    t.mock.method(RecurringTaskRepository, 'findById', async () => task);
    const update = t.mock.method(RecurringTaskRepository, 'update', async (..._args: Parameters<typeof RecurringTaskRepository.update>) => task);
    await handleRecurringTaskText(ctx, 'запрос: найти новости');
    assert.equal(update.mock.callCount(), 0);
    await handleRecurringTaskText(ctx, 'расписание: каждый день в 21:30');
    const patch = update.mock.calls[0].arguments[1];
    assert.equal(patch.prompt, undefined);
    assert.equal(patch.schedule?.hour, 21);
    assert.equal(patch.schedule?.minute, 30);
    const ordinary = parseInlineRecurringTaskCreation('Присылай новости ежедневно в 23:45', habit.timezone);
    assert.equal(ordinary?.parsedSchedule.schedule.hour, 23);
    assert.doesNotMatch(ordinary!.prompt, /3:45/u);
});

test('habit creation keeps the name and mode across invalid replies and a subsequent date question', async t => {
    const old = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = old; });
    t.mock.method(storage, 'persistAgentRuntime', async () => {});
    const create = t.mock.method(HabitStore.prototype, 'create', async (..._args: Parameters<HabitStore['create']>) => habit);
    t.mock.method(HabitStore.prototype, 'snapshot', async () => ({
        habit: { ...habit, mode: 'since_event' }, today: '2026-12-09', stale: false, invalid: false, changed: false,
        ...habitCount('since_event', ['2026-12-07'], '2026-12-09'),
    }));
    const ctx = { chat, from: user, session: { messageHistory: [], reminders: [], domains: {} } } as unknown as BotContext;
    const deps = { persist: async () => {}, decide: async ({ context }: any) => context.observations.some((o: any) => o.status === 'ok')
        ? { finish: true } : { calls: [{ id: 'create', tool: 'habits.change', args: { action: 'create', query: habit.title } }] } };
    const first = await runKiraRuntime({ ctx, message: 'Веди счётчик чтения', messageHistory: [], isForwarded: false, forwardFrom: '',
        classification: { intent: 'ПРИВЫЧКИ', confidenceLevel: 'ВЫСОКИЙ', details: { habitAction: 'create' } } }, deps);
    assert.match(first.responseText, /Серия дней подряд/u);
    assert.match((await continueQuestionRuntime(ctx, '3', deps))?.responseText ?? '', /Что считать/u);
    assert.match((await continueQuestionRuntime(ctx, '2', deps))?.responseText ?? '', /Когда было событие/u);
    assert.equal(create.mock.callCount(), 0);
    const card = await continueQuestionRuntime(ctx, '2026-12-07', deps);
    assert.match(card?.responseText ?? '', /Дней с последней отметки: 2/u);
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual(create.mock.calls[0].arguments.slice(0, 3), [owner, habit.title, 'since_event']);
    assert.equal(create.mock.calls[0].arguments[4], '2026-12-07');
});

test('ordinary repeats work offline and ambiguous habit requests cannot silently create generic tasks', async t => {
    const old = process.env.KIRA_ORCHESTRATION_MODE;
    process.env.KIRA_ORCHESTRATION_MODE = 'skills';
    t.after(() => { if (old === undefined) delete process.env.KIRA_ORCHESTRATION_MODE; else process.env.KIRA_ORCHESTRATION_MODE = old; });
    t.mock.method(llmCache, 'get', () => undefined);
    const model = t.mock.method(completion, 'createJsonChatCompletionForTask', async () => { throw Error('synthetic offline'); });
    t.mock.method(HabitStore.prototype, 'list', async () => [habit]);
    const create = t.mock.method(RecurringTaskRepository, 'create', async (task: RecurringTaskEntity) => task);
    const ctx = { chat, from: user, reply: async () => {}, session: { messageHistory: [],
        lastSchedulableRequest: { text: 'Найди новости науки', createdAt: Date.now() } } } as unknown as BotContext;
    assert.equal(await handleRecurringTaskText(ctx, 'Присылай новости науки ежедневно в 21:30'), true);
    assert.equal(await handleRecurringTaskText(ctx, 'Присылай это каждый вечер'), true);
    assert.equal(await handleRecurringTaskText(ctx, 'Присылай карточку погоды каждое утро'), true);
    assert.equal(await handleRecurringTaskText(ctx, 'Присылай ежедневно, сколько дней осталось до Нового года'), true);
    assert.equal(model.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 4);
    await assert.rejects(handleRecurringTaskText(ctx, 'Присылай чтение каждый вечер'), /synthetic offline/u);
    assert.equal(create.mock.callCount(), 4);
});

test('removing a check-in never deletes a similarly named recurring task', async t => {
    const ordinary = { id: randomUUID(), title: 'Подборка для чтения', prompt: 'Найди книги для чтения',
        schedule: { type: 'daily', hour: 10, minute: 0, anchorDate: '2026-01-01' } };
    t.mock.method(RecurringTaskRepository, 'listByChatId', async () => [ordinary]);
    const remove = t.mock.method(RecurringTaskRepository, 'delete', async () => true);
    const ctx = { chat, from: user, session: { messageHistory: [] }, reply: async () => {} } as unknown as BotContext;
    for (const text of ['Удали отметку чтения за вчера', 'Отмени отметку чтения', 'Сотри отметки чтения']) {
        assert.equal(await handleRecurringTaskText(ctx, text), false);
    }
    assert.equal(remove.mock.callCount(), 0);
    assert.equal(await handleRecurringTaskText(ctx, 'Удали регулярную задачу Подборка для чтения'), true);
    assert.equal(remove.mock.callCount(), 1);
});
