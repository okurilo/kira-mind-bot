export interface ImageSettings { enabled: boolean; model: string; size: string; quality: string; }
export type ReferenceSlot = 'waist' | 'full' | 'side' | 'back';
export const REFERENCE_SLOTS: readonly ReferenceSlot[];
export interface CharacterReference { data: Buffer; mime: string; sha256?: string; source?: 'default' | 'custom'; }
export const SETTING_KEY: string;
export const MODELS: string[];
export const SIZES: string[];
export const QUALITIES: string[];
export const MAX_REFERENCE_BYTES: number;
export const MAX_REFERENCE_PIXELS: number;
export const DEFAULT_REFERENCE_PATH: string;
export const IDENTITY_INSTRUCTION: string;
export function parseImageSettings(raw: unknown): ImageSettings;
export function defaultImageSettings(env?: NodeJS.ProcessEnv): ImageSettings;
export function imageConnection(env?: NodeJS.ProcessEnv): { apiKey: string; baseURL: string };
export function imageMime(data: Buffer): string;
export function readReference(runtimeDir: string, defaultFile?: string | null, slot?: ReferenceSlot): Promise<CharacterReference | null>;
export function defaultReferenceForName(name: string): string | null;
export function saveReference(runtimeDir: string, data: Buffer, slot?: ReferenceSlot): Promise<void>;
export function deleteReference(runtimeDir: string, slot?: ReferenceSlot): Promise<void>;
export function buildImageRequest(settings: ImageSettings, prompt: string, reference?: CharacterReference | null): Record<string, unknown>;
export function requestImage(input: { settings: ImageSettings; prompt: string; reference?: CharacterReference | null; fullBody?: CharacterReference | null; angleReference?: { slot: 'side' | 'back'; photo: CharacterReference }; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch }): Promise<{ data: Buffer; mime: string; usage?: unknown }>;
