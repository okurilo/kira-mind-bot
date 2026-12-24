import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { EntityManager } from 'typeorm';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import type { Reminder } from '../reminder';
import { freshDeferred, handleInboxCallback, inboxEvidence, reserveInbox, sendInbox } from '../services/inboxActions';
import type { InboxGuardianItem } from '../services/inboxGuardianScheduler';
import { ReminderRepository } from '../services/ReminderRepository';
import { reminderService } from '../services/ReminderService';
import * as telegram from '../services/telegram';
import type { BotContext } from '../types';
import * as rich from '../utils/richMessage';
import { zonedDateTimeToDate } from '../utils/time';

const owner = 693142;
const evening = (day: number) => zonedDateTimeToDate(2038, 4, day, 19, 0);
const sourceText = (id: number) => `Текст ${id}`;

function item(overrides: Partial<InboxGuardianItem> = {}): InboxGuardianItem {
    const sourceMessageIds = overrides.sourceMessageIds ?? [101, 102];
    const reviewedIds = overrides.reviewedIds ?? sourceMessageIds;
    return {
        chatId: '611239', senderName: 'Контакт <Альфа>', lastIncomingAt: evening(5),
        observation: 'Учебный макет нужно забрать', whyImportant: 'Он нужен для репетиции',
        kiraView: 'Я бы уточнила часы работы', suggestedAction: 'Уточни часы работы',
        openAction: 'Забрать учебный макет', sourceMessageIds, reviewedIds,
        evidenceHash: inboxEvidence(reviewedIds.map(id => ({ id, text: sourceText(id), isOwn: true })), reviewedIds),
        signalType: 'commitment', urgency: 'normal', confidence: 0.96, ...overrides,
    };
}

interface Button { text: string; callback_data: string }
interface View { messageId: number; blocks: rich.RichBlock[]; buttons: Button[] }

function asButtons(markup: unknown): Button[] {
    const rows = (markup as { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> } | undefined)?.inline_keyboard;
    return (rows ?? []).flat().flatMap(button => button.callback_data ? [{ text: button.text, callback_data: button.callback_data }] : []);
}

function button(view: View, label: RegExp): string {
    const matches = view.buttons.filter(candidate => label.test(candidate.text));
    assert.equal(matches.length, 1, `Ожидалась одна кнопка ${label} в ${JSON.stringify(view.buttons)}`);
    return matches[0].callback_data;
}

function fixture(t: TestContext) {
    const previousOwner = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = previousOwner; });
    t.mock.timers.enable({ apis: ['Date'], now: evening(5) });

    let rows = new Map<string, BotSettingEntity>();
    const saved = new Map<string, Reminder>();
    const staged = new Map<EntityManager, Map<string, Reminder>>();
    const published: string[] = [];
    let pending = Promise.resolve();
    let failReminderCommit = false;
    let failSend = false;
    let rejectSend = false;
    let failEdit = false;
    let latestMessageId = 102;
    const changedSources = new Map<number, string>();
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        getMessages: async (chatId: number, options: { limit?: number; ids?: number[] }) => {
            if (chatId !== Number(item().chatId)) throw new Error('Недоступный диалог');
            assert.equal(options.limit, 12);
            return [{ id: latestMessageId + 1, message: '' }, ...[103, 102, 101].filter(id => id <= latestMessageId)
                .map(id => ({ id, message: changedSources.get(id) ?? sourceText(id), out: true }))];
        },
    }));
    const settings = (data: Map<string, BotSettingEntity>) => ({
        findOneBy: async ({ key }: { key: string }) => data.get(key) ?? null,
        upsert: async (row: BotSettingEntity) => {
            if (failReminderCommit && [...staged.values()].some(reminders => reminders.size > 0)) {
                throw new Error('Синтетический сбой записи состояния');
            }
            data.set(row.key, row);
        },
    });
    t.mock.method(AppDataSource, 'getRepository', (entity: unknown) => {
        assert.equal(entity, BotSettingEntity);
        return settings(rows);
    });
    t.mock.method(AppDataSource, 'transaction', async (work: (manager: EntityManager) => Promise<unknown>) => {
        const run = pending.then(async () => {
            const draftRows = new Map(rows);
            const draftReminders = new Map<string, Reminder>();
            const manager = { query: async () => {}, getRepository: (entity: unknown) => {
                assert.equal(entity, BotSettingEntity);
                return settings(draftRows);
            } } as unknown as EntityManager;
            staged.set(manager, draftReminders);
            try {
                const result = await work(manager);
                rows = draftRows;
                for (const [id, reminder] of draftReminders) saved.set(id, reminder);
                return result;
            } finally {
                staged.delete(manager);
            }
        });
        pending = run.then(() => {}, () => {});
        return run;
    });

    const insert = t.mock.method(ReminderRepository, 'insert', async (manager: EntityManager, reminder: Reminder) => {
        const pendingReminders = staged.get(manager);
        assert.ok(pendingReminders, 'Напоминание записывается внутри транзакции');
        assert.ok(!saved.has(reminder.id) && !pendingReminders.has(reminder.id));
        pendingReminders.set(reminder.id, reminder);
    });
    t.mock.method(ReminderRepository, 'findById', async () => undefined);
    t.mock.method(reminderService, 'publishReminder', async (_ctx: BotContext, reminder: Reminder) => {
        assert.equal(saved.get(reminder.id), reminder, 'Таймер регистрируется после коммита');
        published.push(reminder.id);
        return reminder;
    });

    const sent: View[] = [];
    const edits: View[] = [];
    const answers: unknown[] = [];
    const api = {} as BotContext['api'];
    t.mock.method(rich, 'sendStructured', async (_api: unknown, recipient: number, blocks: rich.RichBlock[], options?: rich.SendStructuredOptions) => {
        assert.equal(recipient, owner);
        assert.equal(options?.fallbackOnlyOnRejection, true);
        const view = { messageId: 800 + sent.length, blocks, buttons: asButtons(options?.replyMarkup) };
        sent.push(view);
        if (rejectSend) throw Object.assign(new Error('Forbidden'), { error_code: 403 });
        if (failSend) throw new Error('Синтетический таймаут отправки');
        return { message_id: view.messageId, chat: { id: owner, type: 'private' } };
    });
    t.mock.method(rich, 'editStructured', async (_api: unknown, chatId: number, messageId: number, blocks: rich.RichBlock[], options?: rich.EditStructuredOptions) => {
        assert.equal(chatId, owner);
        if (failEdit) {
            failEdit = false;
            throw new Error('Синтетический таймаут редактирования');
        }
        edits.push({ messageId, blocks, buttons: asButtons(options?.replyMarkup) });
    });

    async function prepare(items: InboxGuardianItem[], deferred?: Awaited<ReturnType<typeof freshDeferred>>) {
        const checked = deferred ?? await freshDeferred();
        return AppDataSource.transaction(manager => reserveInbox(manager, items, checked));
    }
    async function send(items: InboxGuardianItem[]) {
        const report = await prepare(items);
        assert.ok(report);
        const count = sent.length;
        await sendInbox(api, report);
        assert.equal(sent.length, count + 1);
        return sent[count];
    }
    async function click(view: View, data: string, context: { original?: boolean; from?: number; chatId?: number; messageId?: number; type?: 'private' | 'group' } = {}) {
        const chat = { id: context.chatId ?? owner, type: context.type ?? 'private' };
        const ctx = {
            api, chat, from: { id: context.from ?? owner }, me: { id: 713996 }, session: { reminders: [] },
            callbackQuery: { data, message: { chat, message_id: context.messageId ?? view.messageId,
                ...(context.original ? { from: { id: 713996 }, reply_markup: { inline_keyboard: [view.buttons] } } : {}) } },
            answerCallbackQuery: async (answer: unknown) => { answers.push(answer); }, reply: async () => {},
        } as unknown as BotContext;
        assert.equal(await handleInboxCallback(ctx, data), true);
    }

    return { api, sent, send, prepare, click, saved, published, edits, answers, insert,
        failReminderCommit: (fail: boolean) => { failReminderCommit = fail; },
        failSend: () => { failSend = true; },
        rejectSend: () => { rejectSend = true; },
        failNextEdit: () => { failEdit = true; },
        addMessage: (id: number) => { latestMessageId = id; },
        editSource: (id: number, text: string) => { changedSources.set(id, text); },
        onDay: (day: number) => t.mock.timers.setTime(evening(day).getTime()) };
}

test('кнопки вечернего обзора управляют только делом; закрытие привязано к владельцу и карточке', async t => {
    const f = fixture(t);
    const actionable = item();
    const view = await f.send([actionable]);
    const close = button(view, /Закрыть/i);
    for (const label of [/Отложить/i, /Напомнить/i]) button(view, label);
    assert.equal(view.buttons.length, 3);
    assert.ok(view.buttons.every(({ callback_data }) => Buffer.byteLength(callback_data, 'utf8') <= 64));
    assert.match(rich.renderRichHtml(view.blocks), /Контакт &lt;Альфа&gt;/);
    for (const tampered of [{ from: owner + 1 }, { chatId: owner + 1 }, { messageId: view.messageId + 1 }, { type: 'group' as const }]) {
        await f.click(view, close, tampered);
    }
    assert.equal(f.edits.length, 0);
    await Promise.all([f.click(view, close), f.click(view, close)]);
    assert.ok(f.edits.length > 0 && f.edits.every(edit => edit.messageId === view.messageId && edit.buttons.length === 0));
    assert.match(rich.renderRichHtml(f.edits.at(-1)!.blocks), /Закрыто/);
    assert.equal(f.saved.size, 0);

    f.onDay(6);
    assert.equal(await f.prepare([item({ sourceMessageIds: [102, 103] })]), undefined);
    // Одинаковый message ID в другом диалоге не означает тот же источник.
    assert.ok(await f.prepare([item({ chatId: '778211', sourceMessageIds: [102] })]));
});

test('новое дело с другой опорной репликой не скрывается из-за общего контекста', async t => {
    const f = fixture(t);
    const view = await f.send([item({ anchorId: 101 })]);
    await f.click(view, button(view, /Закрыть/i));
    f.onDay(6);
    assert.equal(await f.prepare([item({ anchorId: 101, sourceMessageIds: [101, 103] })]), undefined);
    const next = await f.send([item({ anchorId: 103, sourceMessageIds: [102, 103], openAction: 'Забрать чертёж' })]);
    assert.match(rich.renderRichHtml(next.blocks), /Забрать чертёж/);
    assert.notEqual(button(next, /Закрыть/i), button(view, /Закрыть/i));
});

test('отложенное дело возвращается в следующем обзоре, а старая кнопка его не меняет', async t => {
    const f = fixture(t);
    const old = await f.send([item()]);
    await f.click(old, button(old, /Отложить/i));
    assert.equal(f.edits.length, 1);
    assert.equal(f.edits[0].buttons.length, 0);

    f.onDay(6);
    const next = await f.send([]);
    assert.notEqual(button(next, /Закрыть/i), button(old, /Закрыть/i));
    await f.click(next, button(old, /Закрыть/i));
    await f.click(old, button(old, /Закрыть/i));
    assert.ok(f.edits.every(edit => edit.messageId === old.messageId));
    await f.click(next, button(next, /Закрыть/i));
    assert.equal(f.edits.at(-1)!.messageId, next.messageId);
    assert.equal(f.edits.at(-1)!.buttons.length, 0);
    f.onDay(7);
    assert.equal(await f.prepare([item({ sourceMessageIds: [102] })]), undefined);
});

test('отложенный пункт с изменившейся перепиской не возвращается в следующий обзор', async t => {
    const f = fixture(t);
    const view = await f.send([item()]);
    await f.click(view, button(view, /Отложить/i));
    f.onDay(6);
    f.addMessage(103);
    assert.equal(await f.prepare([], await freshDeferred()), undefined);
});

test('мысль без открытого дела можно отклонить, после чего тот же источник не возвращается', async t => {
    const f = fixture(t);
    const thought = item({ openAction: undefined, observation: 'Собеседник поделился мнением' });
    const view = await f.send([thought]);
    assert.match(rich.renderRichHtml(view.blocks), /Мои мысли/);
    assert.equal(view.buttons.length, 2);
    button(view, /Напомнить/i);
    await f.click(view, button(view, /Не нужно/i));
    assert.equal(f.edits.at(-1)!.buttons.length, 0);
    assert.match(rich.renderRichHtml(f.edits.at(-1)!.blocks), /Отклонено/);
    f.onDay(6);
    assert.equal(await f.prepare([thought]), undefined);
});

test('выбор времени показывает две даты, отмена сохраняет дело, параллельные клики создают одно напоминание', async t => {
    const f = fixture(t);
    const view = await f.send([item()]);
    const remind = button(view, /Напомнить/i);
    await f.click(view, remind);
    const choices = f.edits.at(-1)!;
    assert.equal(choices.messageId, view.messageId);
    assert.equal(choices.buttons.filter(option => option.text.includes('10:00')).length, 2);
    const [closedChoice] = choices.buttons.filter(option => option.text.includes('10:00'));
    assert.equal(f.saved.size, 0);
    await f.click(choices, button(choices, /Назад/i));
    const restored = f.edits.at(-1)!;
    assert.equal(restored.buttons.length, 3);
    await f.click(choices, closedChoice.callback_data);
    assert.equal(f.saved.size, 0);
    await f.click(restored, button(restored, /Напомнить/i));
    const options = f.edits.at(-1)!;
    const times = options.buttons.filter(option => option.text.includes('10:00'));
    const tomorrow = times.find(option => /завтра/i.test(option.text)) ?? times[0];
    const later = times.find(option => option !== tomorrow)!;
    await Promise.all([f.click(options, tomorrow.callback_data), f.click(options, tomorrow.callback_data),
        f.click(options, later.callback_data)]);

    assert.equal(f.saved.size, 1);
    const [reminder] = [...f.saved.values()];
    assert.equal(reminder.chatId, owner);
    assert.equal(reminder.targetChat, undefined);
    assert.match(reminder.text, /Забрать учебный макет/);
    assert.equal(new Date(reminder.dueDate).getTime(), zonedDateTimeToDate(2038, 4, 6, 10, 0).getTime());
    assert.deepEqual(f.published, [reminder.id]);
    assert.equal(f.edits.at(-1)!.buttons.length, 0);
    f.onDay(6);
    assert.equal(await f.prepare([item({ sourceMessageIds: [102, 103] })]), undefined);
});

test('просроченный выбор времени и истёкшая карточка не создают напоминание', async t => {
    const f = fixture(t);
    const view = await f.send([item()]);
    await f.click(view, button(view, /Напомнить/i));
    const choices = f.edits.at(-1)!;
    const [early] = choices.buttons.filter(option => option.text.includes('10:00'));
    f.onDay(6);
    await f.click(choices, early.callback_data);
    assert.equal(f.saved.size, 0);
    assert.match(JSON.stringify(f.answers.at(-1)), /Время прошло/);
    const refreshed = f.edits.at(-1)!;
    button(refreshed, /Напомнить/i);
    const edits = f.edits.length;
    f.onDay(39);
    await f.click(refreshed, button(refreshed, /Закрыть/i));
    assert.equal(f.edits.length, edits);
    assert.match(JSON.stringify(f.answers.at(-1)), /недоступен/);
});

test('повтор «Напомнить» восстанавливает меню после сбоя редактирования', async t => {
    const f = fixture(t);
    const view = await f.send([item()]);
    const remind = button(view, /Напомнить/i);
    f.failNextEdit();
    await f.click(view, remind);
    assert.equal(f.edits.length, 0);
    await f.click(view, remind);
    const menu = f.edits.at(-1)!;
    assert.equal(menu.messageId, view.messageId);
    assert.equal(menu.buttons.filter(option => option.text.includes('10:00')).length, 2);
    button(menu, /Назад/i);
    assert.equal(f.saved.size, 0);
});

for (const mode of ['новая реплика', 'правка исходной реплики'] as const) {
    test(`напоминание не создаётся после изменения переписки: ${mode}`, async t => {
        const f = fixture(t);
        const view = await f.send([item()]);
        await f.click(view, button(view, /Напомнить/i));
        const choices = f.edits.at(-1)!;
        const [date] = choices.buttons.filter(option => option.text.includes('10:00'));
        if (mode === 'новая реплика') f.addMessage(103);
        else f.editSource(102, 'Исходная договорённость отменена.');
        await f.click(choices, date.callback_data);
        assert.equal(f.insert.mock.callCount(), 0);
        assert.equal(f.saved.size, 0);
        assert.equal(f.published.length, 0);
        assert.match(JSON.stringify(f.answers.at(-1)), /переписк|изменил/i);
    });
}

test('напоминание и статус откатываются вместе при сбое записи карточки', async t => {
    const f = fixture(t);
    const view = await f.send([item()]);
    await f.click(view, button(view, /Напомнить/i));
    const choices = f.edits.at(-1)!;
    const [early] = choices.buttons.filter(option => option.text.includes('10:00'));
    f.failReminderCommit(true);
    await f.click(choices, early.callback_data);
    assert.equal(f.insert.mock.callCount(), 1);
    assert.equal(f.saved.size, 0);
    assert.equal(f.published.length, 0);
    assert.match(JSON.stringify(f.answers.at(-1)), /Не удалось сохранить/);

    f.failReminderCommit(false);
    await f.click(choices, early.callback_data);
    assert.equal(f.saved.size, 1);
    assert.equal(f.published.length, 1);
    assert.equal(f.edits.at(-1)!.buttons.length, 0);
});

test('кнопка доставки с неизвестным результатом не меняет состояние без подтверждённого ID сообщения', async t => {
    const f = fixture(t);
    const report = await f.prepare([item()]);
    assert.ok(report);
    f.failSend();
    await assert.rejects(sendInbox(f.api, report), /таймаут отправки/);
    const [view] = f.sent;
    await f.click(view, button(view, /Закрыть/i));
    assert.match(JSON.stringify(f.answers.at(-1)), /недоступен/);
    assert.equal(f.edits.length, 0);
    assert.equal(f.saved.size, 0);
});

test('оригинальная клавиатура бота подтверждает доставку при потере ответа Telegram', async t => {
    const f = fixture(t);
    const report = await f.prepare([item()]);
    assert.ok(report);
    f.failSend();
    await assert.rejects(sendInbox(f.api, report));
    const [view] = f.sent;
    await f.click(view, button(view, /Закрыть/i), { original: true });
    assert.match(rich.renderRichHtml(f.edits.at(-1)!.blocks), /Закрыто/);
    assert.equal(await f.prepare([item()]), undefined);
});

test('редактирование длинного обзора сохраняет видимыми все пункты и кнопки', async () => {
    const blocks = [1, 2, 3].map(i => rich.paragraph('Пункт ' + i + rich.esc('&'.repeat(650))));
    const replyMarkup = { inline_keyboard: [[{ text: '3. Закрыть', callback_data: 'test' }]] };
    const texts: string[] = [];
    const capture = async (text: string, opts?: Record<string, unknown>) => {
        assert.deepEqual(opts?.reply_markup, replyMarkup);
        texts.push(text);
        return { message_id: 72344 };
    };
    const api = { sendMessage: (_: number, text: string, opts: Record<string, unknown>) => capture(text, opts),
        editMessageText: (_: number, _id: number, text: string, opts: Record<string, unknown>) => capture(text, opts) } as unknown as BotContext['api'];
    await rich.sendStructured(api, owner, blocks, { preferText: true, replyMarkup });
    await rich.editStructured(api, owner, 72344, blocks, { preferText: true, replyMarkup });
    assert.equal(texts.length, 2);
    assert.equal(texts[0], texts[1]);
    assert.match(texts[1], /Пункт 3/);
});

test('повторно подтверждённое отложенное дело возвращается с новым сроком', async t => {
    const f = fixture(t);
    const old = await f.send([item({ anchorId: 101 })]);
    await f.click(old, button(old, /Отложить/));
    f.onDay(6);
    f.addMessage(103);
    const next = await f.prepare([item({ anchorId: 101, sourceMessageIds: [101, 103], openAction: 'Забрать в пятницу' })], await freshDeferred());
    assert.equal(next?.entries[0].openAction, 'Забрать в пятницу');
});

test('правка контекста вне выбранных цитат блокирует устаревший шаг', async t => {
    const f = fixture(t);
    const view = await f.send([item({ sourceMessageIds: [101], reviewedIds: [101, 102] })]);
    await f.click(view, button(view, /Напомнить/));
    const choices = f.edits.at(-1)!;
    f.editSource(102, 'Не нужно забирать');
    await f.click(choices, choices.buttons[0].callback_data);
    assert.equal(f.saved.size, 0);
});

test('явный отказ Telegram оставляет возможность показать дело при следующем анализе', async t => {
    const f = fixture(t);
    const report = await f.prepare([item()]);
    assert.ok(report);
    f.rejectSend();
    await assert.rejects(sendInbox(f.api, report));
    f.onDay(6);
    assert.ok(await f.prepare([item()]));
});

test('отложенный пункт не теряется при отказе доставки или отключении после резервирования', async t => {
    const f = fixture(t);
    const view = await f.send([item()]);
    await f.click(view, button(view, /Отложить/));
    f.onDay(6);
    const next = await f.prepare([]);
    assert.ok(next);
    await assert.rejects(sendInbox(undefined, next));
    f.onDay(7);
    const retry = await f.prepare([]);
    assert.ok(retry);
    f.rejectSend();
    await assert.rejects(sendInbox(f.api, retry));
    f.onDay(8);
    assert.ok(await f.prepare([]));
});

test('недоступные диалоги не вытесняют свежее отложенное дело из очереди', async t => {
    const f = fixture(t);
    const first = await f.send([1, 2, 3].map(id => item({ chatId: String(713210 + id) })));
    for (const later of first.buttons.filter(b => b.text.includes('Отложить'))) await f.click(first, later.callback_data);
    f.onDay(6);
    const fourth = await f.send([item()]);
    await f.click(fourth, button(fourth, /Отложить/));
    f.onDay(7);
    const next = await f.prepare([]);
    assert.deepEqual(next?.entries.map(e => e.chatId), [item().chatId]);
});

test('таймаут без квитанции допускает повтор после проверки на следующий день и блокирует старую клавиатуру', async t => {
    const f = fixture(t);
    const report = await f.prepare([item()]);
    assert.ok(report);
    f.failSend();
    await assert.rejects(sendInbox(f.api, report));
    assert.equal(await f.prepare([item()]), undefined);
    f.onDay(6);
    const replacement = await f.prepare([]);
    assert.equal(replacement?.entries[0].openAction, item().openAction);
    assert.notEqual(replacement?.id, report.id);
    const [old] = f.sent;
    await f.click(old, button(old, /Закрыть/), { original: true });
    assert.match(JSON.stringify(f.answers.at(-1)), /Уже обработано/);
    assert.equal(await f.prepare([item()]), undefined);
});

test('изменение переписки не погашает отложенное дело общей мыслью до подтверждения нового действия', async t => {
    const f = fixture(t);
    const old = await f.send([item({ anchorId: 101 })]);
    await f.click(old, button(old, /Отложить/));
    f.onDay(6);
    f.addMessage(103);
    assert.equal(await f.prepare([item({ anchorId: 101, openAction: undefined })]), undefined);
    f.onDay(7);
    const replacement = await f.prepare([item({ anchorId: 101, openAction: 'Новое действие', reviewedIds: [101, 102, 103] })]);
    assert.ok(replacement);
    assert.equal(replacement.entries[0].openAction, 'Новое действие');
    await assert.rejects(sendInbox(undefined, replacement));
    f.onDay(8);
    assert.equal((await f.prepare([]))?.entries[0].openAction, 'Новое действие');
});

test('без подтверждения изменившегося дела появляется только безопасная проверка с закрытием', async t => {
    const f = fixture(t);
    const old = await f.send([item()]);
    await f.click(old, button(old, /Отложить/));
    f.onDay(6);
    f.addMessage(103);
    assert.equal(await f.prepare([]), undefined);
    assert.equal(await f.prepare([]), undefined);
    f.onDay(7);
    const check = await f.send([]);
    const html = rich.renderRichHtml(check.blocks);
    assert.match(html, /Переписка изменилась. Проверь актуальность/);
    assert.doesNotMatch(html, /макет|часы работы/);
    assert.equal(check.buttons.length, 1);
    const done = button(check, /Закрыть/);
    await f.click(check, done.replace(/:done$/, ':time'));
    assert.equal(f.saved.size, 0);
    assert.deepEqual(f.edits.at(-1)?.buttons, check.buttons);
    assert.match(JSON.stringify(f.answers.at(-1)), /Проверь актуальность/);
    await f.click(check, done);
    assert.match(rich.renderRichHtml(f.edits.at(-1)!.blocks), /Закрыто/);
    f.onDay(8);
    assert.equal(await f.prepare([item()]), undefined);
});
