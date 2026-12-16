import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EntityManager } from 'typeorm';
import { ReminderEntity } from '../entity/ReminderEntity';
import { ReminderStatus } from '../reminder';
import { ReminderRepository } from '../services/ReminderRepository';
import { ReminderService } from '../services/ReminderService';
import type { BotContext } from '../types';
import { getActiveBotProfile } from '../utils/botIdentity';

test('a caller can persist an inbox reminder in its own transaction before publishing it', async () => {
    const events: string[] = [];
    const service = new ReminderService({
        save: async () => assert.fail('The transaction must own the insert'),
        register: () => { events.push('register'); },
        schedule: () => { events.push('schedule'); },
        syncMemory: async () => { events.push('syncMemory'); },
    });
    const ctx = { chat: { id: 501, type: 'private' }, session: { reminders: [] } } as unknown as BotContext;
    const dueDate = new Date(Date.now() + 3600_000);
    const reminder = service.prepareReminder(ctx, {
        id: 'synthetic-inbox-reminder',
        text: 'Проверить учебный макет',
        reminderMessage: 'Пора проверить учебный макет',
        dueDate,
    });
    assert.equal(ctx.session.reminders.length, 0);
    assert.equal(events.length, 0);

    const insertFailure = new Error('transaction rejected');
    let rejectInsert = true;
    const manager = {
        getRepository(entity: typeof ReminderEntity) {
            assert.equal(entity, ReminderEntity);
            return {
                async insert(row: ReminderEntity) {
                    assert.equal(row.profile, getActiveBotProfile());
                    assert.equal(row.status, ReminderStatus.Pending);
                    assert.equal(row.id, reminder.id);
                    assert.equal(row.chatId, 501);
                    assert.equal(row.displayText, 'Пора проверить учебный макет');
                    assert.deepEqual(row.dueDate, dueDate);
                    if (rejectInsert) throw insertFailure;
                    events.push('insert');
                },
            };
        },
    } as unknown as EntityManager;

    await assert.rejects(ReminderRepository.insert(manager, reminder), error => error === insertFailure);
    assert.equal(ctx.session.reminders.length, 0);
    assert.equal(events.length, 0);

    rejectInsert = false;
    await ReminderRepository.insert(manager, reminder);
    assert.equal(ctx.session.reminders.length, 0);
    assert.deepEqual(events, ['insert']);
    assert.equal(await service.publishReminder(ctx, reminder), reminder);
    assert.deepEqual(ctx.session.reminders, [reminder]);
    assert.deepEqual(events, ['insert', 'register', 'schedule', 'syncMemory']);
});
