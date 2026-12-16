import assert from 'node:assert/strict';
import { test } from 'node:test';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import * as completion from '../ai/chatCompletion';
import { getKiraResidence, detectKiraRelocationIntent } from '../services/kiraResidenceService';

test('a fresh residence read sees an admin move and propagates outages without using the cache', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-16T13:00:00Z') });
    const outage = new Error('Synthetic database outage');
    let unavailable = false;
    let value: string | undefined;
    const findOneBy = t.mock.fn(async ({ key }: { key: string }) => {
        assert.equal(key, 'global:KIRA_RESIDENCE');
        if (unavailable) throw outage;
        return value === undefined ? null : { value };
    });
    t.mock.method(AppDataSource, 'getRepository', (entity: unknown) => {
        assert.equal(entity, BotSettingEntity);
        return { findOneBy } as unknown as ReturnType<typeof AppDataSource.getRepository>;
    });

    const previousSetting = config.currentCity;
    const initialCity = 'Синтетический город';
    config.currentCity = initialCity;
    t.after(() => { config.currentCity = previousSetting; });
    assert.equal((await getKiraResidence()).city, initialCity);
    assert.equal((await getKiraResidence(true)).source, 'default');

    const adminMove = { city: 'Псков', previousCity: 'Тверь', movedAt: new Date().toISOString(), source: 'admin' };
    value = JSON.stringify(adminMove);
    assert.equal((await getKiraResidence()).city, initialCity);
    assert.deepEqual(await getKiraResidence(true), adminMove);

    unavailable = true;
    await assert.rejects(getKiraResidence(true), error => error === outage);
    assert.equal((await getKiraResidence()).city, initialCity);

    unavailable = false;
    assert.deepEqual(await getKiraResidence(true), adminMove);
    assert.equal(findOneBy.mock.callCount(), 5);
});

test('relocation needs positive semantic confirmation even if the request contains an imperative', async t => {
    const current = { city: 'Тверь', source: 'default' as const };
    const analyse = t.mock.method(completion, 'createJsonChatCompletionForTask', async () => { throw new Error('unavailable'); });
    await assert.rejects(detectKiraRelocationIntent('Переведи на английский: переезжай в Псков.', current), /unavailable/);
    analyse.mock.mockImplementation(async () => null);
    assert.equal(await detectKiraRelocationIntent('Ты переедешь в Псков?', current), null);
    analyse.mock.mockImplementation(async <T>() => ({ shouldRelocate: true, city: 'Псков' }) as T);
    assert.deepEqual(await detectKiraRelocationIntent('С сегодняшнего дня ты живёшь в Пскове', current), { city: 'Псков' });
});
