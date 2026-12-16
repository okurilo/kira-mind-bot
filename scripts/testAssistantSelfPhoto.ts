import assert from "node:assert/strict";
import {
  buildAssistantSelfPhotoPromptBrief,
  type AssistantSelfPhotoPromptInput,
} from "../utils/assistantSelfPhoto";
import { postProcessPlan } from "../orchestration/planner";

const input: AssistantSelfPhotoPromptInput = {
  message: "пришли селфи, где ты сейчас",
  characterName: "Алиса",
  characterGender: "женский",
  biography: "У Алисы короткие тёмные волосы и серые глаза.",
  characterScene: "День. Читает дома у окна. На ней зелёный кардиган.",
  selfLifeContext: "Вчера закончила повесть.",
  formattedDateTime: "24 июля 2026 г., пятница, 13:00",
};
const prompt = buildAssistantSelfPhotoPromptBrief(input);

assert.match(prompt, /short dark hair|короткие тёмные волосы/iu);
assert.match(prompt, /читает дома у окна/iu);
assert.match(prompt, /зелёный кардиган/iu);
assert.match(prompt, /Вчера закончила повесть/iu);
assert.match(prompt, /Explicit details requested by the user take precedence/iu);
assert.match(prompt, /"photoReply", a short, natural reply in Russian/iu);
assert.match(prompt, /spontaneous phone selfie/iu);
assert.match(prompt, /not a generic character portrait/iu);
assert.doesNotMatch(prompt, /владелец любит|контекст пользователя/iu);

const sidePhotoPrompt = buildAssistantSelfPhotoPromptBrief({
  ...input,
  message: "покажи, как ты читаешь, со спины",
}, false);
assert.match(sidePhotoPrompt, /покажи, как ты читаешь, со спины/iu);
assert.match(sidePhotoPrompt, /side or rear view/iu);
assert.match(sidePhotoPrompt, /читает дома у окна/iu);
assert.match(sidePhotoPrompt, /supplied identity reference/iu);
assert.match(sidePhotoPrompt, /who supports the camera.*each hand/iu);
assert.match(sidePhotoPrompt, /first-person view.*entirely absent/iu);
assert.doesNotMatch(sidePhotoPrompt, /spontaneous phone selfie/iu);

const malePrompt = buildAssistantSelfPhotoPromptBrief({
  message: "сфоткайся",
  characterName: "Алекс",
  characterGender: "мужской",
  biography: "У Алекса тёмные волосы и спортивное телосложение.",
  selfLifeContext: "",
  formattedDateTime: "24 июля 2026 г., пятница, 13:00",
});
assert.match(malePrompt, /an adult man/iu);

const forcedImagePlan = postProcessPlan(
  { steps: [{ agentId: "conversation" }] },
  {
    intent: "ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ",
    confidenceLevel: "ВЫСОКИЙ",
    details: {},
  },
);
assert.deepEqual(forcedImagePlan.steps, [{ agentId: "imageGeneration" }]);

console.log("assistant self-photo checks passed");
