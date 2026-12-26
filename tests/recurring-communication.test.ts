import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppDataSource } from '../data-source';
import * as orchestrator from '../orchestrator';
import * as persistence from '../services/SessionStorage';
import * as communication from '../services/telegramCommunication';
import { executeRecurringTask } from '../services/recurringTaskScheduler';
import { RecurringTaskRepository } from '../services/RecurringTaskRepository';
import type { RecurringTask } from '../types/recurringTaskTypes';

function groupTask(): RecurringTask {
    return {
        id: 'group-task', profile: 'KiraMindBot', chatId: -101, userId: 101, chatType: 'group',
        title: 'Проверка', prompt: 'Проверь события', status: 'active', timezone: 'UTC',
        schedule: { type: 'interval', intervalMinutes: 60, anchorDate: '2025-01-01' },
        nextRunAt: new Date(Date.now() - 150 * 60_000), lockedAt: new Date(),
        createdAt: new Date(), updatedAt: new Date(), consecutiveFailures: 2, runCount: 7,
    };
}

test('restricted group run advances on schedule without AI, delivery or a permanent pause', async t => {
    const task = groupTask();
    const update = t.mock.fn(async (_where: any, _patch: any) => ({}));
    t.mock.method(AppDataSource, 'getRepository', (() => ({ update })) as any);
    t.mock.method(communication, 'canSendTelegram', async (recipient: number | string) => {
        assert.equal(recipient, task.chatId);
        return false;
    });
    const read = t.mock.method(persistence.TypeORMSessionStorage.prototype, 'read', async () => undefined);
    const sendMessage = t.mock.fn();
    await executeRecurringTask({ api: { sendMessage } } as any, task);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(sendMessage.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 1);
    const [where, patch] = update.mock.calls[0].arguments;
    assert.equal(where.id, task.id);
    assert.equal(where.chatId, task.chatId);
    const [start, end] = where.nextRunAt.value;
    assert.equal(start.value, task.nextRunAt);
    assert.equal(end.value.getTime(), task.nextRunAt.getTime() + 1);
    assert.deepEqual(patch, { nextRunAt: new Date(task.nextRunAt.getTime() + 180 * 60_000), lockedAt: null });
});

test('enabling owner-only during delivery skips the occurrence instead of counting a third failure', async t => {
    const task = groupTask();
    t.mock.method(communication, 'canSendTelegram', async () => true);
    t.mock.method(persistence.TypeORMSessionStorage.prototype, 'read', async () => undefined);
    t.mock.method(persistence, 'mergePersistedBackgroundContinuation', async () => {});
    t.mock.method(orchestrator, 'processMessage', async () => ({ responseText: 'Готово', operationStatus: 'ok' }));
    const skipped = t.mock.method(RecurringTaskRepository, 'skipRun', async () => {});
    const failed = t.mock.method(RecurringTaskRepository, 'failRun', async () => undefined);
    const sendMessage = t.mock.fn(async () => { throw new communication.TelegramCommunicationBlocked(); });
    await executeRecurringTask({ api: { sendMessage } } as any, task);
    assert.equal(sendMessage.mock.callCount(), 1);
    assert.equal(skipped.mock.callCount(), 1);
    assert.equal(failed.mock.callCount(), 0);
});
