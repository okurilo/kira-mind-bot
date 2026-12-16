import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { RUNTIME_DATA_DIR } from '../utils/runtimeData';
import { SETTING_KEY, defaultImageSettings, parseImageSettings, readReference, defaultReferenceForName, requestImage, type CharacterReference, type ImageSettings, type ReferenceSlot } from '../ai/imageGeneration';
import { getZonedDateKey } from '../utils/time';
import { photoPreview } from './photoPreview';
import { config } from '../config';
import { accountPolicyFetch,withAccountImageOperation } from '../ai/accountPolicy';

let cached: ImageSettings | undefined;
let refreshedAt = 0;
export async function getImageSettings(): Promise<ImageSettings> {
    if (!AppDataSource.isInitialized) return defaultImageSettings();
    if (cached && Date.now() - refreshedAt < 5000) return cached;
    let timer: NodeJS.Timeout | undefined;
    const row = await Promise.race([
        AppDataSource.getRepository(BotSettingEntity).findOneBy({ key: SETTING_KEY }),
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Image settings timeout')), 3000);
        }),
    ]).finally(() => clearTimeout(timer));
    cached = row ? parseImageSettings(row.value) : defaultImageSettings();
    refreshedAt = Date.now();
    return cached;
}

export class CharacterReferenceRequiredError extends Error {}
export type ReferenceFraming = ReferenceSlot | 'both';

export async function loadPhotoReferences(signal?: AbortSignal) {
    let damaged = false;
    const load = async (slot: ReferenceSlot, fallback: string | null = null) => {
        signal?.throwIfAborted();
        try {
            const photo = await readReference(RUNTIME_DATA_DIR, fallback, slot);
            if (photo) await photoPreview(photo.data, signal);
            return photo;
        } catch (error) {
            signal?.throwIfAborted();
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
            damaged = true;
            return null;
        }
    };
    let [waist, full] = await Promise.all([load('waist'), load('full')]);
    const fallback = defaultReferenceForName(config.characterName);
    if (!waist && !full && !damaged && fallback) waist = await load('waist', fallback);
    return { waist, full, damaged };
}
type PhotoReferences = Awaited<ReturnType<typeof loadPhotoReferences>>;

export function referenceNotice(damaged: boolean) {
    return damaged
        ? 'Образцы внешности не читаются. Замени их в настройках ассистента → Личность → Внешность.'
        : 'В настройках ассистента нет образца внешности. Добавь его в разделе «Личность → Внешность».';
}

export async function generateOpenAiImage(prompt: string, includesCharacter: boolean, framing: ReferenceFraming = 'both',
    signal?: AbortSignal, snapshot?: PhotoReferences, plannedSettings?: ImageSettings, retryDay?: string): Promise<string> {
    signal?.throwIfAborted();
    const settings = plannedSettings ?? await getImageSettings();
    const photos = includesCharacter ? snapshot ?? await loadPhotoReferences(signal) : undefined;
    signal?.throwIfAborted();
    const reference = framing === 'full' && photos?.full ? null : photos?.waist;
    const fullBody = framing === 'waist' && reference ? null : photos?.full;
    if (includesCharacter && !reference && !fullBody) throw new CharacterReferenceRequiredError(referenceNotice(!!photos?.damaged));
    return withAccountImageOperation(`image:${randomUUID()}`, () => generateImage(prompt, settings, reference, fullBody, signal, retryDay));
}
async function generateImage(prompt: string, settings: ImageSettings, reference?: CharacterReference | null,
    fullBody?: CharacterReference | null, signal?: AbortSignal, retryDay?: string): Promise<string> {
    signal?.throwIfAborted();
    const fetchImpl = accountPolicyFetch<typeof fetch>('openai', (input, init) => {
        signal?.throwIfAborted();
        if (retryDay && retryDay !== getZonedDateKey(new Date())) throw new Error('Photo retry expired');
        return fetch(input, init);
    });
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
