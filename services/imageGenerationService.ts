import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { RUNTIME_DATA_DIR } from '../utils/runtimeData';
import { SETTING_KEY, defaultImageSettings, parseImageSettings, readReference, defaultReferenceForName, requestImage, type CharacterReference, type ImageSettings, type ReferenceSlot } from '../ai/imageGeneration';
import { config } from '../config';
import { accountPolicyFetch,withAccountImageOperation } from '../ai/accountPolicy';

let cached: ImageSettings | undefined;
let refreshedAt = 0;
export async function getImageSettings(): Promise<ImageSettings> {
    if (!AppDataSource.isInitialized) return defaultImageSettings();
    if (cached && Date.now() - refreshedAt < 5000) return cached;
    const row = await AppDataSource.getRepository(BotSettingEntity).findOneBy({ key: SETTING_KEY });
    cached = row ? parseImageSettings(row.value) : defaultImageSettings();
    refreshedAt = Date.now();
    return cached;
}

export class CharacterReferenceRequiredError extends Error {}
export type ReferenceFraming = ReferenceSlot | 'both';

export async function generateOpenAiImage(prompt: string, includesCharacter: boolean, framing: ReferenceFraming = 'both', signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    return withAccountImageOperation(`image:${randomUUID()}`, () => generateImage(prompt, includesCharacter, framing, signal));
}
async function generateImage(prompt: string, includesCharacter: boolean, framing: ReferenceFraming, signal?: AbortSignal): Promise<string> {
    const settings = await getImageSettings();
    signal?.throwIfAborted();
    let reference: CharacterReference | null = null;
    let fullBody: CharacterReference | null = null;
    if (includesCharacter) {
        if (framing !== 'full') reference = await readReference(RUNTIME_DATA_DIR);
        if (framing !== 'waist' || !reference) fullBody = await readReference(RUNTIME_DATA_DIR, null, 'full');
        if (framing === 'full' && !fullBody) reference = await readReference(RUNTIME_DATA_DIR);
        if (!reference && !fullBody) reference = await readReference(RUNTIME_DATA_DIR, defaultReferenceForName(config.characterName));
    }
    signal?.throwIfAborted();
    if (includesCharacter && !reference && !fullBody) throw new CharacterReferenceRequiredError('Добавьте эталон внешности в админке: «Личность → Внешность → Образ персонажа».');
    const fetchImpl = accountPolicyFetch<typeof fetch>('openai');
    const image = await requestImage({ settings, prompt, reference, fullBody,
        fetchImpl: signal ? (input, init) => fetchImpl(input, {
            ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }) : fetchImpl,
    }).catch(error => {
        signal?.throwIfAborted();
        throw error;
    });
    signal?.throwIfAborted();
    const directory = path.join(RUNTIME_DATA_DIR, 'image-generation', 'generated');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    // Generated photos are transient. The canonical reference is kept separately.
    for (const name of await fs.readdir(directory)) {
        signal?.throwIfAborted();
        if (!/^[a-f0-9-]{36}\.(jpg|png|webp)$/.test(name)) continue;
        const file = path.join(directory, name);
        const stat = await fs.stat(file).catch(() => undefined);
        if (stat && Date.now() - stat.mtimeMs > 24 * 60 * 60_000) await fs.unlink(file).catch(() => {});
    }
    signal?.throwIfAborted();
    const filename = path.join(directory, `${randomUUID()}.${image.mime === 'image/jpeg' ? 'jpg' : image.mime === 'image/png' ? 'png' : 'webp'}`);
    const file = await fs.open(filename, 'wx', 0o600);
    try {
        await file.writeFile(image.data, { signal }).finally(() => file.close());
        signal?.throwIfAborted();
    } catch (error) {
        await fs.unlink(filename).catch(() => {});
        signal?.throwIfAborted();
        throw error;
    }
    return filename;
}
