import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { TestContext } from "node:test";
import type { KiraResidence } from "../utils/kiraResidence";
import { withAiExecutionScope } from "../ai/executionScope";

process.env.USER_TIMEZONE = "Europe/Moscow";
process.env.KIRA_INNER_DEVELOPMENT_INTERVAL_MS = "10800000";
process.env.KIRA_RUNTIME_DATA_DIR = tmpdir();

const firstScene = "Я разбираю старые открытки у себя на кухне, в сером свитере. Мне хочется зарисовать одну из них, а потом, возможно, достану акварель.";
const nextScene = "Я у кухонного окна, всё ещё в сером свитере, рисую открытку акварелью. Мне нравится, как бумага впитывает краску, и я хочу попробовать ещё один оттенок.";
const start = new Date("2026-03-15T12:15:00Z");
const openMemory = () => require("../utils/kiraSelfMemory") as typeof import("../utils/kiraSelfMemory");
const openScheduler = () => require("../services/kiraLifeScheduler") as typeof import("../services/kiraLifeScheduler");

function reloadMemory() {
  delete require.cache[require.resolve("../utils/kiraSelfMemory")];
  delete require.cache[require.resolve("../services/kiraLifeScheduler")];
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "character-life-"));
  const file = join(dir, "self-memory.json");
  process.env.KIRA_SELF_MEMORY_PATH = file;
  reloadMemory();
  t.after(async () => {
    reloadMemory();
    delete process.env.KIRA_SELF_MEMORY_PATH;
    await rm(dir, { recursive: true, force: true });
  });
  const residence = t.mock.method(require("../services/kiraResidenceService"), "getKiraResidence",
    async (): Promise<KiraResidence> => ({ city: "Тверь", source: "default" }));
  const web = t.mock.method(require("../agents/webSearchAgent"), "performWebSearch", async () => assert.fail("Unexpected web search"));
  return { dir, file, residence, web, ...openMemory(), ...openScheduler() };
}

function mockModel(t: TestContext, respond: (prompt: string) => unknown | Promise<unknown>) {
  return t.mock.method(require("../ai/chatCompletion"), "createChatCompletionForTask", async (_task: unknown, request: { messages: { content: string }[] }) => ({
    choices: [{ message: { content: JSON.stringify(await respond(request.messages[1].content)) } }],
  }));
}

test("the scene survives restart and advances with elapsed local time", async (t) => {
  const { dir, file, web, addKiraSelfEvent, getCurrentCharacterScene } = await setup(t);
  const prompts: string[] = [];
  mockModel(t, (prompt) => {
    prompts.push(prompt);
    return { characterScene: prompts.length === 1 ? firstScene : nextScene, biographyPatch: { origin: "Синтетическая биографическая подмена." } };
  });
  assert.equal(await getCurrentCharacterScene(start, false), undefined);
  assert.deepEqual(await readdir(dir), []);
  await addKiraSelfEvent({ description: "Вспоминаю прогулку.", source: "background" }, start);
  assert.equal(await getCurrentCharacterScene(start, false), undefined);
  assert.equal(prompts.length, 0);
  const { state: { biography } } = JSON.parse(await readFile(file, "utf8"));

  assert.equal(await getCurrentCharacterScene(start, true), firstScene);
  const persisted = await readFile(file, "utf8");
  reloadMemory();
  const restarted = openScheduler();
  const atInterval = start.getTime() + 30 * 60 * 1000;
  assert.equal(await restarted.getCurrentCharacterScene(new Date(atInterval - 1), true), firstScene);
  assert.equal(await readFile(file, "utf8"), persisted);
  assert.equal(await restarted.getCurrentCharacterScene(new Date(atInterval), false), undefined);
  assert.equal(await restarted.getCurrentCharacterScene(new Date(atInterval), true), nextScene);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /15:15/u);
  assert.match(prompts[1], /15:45/u);
  assert.match(prompts[1], /Тверь/u);
  assert.ok(prompts[1].includes(firstScene));
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).state.biography, biography);
  assert.equal(web.mock.callCount(), 0);
});

test("after several hours a new chapter can describe a different activity", async t => {
  const { getCharacterDay, addKiraSelfEvent } = await setup(t);
  const now = new Date(start.getTime() + 188 * 60 * 1000);
  t.mock.timers.enable({ apis: ["Date"], now });
  await addKiraSelfEvent({ description: firstScene, characterScene: firstScene }, start);
  const differentActivity = "Я пересаживаю базилик на балконе и присматриваюсь к свежим листьям.";
  const prompts: string[] = [];
  mockModel(t, prompt => {
    prompts.push(prompt);
    return { characterScene: differentActivity };
  });
  const day = await getCharacterDay(now);
  assert.match(prompts[0], /С начала последней главы прошло 188 мин/u);
  assert.match(prompts[0], /выбери другое занятие/iu);
  assert.ok(prompts[0].includes(firstScene));
  assert.equal(day.scene?.characterScene, differentActivity);
  assert.deepEqual(day.chapters.map(({ characterScene }) => characterScene), [firstScene, differentActivity]);
  assert.equal((await getCharacterDay(new Date(now.getTime() + 10 * 60 * 1000))).scene?.characterScene, differentActivity);
  assert.equal(prompts.length, 1);
});

test("overlapping turns before and at the expiry boundary publish one new chapter", async t => {
  const { getCharacterDay, getCurrentCharacterScene, addKiraSelfEvent, getRecentKiraSelfEvents } = await setup(t);
  const boundary = new Date(start.getTime() + 30 * 60_000);
  t.mock.timers.enable({ apis: ["Date"], now: boundary });
  await addKiraSelfEvent({ description: firstScene, characterScene: firstScene }, start);
  const model = mockModel(t, () => ({ characterScene: nextScene }));
  const [before, expired, photo] = await Promise.all([
    getCharacterDay(new Date(boundary.getTime() - 1)),
    getCharacterDay(boundary),
    getCurrentCharacterScene(boundary, true),
  ]);
  assert.ok(before.scene?.characterScene === firstScene || before.scene?.characterScene === nextScene);
  assert.equal(expired.scene?.characterScene, nextScene);
  assert.equal(photo, nextScene);
  assert.equal(model.mock.callCount(), 1);
  assert.equal((await getRecentKiraSelfEvents(10, true)).length, 2);
});

test("a normalized repeat leaves no new scene and does not retry within the turn", async t => {
  const { getCharacterDay, addKiraSelfEvent, getRecentKiraSelfEvents } = await setup(t);
  const now = new Date(start.getTime() + 31 * 60_000);
  t.mock.timers.enable({ apis: ["Date"], now });
  await addKiraSelfEvent({ description: firstScene, characterScene: firstScene }, start);
  const model = mockModel(t, () => ({ characterScene: `  ${firstScene.toUpperCase().replace(/ /g, "   ")}  ` }));
  const day = await getCharacterDay(now);
  assert.equal(day.scene, undefined);
  assert.deepEqual(day.chapters.map(({ characterScene }) => characterScene), [firstScene]);
  assert.deepEqual((await getRecentKiraSelfEvents()).map(({ characterScene }) => characterScene), [firstScene]);
  assert.equal(model.mock.callCount(), 1);
});

test("the fifth most recent chapter cannot be recycled as a fresh moment", async t => {
  const { getCharacterDay, addKiraSelfEvent, getRecentKiraSelfEvents } = await setup(t);
  const now = new Date(start.getTime() + 150 * 60_000);
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const [index, characterScene] of [firstScene, "Клею конверт.", "Иду на почту.", "Гуляю.", "Обедаю."].entries()) {
    await addKiraSelfEvent({ description: characterScene, characterScene }, new Date(start.getTime() + index * 30 * 60_000));
  }
  mockModel(t, () => ({ characterScene: firstScene }));
  assert.equal((await getCharacterDay(now)).scene, undefined);
  assert.equal((await getRecentKiraSelfEvents(10, true)).length, 5);
});

test("regular chapter updates still prompt a change after two hours of similar activities", async t => {
  const { getCharacterDay, addKiraSelfEvent } = await setup(t);
  const now = new Date(start.getTime() + 124 * 60_000);
  t.mock.timers.enable({ apis: ["Date"], now });
  const similarScenes = ["красный", "синий", "зелёный", "жёлтый"].map(color =>
    `Рисую открытку акварелью у кухонного окна. Пробую ${color} оттенок.`);
  for (const [index, characterScene] of similarScenes.entries()) {
    await addKiraSelfEvent({ description: characterScene, characterScene }, new Date(start.getTime() + index * 31 * 60_000));
  }
  const prompts: string[] = [];
  const newActivity = "Поливаю травы на балконе. Базилик уже выпустил два листа.";
  mockModel(t, prompt => {
    prompts.push(prompt);
    return { characterScene: newActivity };
  });
  const day = await getCharacterDay(now);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /С начала последней главы прошло 31 мин/u);
  assert.match(prompts[0], /выбери другое занятие/iu);
  for (const scene of similarScenes) assert.ok(prompts[0].includes(scene));
  assert.equal(day.scene?.characterScene, newActivity);
});

test("the scene stays fresh at local midnight and its next chapter uses the new date", async (t) => {
  const { getCurrentCharacterScene } = await setup(t);
  const prompts: string[] = [];
  mockModel(t, (prompt) => {
    prompts.push(prompt);
    return { characterScene: prompts.length === 1 ? firstScene : nextScene };
  });
  assert.equal(await getCurrentCharacterScene(new Date("2026-03-15T20:55:00Z"), true), firstScene);
  assert.equal(await getCurrentCharacterScene(new Date("2026-03-15T21:05:00Z"), true), firstScene);
  assert.equal(await getCurrentCharacterScene(new Date("2026-03-15T23:55:00Z"), true), nextScene);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /16 марта .+02:55/u);
  assert.match(prompts[1], /15 марта .+23:55/u);
});

test("simultaneous personal requests share one write while other memory writes can proceed", { timeout: 5000 }, async (t) => {
  const { addKiraSelfEvent, getRecentKiraSelfEvents, getCurrentCharacterScene, getCharacterDay } = await setup(t);
  const laterStart = new Date(start.getTime() + 1_000);
  t.mock.timers.enable({ apis: ["Date"], now: laterStart });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let resolveModel!: (value: unknown) => void;
  const response = new Promise<unknown>((resolve) => { resolveModel = resolve; });
  const model = mockModel(t, () => {
    markStarted();
    return response;
  });
  const dialogue = getCharacterDay(laterStart);
  const selfie = getCurrentCharacterScene(start, true);
  await started;
  try {
    await addKiraSelfEvent({ description: "Независимая запись.", source: "manual" }, start);
    assert.equal(await getCurrentCharacterScene(start, false), undefined);
  } finally {
    resolveModel({ characterScene: firstScene });
  }
  const [day, photo] = await Promise.all([dialogue, selfie]);
  assert.equal(day.scene?.characterScene, firstScene);
  assert.equal(photo, firstScene);
  assert.equal(await getCurrentCharacterScene(start, true), firstScene);
  assert.equal(model.mock.callCount(), 1);
  assert.equal((await getRecentKiraSelfEvents()).length, 2);
});

test("a move invalidates a still-fresh chapter and anchors the next one in the new city", async (t) => {
  const { getCurrentCharacterScene, getRecentKiraSelfEvents, residence } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const relocatedScene = "Распаковываю коробки в новой квартире в Пскове. Примеряю, куда поставить лампу.";
  const prompts: string[] = [];
  mockModel(t, prompt => {
    prompts.push(prompt);
    return { characterScene: prompts.length === 1 ? firstScene : relocatedScene };
  });
  assert.equal(await getCurrentCharacterScene(start, true), firstScene);
  const movedAt = new Date(start.getTime() + 2_000);
  t.mock.timers.setTime(movedAt.getTime());
  residence.mock.mockImplementation(async () => ({ city: "Псков", previousCity: "Тверь", movedAt: movedAt.toISOString(), source: "admin" }));
  assert.equal(await getCurrentCharacterScene(movedAt, false), undefined);
  assert.equal(await getCurrentCharacterScene(start, true), relocatedScene);
  assert.equal(await getCurrentCharacterScene(movedAt, false), relocatedScene);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Текущее место жизни: Псков/u);
  assert.ok(!prompts[1].includes(firstScene));
  assert.deepEqual((await getRecentKiraSelfEvents(2, true)).map(event => [event.date, event.characterScene]), [
    [movedAt.toISOString(), relocatedScene], [start.toISOString(), firstScene],
  ]);
});

test("a move during generation leaves no old-city chapter available or persisted", async t => {
  const { getCharacterDay, getRecentKiraSelfEvents, residence } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const model = mockModel(t, prompt => {
    if (prompt.includes("Текущее место жизни: Тверь")) {
      residence.mock.mockImplementation(async () => ({ city: "Псков", movedAt: start.toISOString(), source: "admin" }));
      return { characterScene: firstScene };
    }
    return { characterScene: nextScene };
  });
  assert.deepEqual(await getCharacterDay(start), { city: "Псков", scene: undefined, chapters: [], partial: false });
  assert.deepEqual(await getRecentKiraSelfEvents(), []);
  const recovered = await getCharacterDay(start);
  assert.equal(recovered.scene?.characterScene, nextScene);
  assert.deepEqual(recovered.chapters, [recovered.scene]);
  assert.equal(model.mock.callCount(), 2);
});

test("a move between the freshness check and snapshot removes the previously fresh episode", async t => {
  const { getCharacterDay, addKiraSelfEvent, residence } = await setup(t);
  const movedAt = new Date(start.getTime() + 1_000);
  t.mock.timers.enable({ apis: ["Date"], now: movedAt });
  await addKiraSelfEvent({ description: firstScene, characterScene: firstScene }, start);
  residence.mock.mockImplementationOnce(async () => ({ city: "Тверь", source: "default" }));
  residence.mock.mockImplementation(async () => ({ city: "Псков", movedAt: movedAt.toISOString(), source: "admin" }));
  const model = mockModel(t, () => assert.fail("A valid fresh episode was observed before the move"));
  assert.deepEqual(await getCharacterDay(movedAt), { city: "Псков", scene: undefined, chapters: [], partial: false });
  assert.equal(model.mock.callCount(), 0);
});

test("the day filters before its limit, keeps the start and end, and shows partial coverage", async t => {
  const { addKiraSelfEvent, getCharacterDay } = await setup(t);
  const startOfDay = Date.parse("2026-03-15T21:00:00Z");
  const hour = 60 * 60 * 1000;
  for (let index = -1; index < 12; index++) {
    const characterScene = `Синтетическая глава ${index}`;
    await addKiraSelfEvent({ description: characterScene, characterScene }, new Date(startOfDay + index * hour));
  }
  const now = new Date(startOfDay + 10 * hour);
  t.mock.timers.enable({ apis: ["Date"], now });
  const model = mockModel(t, () => assert.fail("A valid fresh episode is already stored"));
  const day = await getCharacterDay(now);
  assert.equal(day.partial, true);
  assert.equal(day.scene?.characterScene, "Синтетическая глава 10");
  assert.deepEqual(day.chapters.map(({ characterScene }) => characterScene),
    [0, 4, 5, 6, 7, 8, 9, 10].map(index => `Синтетическая глава ${index}`));
  assert.equal(model.mock.callCount(), 0);
});

test("scene generation uses earlier records even when newer timestamps are in the future", async t => {
  const { getCharacterDay, addKiraSelfEvent } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  await addKiraSelfEvent({ description: "Подклеиваю старый альбом.", characterScene: "Сижу с альбомом у окна." },
    new Date(start.getTime() - 4 * 60 * 60 * 1000));
  for (let index = 1; index <= 10; index++) {
    await addKiraSelfEvent({ description: `Будущее описание ${index}`, characterScene: `Будущая глава ${index}` },
      new Date(start.getTime() + index * 1000));
  }
  const model = mockModel(t, prompt => {
    assert.match(prompt, /Последние события:[^\n]*Подклеиваю старый альбом/u);
    assert.match(prompt, /Предыдущие главы,[^\n]*Сижу с альбомом у окна/u);
    assert.doesNotMatch(prompt, /Будущее описание|Будущая глава/u);
    return { characterScene: firstScene };
  });
  assert.equal((await getCharacterDay(start)).scene?.characterScene, firstScene);
  assert.equal(model.mock.callCount(), 1);
});

test("abort after scene inference prevents publishing the generated episode", async t => {
  const { getCharacterDay, getRecentKiraSelfEvents } = await setup(t);
  const controller = new AbortController();
  const model = mockModel(t, () => {
    controller.abort();
    return { characterScene: firstScene };
  });
  await assert.rejects(withAiExecutionScope({
    signal: controller.signal, assertActive: () => controller.signal.throwIfAborted(), onRequest: () => {},
  }, () => getCharacterDay(start)), { name: "AbortError" });
  assert.deepEqual(await getRecentKiraSelfEvents(), []);
  assert.equal(model.mock.callCount(), 1);
});

test("active subscribers share one replacement after the initiating turn is cancelled", async t => {
  const { getCharacterDay, getRecentKiraSelfEvents } = await setup(t);
  const controller = new AbortController();
  const model = mockModel(t, () => {
    if (controller.signal.aborted) return { characterScene: nextScene };
    controller.abort();
    return { characterScene: firstScene };
  });
  const first = withAiExecutionScope({
    signal: controller.signal, assertActive: () => controller.signal.throwIfAborted(), onRequest: () => {},
  }, () => getCharacterDay(start));
  const [, a, b] = await Promise.all([assert.rejects(first, { name: "AbortError" }), getCharacterDay(start), getCharacterDay(start)]);
  assert.equal(a.scene?.characterScene, nextScene);
  assert.deepEqual(a, b);
  assert.equal(model.mock.callCount(), 2);
  assert.equal((await getRecentKiraSelfEvents()).length, 1);
});

test("failed persistence leaves no visible scene and a new request can retry", async (t) => {
  const { dir, getRecentKiraSelfEvents, getCurrentCharacterScene } = await setup(t);
  mockModel(t, () => ({ characterScene: firstScene }));
  const rename = t.mock.method(require("fs/promises"), "rename", async () => { throw new Error("Synthetic write failure"); });
  assert.equal(await getCurrentCharacterScene(start, true), undefined);
  assert.equal(await getCurrentCharacterScene(start, false), undefined);
  assert.deepEqual(await getRecentKiraSelfEvents(), []);
  assert.deepEqual(await readdir(dir), []);
  rename.mock.restore();
  assert.equal(await getCurrentCharacterScene(start, true), firstScene);
});

test("malformed output and provider failure create no scene, account and safety refusals propagate", async (t) => {
  const { getCurrentCharacterScene, getCharacterDay, getRecentKiraSelfEvents } = await setup(t);
  const { ApiError } = require("../api/contracts");
  const { AiContentSafetyError } = require("../ai/contentSafety");
  const policyError = new ApiError(403, "consent_required", "Synthetic account refusal");
  const safetyError = new AiContentSafetyError();
  const replies = [{ characterScene: 17 }, { characterScene: "Ты обещал заплатить." }, new Error("Synthetic provider error"),
    policyError, safetyError, policyError, safetyError];
  mockModel(t, () => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  for (let count = 0; count < 3; count++) assert.equal(await getCurrentCharacterScene(start, true), undefined);
  await assert.rejects(getCurrentCharacterScene(start, true), (error) => error === policyError);
  await assert.rejects(getCurrentCharacterScene(start, true), (error) => error === safetyError);
  await assert.rejects(getCharacterDay(start), (error) => error === policyError);
  await assert.rejects(getCharacterDay(start), (error) => error === safetyError);
  assert.deepEqual(await getRecentKiraSelfEvents(), []);
});

function prepareInnerCycle(t: TestContext, startKiraLifeScheduler: ReturnType<typeof openScheduler>["startKiraLifeScheduler"]) {
  t.mock.method(require("../services/backgroundFeatureService"), "isBackgroundFeatureEnabled", async () => true);
  const settings = require("../services/botSettingsService");
  t.mock.method(settings, "getSetting", async () => "0");
  let markSaved!: () => void;
  const saved = new Promise<void>((resolve) => { markSaved = resolve; });
  t.mock.method(settings, "setSetting", async () => { markSaved(); });
  const timers = new Map<number, () => void>();
  const timeout = t.mock.method(global, "setTimeout", ((run: () => void, delay: number) => timers.set(delay, run)) as any);
  const interval = t.mock.method(global, "setInterval", (() => undefined) as any);
  startKiraLifeScheduler({} as any);
  timeout.mock.restore();
  interval.mock.restore();
  return { run: timers.get(60_000)!, saved };
}

test("the inner background cycle keeps the previous freshness interval", { timeout: 5000 }, async t => {
  const { getCurrentCharacterScene, getRecentKiraSelfEvents, addKiraSelfEvent, startKiraLifeScheduler } = await setup(t);
  const now = new Date(start.getTime() + 31 * 60_000);
  t.mock.timers.enable({ apis: ["Date"], now });
  await addKiraSelfEvent({ description: firstScene, characterScene: firstScene }, start);
  const model = mockModel(t, () => ({ description: "Закончила зарисовку.", characterScene: nextScene }));
  const cycle = prepareInnerCycle(t, startKiraLifeScheduler);
  cycle.run();
  await cycle.saved;
  assert.equal(model.mock.callCount(), 1);
  assert.deepEqual((await getRecentKiraSelfEvents(10, true)).map(({ characterScene }) => characterScene), [firstScene]);
  assert.equal(await getCurrentCharacterScene(now, false), undefined);
});

test("the inner background cycle shares its scene and survives cancellation of a waiting turn", { timeout: 5000 }, async (t) => {
  const { getCharacterDay, getCurrentCharacterScene, getRecentKiraSelfEvents, startKiraLifeScheduler, web } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const cycle = prepareInnerCycle(t, startKiraLifeScheduler);

  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let resolveModel!: (value: unknown) => void;
  const response = new Promise<unknown>((resolve) => { resolveModel = resolve; });
  const model = mockModel(t, (prompt) => {
    assert.match(prompt, /приватный внутренний цикл/u);
    assert.equal(require("../ai/accountPolicy").currentAccountAiOperation()?.background, true);
    markStarted();
    return response;
  });
  cycle.run();
  await started;
  const dialogue = getCurrentCharacterScene(new Date(start.getTime() - 1_000), true);
  const controller = new AbortController();
  const cancelled = withAiExecutionScope({
    signal: controller.signal, assertActive: () => controller.signal.throwIfAborted(), onRequest: () => {},
  }, () => getCharacterDay(start));
  controller.abort();
  resolveModel({ characterScene: firstScene });

  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(await dialogue, firstScene);
  await cycle.saved;
  assert.equal(model.mock.callCount(), 1);
  assert.deepEqual((await getRecentKiraSelfEvents()).map(({ description, source }) => ({ description, source })), [
    { description: firstScene, source: "background" },
  ]);
  assert.equal(web.mock.callCount(), 0);
});

test("the private conversation and a later selfie use one persisted chapter", async t => {
  const { dir, file, addKiraSelfEvent, residence } = await setup(t);
  const evening = new Date("2026-03-15T20:55:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: evening });
  const earlierChapters = [
    { date: "2026-03-14T20:15:00Z", scene: "Складываю бумажные фигурки на подоконник." },
    { date: "2026-03-15T07:15:00Z", scene: "Убираю блокноты в чемодан перед переездом." },
    { date: "2026-03-15T09:15:00Z", scene: "Подклеиваю корешок альбома. Потом, возможно, подберу рамку." },
    { date: "2026-03-15T12:15:00Z", scene: "Рисую узор на бумажной закладке." },
  ];
  residence.mock.mockImplementation(async () => ({ city: "Тверь", previousCity: "Псков", movedAt: "2026-03-15T08:00:00Z", source: "admin" }));
  for (const { date, scene } of earlierChapters) {
    await addKiraSelfEvent({ description: "Дневная запись.", characterScene: scene }, new Date(date));
  }
  const { config } = require("../config");
  const ctx = { chat: { id: 8, type: "private" }, from: { id: config.allowedUserId }, session: { messageHistory: [] } };
  t.mock.method(require("../services/groupChatFeatureSettings"), "isGroupChatContextEnabled", async () => false);
  const evolve = t.mock.method(require("../services/kiraSelfEvolutionService"), "maybeEvolveKiraSelfFromConversation", async () => false);
  const images = require("../services/imageGenerationService");
  t.mock.method(images, "getImageSettings", async () => ({ enabled: true }));
  const refs = { waist: { data: Buffer.from("synthetic reference"), mime: "image/png" }, full: null, damaged: false };
  t.mock.method(images, "loadPhotoReferences", async () => refs);
  const generate = t.mock.method(images, "generateOpenAiImage", async () => join(dir, "synthetic-no-vision.png"));
  const prompts: string[] = [];
  const responses = [
    JSON.stringify({ characterScene: firstScene }),
    "Перебираю открытки на кухне.",
    JSON.stringify({ prompt: "Selfie with postcards", includesCharacter: true, photoReply: "Смотри, какую открытку нашла!" }),
    "Перебираю открытки на кухне.",
    "invalid JSON",
    "Читала книгу о реставрации бумаги.",
    JSON.stringify({ characterScene: nextScene }),
    "Рисую открытку акварелью.",
    JSON.stringify({ prompt: "Selfie with watercolors", includesCharacter: true, photoReply: "Вот мои краски!" }),
  ];
  t.mock.method(require("../ai/chatCompletion"), "createChatCompletionForTask", async (_task: string, request: any) => {
    prompts.push(request.messages[1].content);
    const content = responses.shift();
    return { choices: [{ message: { content } }] };
  });
  const { conversationAgent } = require("../agents/conversationAgent");
  const { imageGenerationAgent } = require("../agents/imageGenerationAgent");
  const moment = { intent: "РАЗГОВОР", confidenceLevel: "ВЫСОКИЙ", details: { characterMoment: "talk", memoryNeed: "none" } } as const;
  const memoryContext = { domain: "personal", context: "Чужая повестка.", allowSideEffects: false };
  const reply = await conversationAgent(ctx, "Как прошёл твой день?", false, "", [], moment, memoryContext);
  assert.equal(reply.responseText, "Перебираю открытки на кухне.");
  assert.equal(reply.characterMomentGrounded, true);
  const selfie = await imageGenerationAgent("Пришли селфи", false, "", [], "", ctx, "selfie");
  assert.equal(selfie.imageGenerated, true);
  assert.equal(selfie.responseText, "Смотри, какую открытку нашла!");
  assert.equal(generate.mock.callCount(), 1);
  assert.equal(generate.mock.calls[0].arguments[4], refs);
  assert.equal(prompts.length, 3);
  assert.match(prompts[0], /самостоятельное занятие вне чата/u);
  assert.ok(prompts[1].includes(firstScene));
  assert.match(prompts[1], /Текущий город проживания .*"Тверь"/u);
  assert.match(prompts[1], /12:15.*Подклеиваю корешок альбома.*15:15.*Рисую узор/u);
  assert.doesNotMatch(prompts[1], /Складываю бумажные фигурки|Убираю блокноты|Чужая повестка|Не придумывай дополнительные события/u);
  assert.ok(prompts[2].includes(firstScene));
  t.mock.timers.setTime(Date.parse("2026-03-15T21:05:00Z"));
  await conversationAgent(ctx, "А сейчас?", false, "", [], moment, memoryContext);
  assert.ok(prompts[3].includes(firstScene));
  assert.match(prompts[3], /Сцена персонажа сейчас[^\n]*15 марта .+23:55/u);
  assert.match(prompts[3], /Главы, начатые сегодня[^\n]*: \[\]/u);
  assert.equal(prompts.length, 4);
  assert.equal(evolve.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).events.map((e: { characterScene: string }) => e.characterScene), [
    ...earlierChapters.map(({ scene }) => scene), firstScene,
  ]);

  const earlyChapter = "Читаю книгу о реставрации бумаги.";
  await addKiraSelfEvent({ description: "Дневная запись.", characterScene: earlyChapter }, new Date("2026-03-15T22:00:00Z"));
  t.mock.timers.setTime(Date.parse("2026-03-16T02:00:00Z"));
  // The next generated chapter has invalid JSON, so only the earlier record is available.
  await conversationAgent(ctx, "Что ты делала с утра?", false, "", [], moment, memoryContext);
  assert.match(prompts[5], /Сцена персонажа сейчас[^\n]*: null/u);
  assert.ok(prompts[5].includes(earlyChapter));
  assert.ok(!prompts[5].includes(firstScene));
  assert.equal(prompts.length, 6);

  // A later successful turn replaces the stale chapter for both text and photos.
  t.mock.timers.setTime(Date.parse("2026-03-16T02:05:00Z"));
  const current = await conversationAgent(ctx, "А чем занята теперь?", false, "", [], moment, memoryContext);
  assert.match(prompts[6], /прошло 245 мин/u);
  assert.ok(prompts[7].split("\n").find(line => line.startsWith("Сцена персонажа сейчас"))?.includes(nextScene));
  assert.equal(current.responseText, "Рисую открытку акварелью.");
  t.mock.timers.setTime(Date.parse("2026-03-16T02:06:00Z"));
  const photo = await imageGenerationAgent("Покажи себя", false, "", [], "", ctx, "selfie");
  assert.ok(prompts[8].includes(nextScene));
  assert.ok(!prompts[8].includes(earlyChapter));
  assert.equal(photo.responseText, "Вот мои краски!");
  assert.equal(photo.imageGenerated, true);
  assert.equal(prompts.length, 9);
});

test("a resurfacing activity is detected across intervening scenes without another inference", async t => {
  const { getCharacterDay, addKiraSelfEvent, getRecentKiraSelfEvents } = await setup(t);
  const now = new Date(start.getTime() + 6 * 3600000);
  t.mock.timers.enable({ apis: ["Date"], now });
  const scenes = ["Разбираю коллекцию марок в альбоме. Выбираю любимую.",
    "Закрываю альбом с коллекцией марок.", "Готовлю обед.", "Еду на рынок.", "Выбираю яблоки.", "Возвращаюсь домой."];
  for (const [index, characterScene] of scenes.entries()) {
    await addKiraSelfEvent({ description: characterScene, characterScene }, new Date(start.getTime() + index * 3600000));
  }
  let context = "";
  const model = mockModel(t, prompt => {
    context = prompt;
    return { characterScene: "В альбоме разбираю коллекцию марок. Думаю поставить музыку." };
  });
  assert.equal((await getCharacterDay(now)).scene, undefined);
  assert.match(context, /Повторяющиеся детали за сутки: .*коллекци/u);
  assert.ok(!context.includes(scenes[0]));
  assert.equal(model.mock.callCount(), 1);
  assert.equal((await getRecentKiraSelfEvents(10, true)).length, scenes.length);
});

test("a different activity in the same room and a return after a day remain possible", async t => {
  const { getCharacterDay, addKiraSelfEvent, evolveKiraSelfState } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const scene = "В мастерской у окна раскрашиваю деревянную игрушку.";
  await evolveKiraSelfState({ personality: { activeArcs: ["Игрушки", "Музыка"], preferences: [], longTermDesires: [] } }, start);
  await addKiraSelfEvent({ description: scene, characterScene: scene }, start);
  const other = "В мастерской у окна фотографирую деревянную игрушку.";
  const prompts: string[] = [];
  mockModel(t, prompt => {
    prompts.push(prompt);
    return { characterScene: prompts.length === 1 ? other : scene };
  });
  assert.equal((await getCharacterDay(new Date(+start + 3 * 3600000))).scene?.characterScene, other);
  assert.doesNotMatch(prompts[0], /отправная точка[^\n]*Игрушки/u);
  assert.match(prompts[0], /отправная точка/u);
  assert.equal((await getCharacterDay(new Date(+start + 25 * 3600000))).scene?.characterScene, scene);
});

test("a rejected background action cannot reenter memory via its summary", { timeout: 10000 }, async t => {
  const { startKiraLifeScheduler, addKiraSelfEvent, getRecentKiraSelfEvents } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const scene = "Разбираю коллекцию марок в альбоме.";
  await addKiraSelfEvent({ description: scene, characterScene: scene }, new Date(+start - 4 * 3600000));
  const model = mockModel(t, () => ({ description: "Опять выбрала любимую марку.", characterScene: "В альбоме разбираю коллекцию марок." }));
  const cycle = prepareInnerCycle(t, startKiraLifeScheduler);
  cycle.run();
  await cycle.saved;
  assert.equal(model.mock.callCount(), 1);
  assert.deepEqual((await getRecentKiraSelfEvents()).map(e => e.description), [scene]);
});

const proactiveCases = {
  fresh: "proactive cycle shares the new event without feeding the previous story back into the message",
  replay: "a duplicate summary consumes the proactive interval without a send, retry or memory write",
  disabled: "disabling proactive messages while a message is prepared suppresses delivery",
  quiet: "a proactive message prepared across the quiet-hours boundary waits for a new cycle",
};
for (const [scenario, name] of Object.entries(proactiveCases)) test(name,
{ timeout: 10000 }, async t => {
  const { startKiraLifeScheduler, addKiraSelfEvent, getRecentKiraSelfEvents, web } = await setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const replay = scenario === "replay";
  let enabled = true;
  const old = "Подбираю ткань для занавесок.";
  const fresh = "В сквере впервые услышала соловья.";
  await addKiraSelfEvent({ description: old, characterScene: old }, new Date(+start - 4 * 3600000));
  t.mock.method(require("../services/backgroundFeatureService"), "isBackgroundFeatureEnabled", async (key: string) => enabled && key === "kiraLife");
  const settings = require("../services/botSettingsService");
  t.mock.method(settings, "getSetting", async () => "1");
  const saved = t.mock.method(settings, "setSetting", async () => { if (replay) finish(); });
  t.mock.method(require("../utils/allowedUserChatStore"), "getProactiveChatId", async () => {
    if (scenario === "disabled") enabled = false;
    if (scenario === "quiet") t.mock.timers.setTime(Date.parse("2026-03-15T21:15:00Z"));
    if (!enabled || scenario === "quiet") setImmediate(() => finish());
    return 123;
  });
  const send = t.mock.method(require("../services/productAnalytics"), "sendProactiveWithAnalytics", async () => ({ message_id: 7 }));
  const storage = require("../services/SessionStorage");
  t.mock.method(storage, "appendPersistedHistory", async () => {});
  t.mock.method(storage, "saveProactiveInsight", async () => {});
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(storage, "appendPersistedSentMessageContext", async () => finish());
  const prompts: string[] = [];
  t.mock.method(require("../ai/chatCompletion"), "createChatCompletionForTask", async (_task: unknown, request: any) => {
    prompts.push(request.messages[1].content);
    const content = [JSON.stringify({ description: replay ? old : fresh, characterScene: fresh }), fresh,
      JSON.stringify({ safe: true, attributesOwnerObligation: false })][prompts.length - 1];
    return { choices: [{ message: { content } }] };
  });
  let run!: () => void;
  const timer = t.mock.method(global, "setTimeout", ((fn: () => void, ms: number) => { if (ms === 30000) run = fn; }) as any);
  const interval = t.mock.method(global, "setInterval", (() => undefined) as any);
  startKiraLifeScheduler({} as any);
  timer.mock.restore();
  interval.mock.restore();
  run();
  await done;
  if (replay) {
    assert.equal(prompts.length, 1);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(saved.mock.calls[0].arguments[1], String(+start));
    assert.deepEqual((await getRecentKiraSelfEvents()).map(e => e.description), [old]);
    return;
  }
  assert.equal(prompts.length, 3);
  assert.ok(prompts[1].includes(fresh));
  assert.ok(!prompts[1].includes(old));
  assert.equal(web.mock.callCount(), 0);
  if (scenario === "disabled" || scenario === "quiet") {
    assert.equal(send.mock.callCount(), 0);
    assert.equal(saved.mock.callCount(), 0);
    return;
  }
  assert.equal(send.mock.callCount(), 1);
  assert.equal(send.mock.calls[0].arguments[2], fresh);
});
