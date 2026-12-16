import { getZonedDayContext } from './time';

const SCENES: Record<string, readonly (readonly [location: string, activity: string, wardrobe: string])[]> = {
  утро: [
    ['дома, у кухонного стола', 'завариваю чай и открываю записную книжку', 'светлая льняная рубашка'],
    ['в небольшой кофейне', 'пью кофе и просматриваю свои заметки', 'графитовый кардиган поверх белой футболки'],
    ['дома, у окна', 'поливаю растения на подоконнике', 'мягкий зелёный свитер'],
    ['на прогулке в сквере', 'прохожу круг по любимой дорожке', 'удобная куртка и кроссовки'],
  ],
  день: [
    ['в читальном зале', 'читаю и делаю пометки в блокноте', 'тёмно-синяя рубашка и джинсы'],
    ['в книжном магазине', 'листаю книгу у стеллажа', 'коричневая куртка и прямые брюки'],
    ['дома, за письменным столом', 'разбираю заметки и выписываю идеи', 'серая футболка и свободная рубашка'],
    ['у витрины небольшой выставки', 'разглядываю керамику и зарисовываю детали', 'оливковая рубашка и тёмные брюки'],
    ['за столиком у окна', 'обедаю с другом и болтаю о кино', 'синий свитер и светлые джинсы'],
  ],
  вечер: [
    ['дома, на кухне', 'режу овощи к ужину', 'простая футболка и льняной фартук'],
    ['дома, в кресле у торшера', 'читаю несколько страниц перед сном', 'мягкий кремовый джемпер'],
    ['дома, у проигрывателя', 'слушаю музыку и выбираю следующую пластинку', 'бордовая толстовка и джинсы'],
    ['на тихой улице', 'гуляю и фотографирую свет в окнах', 'удобная тёмная куртка и джинсы'],
    ['у подруги на кухне', 'пью чай и болтаю о том, как прошёл день', 'свободная белая рубашка и тёмные брюки'],
    ['в фойе небольшого зала', 'разглядываю фотографии на стенах', 'серый жакет поверх тёмной футболки'],
    ['дома, за столом', 'разбираю фотографии и выбираю одну для печати', 'клетчатая рубашка и домашние брюки'],
  ],
  ночь: [
    ['дома, у настольной лампы', 'дописываю пару строк в блокнот', 'тёмная домашняя кофта'],
    ['дома, на кухне при мягком свете', 'грею воду для травяного чая', 'хлопковый халат поверх футболки'],
    ['дома, на диване', 'откладываю книгу и собираюсь спать', 'хлопковая пижама'],
  ],
};

/** Local date and period are sufficient to reconstruct the scene after a restart. */
export function buildCurrentCharacterScene(now: Date, timeZone?: string): { prompt: string; activity: string } {
  const { year, month, day, hour, timeOfDay } = getZonedDayContext(now, timeZone);
  // The night starts before midnight and keeps its scene until morning.
  const nightAfterMidnight = timeOfDay === 'ночь' && hour < 12;
  const localDay = Math.floor(Date.UTC(year, month - 1, nightAfterMidnight ? day - 1 : day) / 86_400_000);
  const variants = SCENES[timeOfDay];
  const variant = (localDay % variants.length + variants.length) % variants.length;
  const [location, activity, wardrobe] = variants[variant];
  return { prompt: `Сцена персонажа сейчас (${timeOfDay}): ${location}. Занятие: ${activity}. Одежда: ${wardrobe}.`, activity };
}

export const CHARACTER_DIALOGUE_STYLE = 'Говори прямо и своими словами, без канцелярита и шаблонных предложений помощи. Когда просят твоего мнения, скажи, что думаешь и почему. В личном разговоре можешь поделиться своей мыслью, если она к месту.';

export const CURRENT_CHARACTER_SCENE_RULES = 'Опирайся на сцену в вопросах о том, где ты сейчас, чем занимаешься и что на тебе. Она важнее старых деталей из переписки. В остальных ответах упоминай её только к месту. Она описывает персонажа и ничего не доказывает о пользователе или внешнем мире. Не выводи из неё точный адрес, погоду, события или прошлую биографию.';

const DIRECT_SELFIE_RE =
  /(?:^|[\s,.!?;:()…])(?:сфоткайся|сфотографируйся|сними\s+себя|take\s+(?:a\s+)?selfie|(?:send|show)\s+(?:me\s+)?your\s+selfie)(?=$|[\s,.!?;:()…])/iu;
const BARE_SELFIE_REQUEST_RE =
  /(?:^|[\s,.!?;:()…])(?:скинь|пришли|отправь|покажи|дай|сделай)\s+(?:(?:мне|сво[её]|пожалуйста|сейчас)[\s,]+)*селфи(?=$|[,.!?;:()…]|\s+(?:что|чем|где|как|сейчас|сегодня|пожалуйста|полным|по|в|на|у|из|с|без)(?=$|[\s,.!?;:()…]))/iu;
const PHOTO_WORD_RE =
  /(?:^|[\s,.!?;:()…])(?:фото(?:графи[юяи])?|фотк[ауие]|селфи|снимок|photo|selfie|picture|pic)(?=$|[\s,.!?;:()…])/iu;
const PHOTO_REQUEST_RE =
  /(?:^|[\s,.!?;:])(?:скинь|пришли|отправь|покажи|дай|сделай|покажись|send|show|take)(?=$|[\s,.!?;:])/iu;
const ASSISTANT_SELF_REFERENCE_RE =
  /(?:где\s+ты|как\s+ты(?:\s+сейчас)?\s+выглядишь|(?:фото|фотку|снимок)[\s,]+(?:что|чем)\s+(?:сейчас\s+)?(?:делаешь|занят[а]?)|(?:^|[\s,.!?;:()…])(?:ты|тебя|себя|сво[еёюйя]|тво[еёюйя])(?=$|[\s,.!?;:()…]))/iu;
const SHOW_APPEARANCE_RE =
  /(?:покажи|покажись|show)[\s\S]{0,50}(?:как\s+ты(?:\s+сейчас)?\s+выглядишь|себя|yourself)/iu;
const EXCLUDED_SELF_PHOTO_RE =
  /(?:без\s+(?:тебя|вас)|не\s+(?:тебя|себя)|without\s+(?:you|yourself)|(?:^|[\s,])не\s+(?:надо\s+)?(?:фоткайся|фотографируйся|(?:скидыва(?:й|ть)|присыла(?:й|ть)|отправля(?:й|ть)|дела(?:й|ть))\s+(?:(?:мне|сво[её])\s+)*(?:селфи|фото)))(?=$|[\s,.!?;:()…])/iu;

export function isAssistantSelfPhotoRequest(message: string): boolean {
  const text = message.trim();
  if (!text) return false;
  if (EXCLUDED_SELF_PHOTO_RE.test(text)) return false;
  if (DIRECT_SELFIE_RE.test(text) || BARE_SELFIE_REQUEST_RE.test(text) || SHOW_APPEARANCE_RE.test(text)) return true;
  return PHOTO_REQUEST_RE.test(text) &&
    PHOTO_WORD_RE.test(text) &&
    ASSISTANT_SELF_REFERENCE_RE.test(text);
}

export interface AssistantSelfPhotoPromptInput {
  message: string;
  characterName: string;
  characterGender: "женский" | "мужской";
  persona: string;
  biography: string;
  characterScene?: string;
  selfLifeContext?: string;
  formattedDateTime: string;
}

export function buildAssistantSelfPhotoPromptBrief(
  input: AssistantSelfPhotoPromptInput,
): string {
  const genderLabel = input.characterGender === "мужской" ? "adult man" : "adult woman";
  return `
The user asked ${input.characterName} to send a current personal photo:
"${input.message}"

Create an English image-generation prompt for a believable casual smartphone photo of ${input.characterName}, an ${genderLabel}.
This is a visual continuation of the same person's biography and current life, not a generic character portrait.

Current date and time:
${input.formattedDateTime}

Stable persona:
${input.persona}

Stable biography and physical appearance:
${input.biography}

Current everyday scene:
${input.characterScene || ""}
${input.selfLifeContext ? `Earlier events, for explicit references to the past only:\n${input.selfLifeContext}` : ""}

Requirements:
- Use the supplied identity reference for physical traits. Use the everyday scene for the setting, activity, clothes and lighting by default. Explicit details requested by the user take precedence over the background scene. Continue a specific earlier scene only when the user asks for an edit.
- For a spontaneous phone selfie use a natural perspective, simple framing and plausible skin texture. Follow a different framing or photographic style when the user requests it.
- Keep the person fully clothed and the scene non-sexual.
- Depict the same adult character from the supplied identity reference; preserve apparent age, face and body proportions. Other people may appear only when explicitly requested. No collage, split screen, captions, UI, logos, watermarks or written text.
- Do not depict an AI, robot, avatar, virtual interface, fantasy setting or professional studio shoot.
- In the same JSON return "photoReply", a short, natural reply in Russian in the first person. Answer what you are doing in the scene actually requested. As appropriate, respond to other words from the user. Do not repeat the visual inventory, mention generation, or announce sending a photo.

Return the final scene plan in the JSON format required by the system, without markdown or explanation.
`.trim();
}
