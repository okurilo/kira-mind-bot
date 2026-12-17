import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppDataSource } from '../data-source';
import { PersonIdentityEntity } from '../entity/PersonIdentityEntity';
import { observeGroupActivity, rankGroups } from '../services/groupRanking';

const now = Date.UTC(2026, 8, 24);
const DAY = 86_400_000;
const settings = { mode: 'smart', ids: [] } as const;
const group = (id: number) => ({
    id, isGroup: true, title: 'Группа ' + id, entity: { participantsCount: 30 }, date: now / 1000,
});

test('metadata ranks participation, mentions and feedback without relying on volume or unread counts alone', async () => {
    const dialogs = [
        { ...group(-1), message: { out: true } },
        { ...group(-2), unreadMentionsCount: 2 },
        { ...group(-3), pinned: true, unreadCount: 500 },
        { ...group(-4), pinned: true, date: (now - 50 * DAY) / 1000 },
        { ...group(-5), pinned: true, entity: { participantsCount: 1000 } },
        { ...group(-6), pinned: true, entity: { participantsCount: 5, forum: true } },
        { ...group(-7), pinned: true, isGroup: false, isChannel: true },
        { ...group(-8), pinned: true },
        { ...group(-9), pinned: true, archived: true },
        group(-10),
    ];
    const rank = (feedback = {}) => rankGroups(1, dialogs, { ...settings, ids: [], excluded: [-8], feedback }, now);
    assert.deepEqual((await rank()).map(g => g.id), [-2,-1]);
    assert.deepEqual((await rank({ '-2': -1, '-10': 2 })).map(g => g.id), [-10,-1]);
    const many = Array.from({ length: 41 }, (_, i) => ({ ...group(-1-i), pinned: true }));
    assert.equal((await rankGroups(1, many, { ...settings, ids: [] }, now)).length, 20);
});

test('local plans, known senders and rolling participation are owner-specific without storing source texts', async t => {
    const db = new Map<string,string>();
    let writes = 0;
    const wasInitialized = AppDataSource.isInitialized;
    Object.assign(AppDataSource, { isInitialized: true });
    t.after(() => { Object.assign(AppDataSource, { isInitialized: wasInitialized }); });
    t.mock.method(AppDataSource, 'getRepository', (type: unknown) => ({
        find: async ({ where }: any) => {
            assert.ok(where.profile);
            if (type === PersonIdentityEntity) return where.ownerUserId === '1' ? [{ telegramContactId: '44' }] : [];
            return where.chatId === 1 ? [{ text: 'Турнир', targetChat: { type: 'group', groupName: 'Группа -2' } }] : [];
        },
    }));
    t.mock.method(AppDataSource, 'transaction', async (work: Function) => work({
        query: async () => {},
        getRepository: () => ({
            findOneBy: async ({ key }: any) => ({ value: db.get(key) ?? '[]' }),
            upsert: async ({ key, value }: any) => { db.set(key, value); writes++; },
        }),
    }));
    const dialogs = [
        { ...group(-1), message: { senderId: '44' } },
        group(-2),
        { ...group(-3), title: 'Турнир по шашкам' },
        group(-4),
    ];
    const rank = (owner: number, when = now) => rankGroups(owner,
        dialogs.map(d => ({ ...d, date: when / 1000 })), { ...settings, ids: [] }, when);
    assert.deepEqual((await rank(1)).map(g => g.id), [-2,-1,-3]);
    const messages = [
        { isOwn: true, date: new Date(now), senderName: 'Тест', messageId: 7, text: 'Вопрос' },
        { isOwn: false, date: new Date(now), senderName: 'Ответчик', replyToMessageId: 7, text: 'Ответ' },
    ];
    await observeGroupActivity(1,-4,messages,now);
    await observeGroupActivity(1,-4,messages,now);
    assert.equal(writes, 1);
    assert.doesNotMatch([...db.values()].join(), /Ответ|Вопрос|Тест/);
    const first = (await rank(1))[0];
    assert.equal(first.id, -4);
    await observeGroupActivity(1,-4,[{ ...messages[0], date: new Date(now - 8 * DAY) }],now);
    const recurring = (await rank(1))[0];
    assert.ok(recurring.score > first.score);
    assert.match(recurring.reason, /регулярное/);
    assert.deepEqual(await rank(2), []);
    assert.ok(!(await rank(1, now + 29 * DAY)).some(g => g.id === -4));
});

test('matching more than a generic word can transfer a preference without reading any chat', async () => {
    const dialogs = [
        { ...group(-1), title: 'Шахматный клуб города' },
        { ...group(-2), title: 'Шахматный турнир города' },
        { ...group(-3), title: 'Ремонт дорог города' },
        undefined,
    ];
    const rank = (feedback = {}) => rankGroups(1, dialogs, { mode: 'selected', ids: [], feedback }, now);
    assert.deepEqual(await rank(), []);
    const ranked = await rank({ '-1': 1 });
    assert.deepEqual(ranked.map(g => g.id), [-1,-2]);
    assert.equal(ranked[1].category, 'Интересы');
});
