import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import * as rich from '../utils/richMessage';
import { zonedDateTimeToDate } from '../utils/time';
import { enqueueGroupEvent, flushGroupEvents, type GroupEvent } from '../services/groupDelivery';

const owner = 511928;
const clock = (hour: number, minute = 0, day = 14) => zonedDateTimeToDate(2027, 1, day, hour, minute).getTime();

function setup(t: TestContext) {
    const settings = { allowedUserId: owner, kiraLifeProactiveQuietHoursEnabled: true,
        kiraLifeProactiveQuietHourStart: 23, kiraLifeProactiveQuietHourEnd: 8, inboxGuardianHour: 21 };
    const previous = Object.fromEntries(Object.keys(settings).map(k => [k, config[k as keyof typeof config]]));
    Object.assign(config, settings);
    t.after(() => { Object.assign(config, previous); });
    const data = new Map<string, string>();
    const repo = {
        findOneBy: async ({ key }: { key: string }) => data.has(key) ? { value: data.get(key) } : null,
        upsert: async ({ key, value }: { key: string; value: string }) => data.set(key, value),
    };
    t.mock.method(AppDataSource, 'transaction', async (f: Function) => f({ query: async () => {}, getRepository: () => repo }));
    const sent = t.mock.method(rich, 'sendStructured', async () => {});
    const add = (id: number, at: number, priority: GroupEvent['priority'] = 'important', recipient = owner) =>
        enqueueGroupEvent(recipient, { id, priority, at, title: '<title>', text: 'group ' + id, reason: 'meeting',
            messageId: 10, groupName: 'Friends' });
    const flush = (now: number, allowed = async (_e: GroupEvent) => true) =>
        flushGroupEvents({} as any, owner, now, allowed);
    return { data, sent, add, flush };
}

test('important events share a digest after two hours with owner isolation, dedup and individual feedback', async t => {
    const { add, flush, sent } = setup(t);
    await add(-1, clock(10));
    await add(-2, clock(11));
    await add(-3, clock(11), 'important', owner + 1);
    await add(-1, clock(11));
    await flush(clock(11, 59));
    assert.equal(sent.mock.callCount(), 0);
    await flush(clock(12));
    await add(-1, clock(13));
    await flush(clock(15));
    assert.equal(sent.mock.callCount(), 1);
    const [, recipient, blocks, opts] = sent.mock.calls[0].arguments;
    assert.equal(recipient, owner);
    assert.match(JSON.stringify(blocks), /&lt;title&gt;/);
    assert.match(JSON.stringify(blocks), /group -1.*group -2/);
    assert.doesNotMatch(JSON.stringify(blocks), /group -3/);
    const rows = (opts?.replyMarkup as any).inline_keyboard.filter((row: any[]) => row.length);
    assert.equal(rows.length, 2);
    rows.forEach((row: any[], i: number) => {
        assert.equal(row.length, 3);
        const tokens = row.map(({ callback_data }, j) => {
            assert.match(callback_data, new RegExp(`^cg:fb:${['up','down','mute'][j]}:-${i + 1}:[a-f0-9]{16}$`));
            return callback_data.split(':').at(-1);
        });
        assert.equal(new Set(tokens).size, 1);
    });
});

test('urgent events bypass ordinary delays silently during quiet hours, regular events wait until waking', async t => {
    const { add, flush, sent } = setup(t);
    await add(-1, clock(21, 30));
    await add(-2, clock(23, 30), 'urgent');
    await flush(clock(23, 30));
    assert.equal(sent.mock.calls[0].arguments[3]?.disableNotification, true);
    assert.match(JSON.stringify(sent.mock.calls[0].arguments[2]), /Срочно.*group -2/);
    await add(-3, clock(23, 31), 'urgent');
    await flush(clock(23, 34));
    assert.equal(sent.mock.callCount(), 1);
    await flush(clock(23, 35));
    await flush(clock(7, 59, 15));
    assert.equal(sent.mock.callCount(), 2);
    await flush(clock(8, 0, 15));
    assert.match(JSON.stringify(sent.mock.calls[2].arguments[2]), /Важное.*group -1/);
});

test('evening uses local time, re-checks access per group and never repeats a rejected event', async t => {
    const { add, flush, sent } = setup(t);
    await add(-4, clock(8), 'evening');
    await add(-5, clock(10), 'evening');
    await flush(clock(20, 59));
    assert.equal(sent.mock.callCount(), 0);
    await flush(clock(21), async e => e.id !== -4);
    const body = JSON.stringify(sent.mock.calls[0].arguments[2]);
    assert.match(body, /Вечерний обзор.*group -5/);
    assert.doesNotMatch(body, /group -4/);
    await add(-6, clock(21, 5), 'evening');
    await flush(clock(22));
    assert.equal(sent.mock.callCount(), 1);
    await flush(clock(21, 0, 15));
    assert.match(JSON.stringify(sent.mock.calls[1].arguments[2]), /group -6/);
    assert.doesNotMatch(JSON.stringify(sent.mock.calls[1].arguments[2]), /group -4/);
});

test('explicit flood limits are retried after consent, ambiguous sends are never repeated', async t => {
    const { add, flush, sent } = setup(t);
    await add(-7, clock(10), 'urgent');
    sent.mock.mockImplementationOnce(async () => { throw { error_code: 429, parameters: { retry_after: 90 } }; });
    await assert.rejects(flush(clock(10)));
    await flush(clock(10, 1));
    assert.equal(sent.mock.callCount(), 1);
    await flush(clock(10, 2));
    assert.equal(sent.mock.callCount(), 2);
    await add(-8, clock(10, 20), 'urgent');
    sent.mock.mockImplementationOnce(async () => { throw Error('connection lost'); });
    await assert.rejects(flush(clock(10, 20)), /connection lost/);
    await flush(clock(11));
    assert.equal(sent.mock.callCount(), 3);
});

test('long evening digest drains in bounded batches without pulling in later updates', async t => {
    const { add, flush, sent } = setup(t);
    for (let id = -1; id >= -5; id--) await add(id, clock(10), 'evening');
    await flush(clock(21));
    await add(-6, clock(21, 1), 'evening');
    await flush(clock(21, 14));
    assert.equal(sent.mock.callCount(), 1);
    await flush(clock(21, 15));
    assert.equal(sent.mock.callCount(), 2);
    const rest = JSON.stringify(sent.mock.calls[1].arguments[2]);
    assert.match(rest, /group -4.*group -5/);
    assert.doesNotMatch(rest, /group -6/);
});

test('authorization revoked while validating a later entry cancels the whole batch', async t => {
    const { add, sent } = setup(t);
    await add(-1, clock(10));
    await add(-2, clock(11));
    let current = true;
    await flushGroupEvents({} as any, owner, clock(12), async event => {
        if (event.id === -2) current = false;
        return current;
    }, () => current);
    assert.equal(sent.mock.callCount(), 0);
});

test('live fast path only claims urgent peers whose metadata was refreshed', async t => {
    const { add, sent, flush } = setup(t);
    await add(-4, clock(10), 'urgent');
    await add(-5, clock(10), 'urgent');
    await add(-6, clock(8), 'important');
    const live = (minute: number) => flushGroupEvents({} as any, owner, clock(10, minute),
        async () => true, () => true, new Set([-5, -6]));
    await live(0);
    assert.match(JSON.stringify(sent.mock.calls[0].arguments[2]), /group -5/);
    assert.doesNotMatch(JSON.stringify(sent.mock.calls[0].arguments[2]), /group -4/);
    await live(15);
    assert.equal(sent.mock.callCount(), 1);
    await flush(clock(10, 15));
    assert.match(JSON.stringify(sent.mock.calls[1].arguments[2]), /group -4/);
    await flush(clock(10, 30));
    assert.match(JSON.stringify(sent.mock.calls[2].arguments[2]), /group -6/);
});

test('overflow preserves urgent items and permits replay of evicted items only', async t => {
    const { add, flush, sent, data } = setup(t);
    await add(-1, clock(10), 'urgent');
    for (let i = 2; i <= 129; i++) await add(-i, clock(10), 'evening');
    const pending = () => JSON.parse([...data.values()][0]).pending.map((e: GroupEvent) => e.id);
    assert.equal(pending().length, 128);
    assert.ok(!pending().includes(-2));
    await flush(clock(10));
    assert.match(JSON.stringify(sent.mock.calls[0].arguments[2]), /group -1/);
    await add(-1, clock(11), 'urgent');
    await add(-2, clock(11), 'evening');
    assert.ok(pending().includes(-2));
    assert.ok(!pending().includes(-1));
});

test('discarded batches do not consume evening or urgent delivery windows', async t => {
    const { add, flush, sent } = setup(t);
    await add(-1, clock(20), 'evening');
    await flush(clock(21), async () => false);
    await add(-2, clock(21, 1), 'evening');
    await flush(clock(21, 1));
    assert.equal(sent.mock.callCount(), 1);
    await add(-3, clock(21, 6), 'urgent');
    await flush(clock(21, 6), async () => false);
    await add(-4, clock(21, 7), 'urgent');
    await flush(clock(21, 7));
    assert.equal(sent.mock.callCount(), 2);
    assert.match(JSON.stringify(sent.mock.calls[1].arguments[2]), /group -4/);
});

test('rate limit never requeues an already read event in a mixed batch', async t => {
    const { add, flush, sent } = setup(t);
    await add(-1, clock(10), 'urgent');
    await add(-2, clock(10), 'urgent');
    sent.mock.mockImplementationOnce(async () => { throw { error_code: 429 }; });
    await assert.rejects(flush(clock(10), async event => event.id === -2));
    await flush(clock(10, 1));
    assert.equal(sent.mock.callCount(), 2);
    const retry = JSON.stringify(sent.mock.calls[1].arguments[2]);
    assert.match(retry, /group -2/);
    assert.doesNotMatch(retry, /group -1/);
});
