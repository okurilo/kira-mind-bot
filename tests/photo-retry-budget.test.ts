import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { AppDataSource } from '../data-source';
import { reservePhotoRetry } from '../services/photoRetryBudget';
import { scopedBotKey } from '../utils/botIdentity';
import { zonedDateTimeToDate } from '../utils/time';

type Query = (sql: string, parameters?: string[]) => Promise<unknown>;
type Work = (tx: { query: Query }) => Promise<unknown>;

function useDatabase(t: TestContext, transaction: (work: Work) => Promise<unknown>) {
    const initialized = AppDataSource.isInitialized;
    Object.assign(AppDataSource, { isInitialized: true });
    t.after(() => Object.assign(AppDataSource, { isInitialized: initialized }));
    return t.mock.method(AppDataSource, 'transaction', transaction as typeof AppDataSource.transaction);
}

test('photo retries use a single durable conditional reservation for the bot and its local day', async t => {
    const midnight = zonedDateTimeToDate(2026, 6, 2, 0, 0);
    t.mock.timers.enable({ apis: ['Date'], now: midnight.getTime() - 1 });
    const rows = [[{}], [{}], [], [{}]];
    const writes: string[][] = [];
    const transact = useDatabase(t, async work => {
        let configuredTimeout = false;
        return work({ query: async (sql, params) => {
            if (!params) {
                assert.match(sql, /^SET LOCAL statement_timeout = '\d+ms'$/);
                configuredTimeout = true;
                return [];
            }
            assert.equal(configuredTimeout, true);
            assert.match(sql, /INSERT INTO bot_settings[\s\S]+ON CONFLICT \(key\) DO UPDATE[\s\S]+WHERE[\s\S]+RETURNING key/);
            writes.push(params);
            return rows.shift();
        } });
    });

    assert.deepEqual(await Promise.all(Array.from({ length: 3 }, () => reservePhotoRetry())), ['2026-06-01', '2026-06-01', undefined]);
    t.mock.timers.setTime(midnight.getTime());
    assert.equal(await reservePhotoRetry(), '2026-06-02');
    assert.equal(transact.mock.callCount(), 4);
    assert.deepEqual(writes, [
        ...Array.from({ length: 3 }, () => [scopedBotKey('photo:retry-budget'), '2026-06-01']),
        [scopedBotKey('photo:retry-budget'), '2026-06-02'],
    ]);
});

test('a reservation cannot authorize a retry if committing crosses local midnight', async t => {
    const midnight = zonedDateTimeToDate(2026, 6, 2, 0, 0);
    t.mock.timers.enable({ apis: ['Date'], now: midnight.getTime() - 1 });
    useDatabase(t, async work => {
        const result = await work({ query: async () => [{}] });
        t.mock.timers.setTime(midnight.getTime());
        return result;
    });
    assert.equal(await reservePhotoRetry(), undefined);
});

test('a reservation reports the new day when the database becomes available after midnight', async t => {
    const midnight = zonedDateTimeToDate(2026, 6, 2, 0, 0);
    t.mock.timers.enable({ apis: ['Date'], now: midnight.getTime() - 1 });
    useDatabase(t, async work => {
        t.mock.timers.setTime(midnight.getTime());
        return work({ query: async (_sql, params) => {
            if (params) assert.equal(params[1], '2026-06-02');
            return [{}];
        } });
    });
    assert.equal(await reservePhotoRetry(), '2026-06-02');
});

test('failed and unavailable database operations cannot authorize a retry', async t => {
    const transact = useDatabase(t, async work => {
        await work({ query: async () => [{}] });
        throw Error('synthetic commit failure');
    });
    const canceled = AbortSignal.abort();
    assert.equal(await reservePhotoRetry(canceled), undefined);
    assert.equal(transact.mock.callCount(), 0);
    assert.equal(await reservePhotoRetry(), undefined);
    Object.assign(AppDataSource, { isInitialized: false });
    assert.equal(await reservePhotoRetry(), undefined);
    assert.equal(transact.mock.callCount(), 1);
});

test('cancellation and deadline stop the waiter without authorizing a late write', async t => {
    let start!: () => Promise<unknown>;
    let finish!: (value: unknown) => void;
    const query = t.mock.fn<Query>(async () => []);
    useDatabase(t, work => new Promise(resolve => {
        start = () => work({ query });
        finish = resolve;
    }));

    const canceled = new AbortController();
    const pending = reservePhotoRetry(canceled.signal);
    canceled.abort();
    assert.equal(await pending, undefined);
    await assert.rejects(start(), { name: 'AbortError' });
    finish(undefined);

    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const timed = reservePhotoRetry();
    deadline.abort(new DOMException('synthetic deadline', 'TimeoutError'));
    assert.equal(await timed, undefined);
    await assert.rejects(start(), { name: 'TimeoutError' });
    finish(undefined);
    assert.equal(timeout.mock.callCount(), 1);
    assert.equal(query.mock.callCount(), 0);
});

test('cancellation during the write rolls back the reservation when the database responds', async t => {
    let unblockWrite!: () => void;
    let writeStarted!: () => void;
    const writing = new Promise<void>(resolve => { writeStarted = resolve; });
    const finishWrite = new Promise<void>(resolve => { unblockWrite = resolve; });
    let transaction!: Promise<unknown>;
    useDatabase(t, work => {
        transaction = work({ query: async (_sql, params) => {
            if (!params) return [];
            writeStarted();
            await finishWrite;
            return [{}];
        } });
        return transaction;
    });

    const canceled = new AbortController();
    const pending = reservePhotoRetry(canceled.signal);
    await writing;
    canceled.abort();
    assert.equal(await pending, undefined);
    unblockWrite();
    await assert.rejects(transaction, { name: 'AbortError' });
});
