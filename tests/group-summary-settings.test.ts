import { preferenceSignals, preferenceBoost, deliveryKey } from '../services/groupPreferences';
import { enqueueGroupEvent } from '../services/groupDelivery';
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { BotSettingEntity } from "../entity/BotSettingEntity";
import { updateUserSettings } from '../services/userSettingsService';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppDataSource } from '../data-source';
import * as telegram from '../services/telegram';
import { cacheBackgroundFeaturePreferences } from '../services/backgroundFeatureService';
import { recordGroupFeedback, getGroupSummarySettings, listSummaryGroups, setGroupSummaryMode, toggleSummaryGroup } from '../services/groupSummarySettings';
import { defaultBackgroundFeatureEnabled } from '../ai/backgroundFeatures';

test('mode changes are atomic, selected IDs survive off, duplicate clicks and owner changes', async t => {
    const values = new Map<string,string>();
    const epochs = new Map<string, Date>();
    let tick = 0;
    let fail = false;
    const repo = {
        findBy: async () => [...values].map(([key,value]) => ({key,value,updatedAt:epochs.get(key)})),
        findOneBy: async ({key}: {key: string}) => values.has(key) ? { value: values.get(key) } : null,
        upsert: async (entries: any) => {
            if (fail) throw Error('write failed');
            const updatedAt = new Date(++tick);
            for (const {key, value} of [entries].flat()) {
                epochs.set(key, updatedAt);
                values.set(key, value);
            }
        },
    };
    t.mock.method(AppDataSource, 'getRepository', () => repo as any);
    t.mock.method(AppDataSource, 'transaction', async (f: Function) => f({ query: async () => {}, getRepository: () => repo }));
    cacheBackgroundFeaturePreferences({chatGroupTracking:true});
    const get = async (owner = 123) => {
        const {mode,ids} = await getGroupSummarySettings(owner);
        return {mode,ids};
    };
    assert.deepEqual(await get(), { mode: 'selected', ids: [] });
    await toggleSummaryGroup(123,-42,true);
    await toggleSummaryGroup(123,-42,true);
    await assert.rejects(toggleSummaryGroup(123,1,true));
    await setGroupSummaryMode(123,'all');
    assert.deepEqual(await get(), { mode: 'all', ids: [-42] });
    assert.deepEqual(await get(456), { mode: 'selected', ids: [] });
    fail = true;
    await assert.rejects(setGroupSummaryMode(123,'off'));
    assert.equal((await get()).mode, 'all');
    fail = false;
    await setGroupSummaryMode(123,'off');
    assert.deepEqual(await get(), { mode: 'off', ids: [-42] });
    await setGroupSummaryMode(123,'all');
    await updateUserSettings({background:{chatGroupTracking:false}});
    assert.equal((await get()).mode, 'off');
    await updateUserSettings({background:{chatGroupTracking:true}});
    assert.deepEqual(await get(), { mode: 'selected', ids: [-42] });
    await setGroupSummaryMode(123, 'smart');
    assert.equal((await get()).mode, 'smart');
    const feedback = (action: 'up' | 'down' | 'mute' | 'restore', token = 'first') =>
        recordGroupFeedback(123, -42, action, token);
    const beforeVote = (await getGroupSummarySettings(123)).selectionEpoch;
    await feedback('up');
    await feedback('up');
    assert.deepEqual((await getGroupSummarySettings(123)).feedback, { '-42': 1 });
    await feedback('down');
    await feedback('down', 'second');
    assert.equal((await getGroupSummarySettings(123)).selectionEpoch, beforeVote);
    await feedback('mute');
    assert.notEqual((await getGroupSummarySettings(123)).selectionEpoch, beforeVote);
    await setGroupSummaryMode(123, 'off');
    await setGroupSummaryMode(123, 'all');
    assert.deepEqual((await getGroupSummarySettings(123)).feedback, { '-42': -2 });
    assert.deepEqual((await getGroupSummarySettings(123)).excluded, [-42]);
    assert.deepEqual((await getGroupSummarySettings(456)).excluded, []);
    assert.deepEqual((await getGroupSummarySettings(456)).feedback, {});
    await feedback('restore');
    await feedback('mute');
    assert.deepEqual((await getGroupSummarySettings(123)).excluded, []);
    await feedback('mute', 'second');
    await toggleSummaryGroup(123, -42, true);
    assert.deepEqual((await getGroupSummarySettings(123)).excluded, []);
    await setGroupSummaryMode(123, 'smart');
    await updateUserSettings({background:{chatGroupTracking:true}});
    assert.equal((await get()).mode, 'selected');
    await toggleSummaryGroup(123,-42,false);
    assert.deepEqual((await get()).ids, []);
});

test('picker uses dialogue metadata, filters unsuitable chats and distinguishes duplicate titles', async t => {
    const group = (id: number, participantsCount?: number) => ({ id, title:'Друзья', isGroup:true, entity:{participantsCount} });
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        iterDialogs: () => [group(-1,999),group(-2,1000),group(-3),group(-4,3),
            {...group(-5),isChannel:true,inputEntity:{}}, {...group(-6),entity:{forum:true,participantsCount:2}},
            {...group(-7,1),isGroup:false,isChannel:true}, {...group(8,1),isUser:true}],
    } as any));
    const { groups } = await listSummaryGroups();
    assert.deepEqual(groups.map(g => g.id), [-5,-4,-1]);
    assert.equal(groups[0].unknownSize,true);
    assert.equal(defaultBackgroundFeatureEnabled('telegramCatchup'),false);
    assert.equal(defaultBackgroundFeatureEnabled('telegramTopics'),false);
});

test('PostgreSQL grants all only on a paired write and serializes concurrent selections',
    { skip: !process.env.KIRA_PLATFORM_TEST_PG_PORT }, async t => {
    const connection = { type: 'postgres' as const, host: '127.0.0.1', port: Number(process.env.KIRA_PLATFORM_TEST_PG_PORT),
        username: 'postgres', password: 'synthetic-platform-test' };
    const database = 'kira_groups_' + randomUUID().replace(/-/g, '');
    const admin = await new DataSource({ ...connection, database: 'postgres' }).initialize();
    const db = new DataSource({ ...connection, database, entities: [BotSettingEntity], synchronize: true });
    try {
        await admin.query('CREATE DATABASE "' + database + '"');
        await db.initialize();
        t.mock.method(AppDataSource, 'getRepository', db.getRepository.bind(db));
        t.mock.method(AppDataSource, 'transaction', db.transaction.bind(db));
        await setGroupSummaryMode(123, 'selected');
        await setGroupSummaryMode(123, 'all');
        assert.equal((await getGroupSummarySettings(123)).mode, 'all');
        await setGroupSummaryMode(123, 'smart');
        assert.equal((await getGroupSummarySettings(123)).mode, 'smart');
        await Promise.all(['a','b','a'].map(token => recordGroupFeedback(123,-1,'up',token)));
        assert.equal((await getGroupSummarySettings(123)).feedback?.[-1], 2);
        const signals = preferenceSignals(123, 'Шахматный турнир', '10');
        await enqueueGroupEvent(123, { id:-2, title:'Друзья', groupName:'Планы', text:'Шахматный турнир',
            reason:'Планы', priority:'important', at:Date.now(), messageId:10, signals });
        const queue = await db.getRepository(BotSettingEntity).findOneByOrFail({key:deliveryKey(123)});
        const token = JSON.parse(queue.value).seen[0].token;
        const boost = async () => preferenceBoost((await getGroupSummarySettings(123)).interests,
            preferenceSignals(123, 'Шахматный сезон', '10'));
        await recordGroupFeedback(123,-2,'up',token);
        assert.equal(await boost(), 2);
        await recordGroupFeedback(123,-2,'down',token);
        assert.equal(await boost(), -2);
        assert.equal(preferenceBoost((await getGroupSummarySettings(123)).interests, preferenceSignals(456, 'Шахматный турнир', '10')),0);
        await recordGroupFeedback(123,-2,'mute',token);
        await recordGroupFeedback(123,-2,'restore','restore');
        const restored = await db.getRepository(BotSettingEntity).findOneByOrFail({key:deliveryKey(123)});
        assert.deepEqual(JSON.parse(restored.value).pending, []);
        await Promise.all([-1,-2,-3].map(id => toggleSummaryGroup(123,id,true)));
        assert.deepEqual((await getGroupSummarySettings(123)).ids.sort(), [-1,-2,-3]);
        await updateUserSettings({background:{chatGroupTracking:false}});
        await updateUserSettings({background:{chatGroupTracking:true}});
        assert.equal((await getGroupSummarySettings(123)).mode, 'selected');
    } finally {
        if (db.isInitialized) await db.destroy();
        await admin.query('DROP DATABASE IF EXISTS "' + database + '"');
        await admin.destroy();
    }
});

test('picker orders by message time and shares only successful scans for the current client', async t => {
    let scans = 0;
    const group = (id: number, title: string) => ({ id, title, isGroup: true, entity: { participantsCount: 3 } });
    const first = { iterDialogs: () => {
        if (++scans === 1) throw Error('offline');
        return [
            { ...group(-1, 'A'), pinned: true, date: 1 },
            { ...group(-2, 'Z'), message: { date: 9 } },
            { ...group(-3, 'B'), date: 4 },
        ];
    } };
    let active: unknown = first;
    const init = t.mock.method(telegram, 'initTelegramClient', async () => active as any);
    t.mock.method(telegram, 'isCurrentTelegramClient', (client: unknown) => active === client);
    await assert.rejects(listSummaryGroups(), /unavailable/);
    const results = await Promise.all([listSummaryGroups(), listSummaryGroups()]);
    const calls = init.mock.callCount();
    for (const { groups } of [...results, await listSummaryGroups()]) {
        assert.deepEqual(groups.map(g => g.id), [-2, -3, -1]);
    }
    assert.equal(init.mock.callCount(), calls);
    assert.equal(scans, 2);
    active = { iterDialogs: () => [] };
    assert.deepEqual((await listSummaryGroups()).groups, []);
});

test('picker bounds cold initialization but keeps the result for retry', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let connect!: (client: unknown) => void;
    const client = { iterDialogs: () => [] };
    const init = t.mock.method(telegram, 'initTelegramClient', () => new Promise(resolve => { connect = resolve; }));
    t.mock.method(telegram, 'isCurrentTelegramClient', (candidate: unknown) => candidate === client);
    const pending = assert.rejects(listSummaryGroups(), /timeout/);
    t.mock.timers.tick(8_000);
    await pending;
    connect(client);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual((await listSummaryGroups()).groups, []);
    assert.equal(init.mock.callCount(), 1);
});

test('first page and repeated clicks complete while the rest of Telegram is blocked', async t => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let scans = 0;
    const group = (date: number) => ({ id: -date, date, isGroup: true, entity: { participantsCount: 3 } });
    const client = { async *iterDialogs() {
        scans++;
        yield { ...group(1), pinned: true };
        for (let date = 30; date >= 18; date--) yield group(date);
        await blocked;
        yield group(17);
    } };
    const init = t.mock.method(telegram, 'initTelegramClient', async () => client as any);
    t.mock.method(telegram, 'isCurrentTelegramClient', (candidate: unknown) => candidate === client);
    const full = listSummaryGroups();
    const first = await listSummaryGroups(0);
    assert.equal(first.complete, false);
    assert.equal(first.groups[11].id, -19);
    for (let i = 0; i < 50; i++) assert.equal(await listSummaryGroups(0), first);
    assert.equal(init.mock.callCount(), 1);
    assert.equal(scans, 1);
    release();
    const final = await full;
    assert.equal(final.complete, true);
    assert.equal(final.groups.length, 15);
    const later = Date.now() + 61_000;
    t.mock.method(Date, 'now', () => later);
    assert.equal(await listSummaryGroups(0), final);
    assert.equal(init.mock.callCount(), 2);
    await new Promise(resolve => setImmediate(resolve));
});
