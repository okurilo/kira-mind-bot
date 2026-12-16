import { REFERENCE_SLOTS } from '../ai/imageGeneration';
import type { ReferenceFraming } from '../services/imageGenerationService';
import { normalizeImageDescription } from './generatedImage';

export function characterImagePlanningInstruction(characterName: string): string {
    return `Return one JSON object with "prompt" (final English scene prompt), "includesCharacter" (boolean), "referenceFraming" ("waist", "full", "side", "back" or "both", required when includesCharacter is true) and "photoReply" (required for a personal photo request).
includesCharacter is true ONLY when the assistant character ${characterName} is depicted in the resulting scene (selfie, yourself, a photo of the assistant, or the named character with other people). Merely addressing the assistant by name does not put them in the picture. Requests to exclude the character or draw unrelated subjects must be false. Interpret the actual scene semantically, including pronouns and conversation context. When present preserve the reference identity, apparent adult age, face and body proportions; never invent or redesign those traits. Describe only the scene. The service alone specifies attached identity views. Do not add the character to unrelated scenes. Do not include analysis or markdown.
For referenceFraming choose "side" when the camera shows the character in profile or from the side, and "back" when it shows the character from behind. These camera angles take precedence over crop. Choose "waist" for a close portrait or a regular selfie, "full" when the scene calls for head-to-toe framing, and "both" when accurate facial details and the full silhouette are both important in the same scene or character framing is unclear. Select references for the requested scene, never ask the image model to copy their framing.`;
}

export function parseImagePromptPlan(raw: unknown, allowMissing = false): {
    missingReferenceReply?: string;
    prompt: string;
    includesCharacter: boolean;
    referenceFraming?: ReferenceFraming;
    photoReply?: string;
} {
    if (typeof raw !== 'string') throw new Error('План изображения не получен');
    const parsed = JSON.parse(raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, ''));
    const missing = allowMissing && normalizeImageDescription(parsed?.missingReferenceReply);
    if (missing && missing.length <= 240) return { prompt: '', includesCharacter: true, missingReferenceReply: missing };
    if (!parsed || typeof parsed.prompt !== 'string' || !parsed.prompt.trim() || parsed.prompt.length > 14000 ||
        typeof parsed.includesCharacter !== 'boolean') throw new Error('Некорректный план изображения');
    const referenceFraming = parsed.referenceFraming;
    const photoReply = normalizeImageDescription(parsed.photoReply);
    return {
        prompt: parsed.prompt.trim(),
        includesCharacter: parsed.includesCharacter,
        ...([...REFERENCE_SLOTS, 'both'].includes(referenceFraming) ? { referenceFraming } : {}),
        ...(photoReply && photoReply.length <= 240 ? { photoReply } : {}),
    };
}
