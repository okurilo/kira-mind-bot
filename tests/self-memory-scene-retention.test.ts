import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { KiraSelfEvent } from '../utils/kiraSelfMemory';

test('self-memory prunes redundant old dialogue scenes under the existing event limit', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'kira-scene-retention-'));
    const filename = join(directory, 'self-memory.json');
    const previousPath = process.env.KIRA_SELF_MEMORY_PATH;
    process.env.KIRA_SELF_MEMORY_PATH = filename;
    t.after(async () => {
        if (previousPath === undefined) delete process.env.KIRA_SELF_MEMORY_PATH;
        else process.env.KIRA_SELF_MEMORY_PATH = previousPath;
        await rm(directory, { recursive: true, force: true });
    });

    const event = (id: string, date: string, source: KiraSelfEvent['source'], characterScene?: string): KiraSelfEvent =>
        ({ id, date, description: id, type: 'activity', source, characterScene });
    const old = '2026-03-13T04:00:00Z';
    const recent = '2026-03-15T11:00:00Z';
    const fixtures = [
        ...Array.from({ length: 193 }, (_, index) => event(`Память ${index}`, old, index % 2 ? 'conversation' : 'manual')),
        { ...event('Память legacy', old, 'conversation'), characterScene: 42 },
        event('Первая старая сцена', old, 'conversation', 'Читаю книгу.'),
        event('Последняя старая сцена', '2026-03-13T05:00:00Z', 'conversation', 'Кладу закладку.'),
        event('Вторая старая сцена', '2026-03-13T04:30:00Z', 'conversation', 'Записываю цитату.'),
        event('Фоновая глава', old, 'background', 'Пересаживаю базилик.'),
        event('Свежая глава', recent, 'conversation', 'Ищу кисти.'),
        event('Текущая глава', '2026-03-15T11:30:00Z', 'conversation', 'Смешиваю краску.'),
    ];
    await writeFile(filename, JSON.stringify({ events: fixtures, state: {} }));
    const { addKiraSelfEvent, evolveKiraSelfState, getRecentKiraSelfEvents } = await import('../utils/kiraSelfMemory');
    const now = new Date('2026-03-15T12:00:00Z');

    await addKiraSelfEvent({ description: 'Мою кисти.', characterScene: 'Мою кисти.', source: 'conversation' }, now);
    await evolveKiraSelfState({ event: { description: 'Фоновое событие.', source: 'background' } }, now);
    const compacted = await getRecentKiraSelfEvents(250);
    assert.equal(compacted.length, 200);
    assert.deepEqual(compacted.filter(({ characterScene }) => typeof characterScene === 'string').map(({ description }) => description), [
        'Мою кисти.', 'Текущая глава', 'Свежая глава', 'Последняя старая сцена', 'Фоновая глава',
    ]);
    assert.equal(compacted.filter(({ id }) => id.startsWith('Память ')).length, 194);

    await addKiraSelfEvent({ description: 'Кладу кисти сушиться.', source: 'manual' }, now);
    const retained = await getRecentKiraSelfEvents(250);
    assert.equal(retained.length, 200);
    assert.ok(!retained.some(({ id }) => id === 'Память 0'));
    assert.ok(retained.some(({ id }) => id === 'Память 1'));
});
