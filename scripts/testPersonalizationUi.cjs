'use strict';
// Browser regression against the production admin bundle with synthetic API data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const origin = 'https://synthetic-admin.example.invalid';
const dist = path.resolve(__dirname, '../admin-panel/dist');
const profile = {
  characterName: 'Макс', characterGender: 'мужской', currentCity: '', persona: '',
  communicationStyle: '', biography: '', ownerName: '', ownerUsername: '',
  userName: '', userBirthDate: '', moodVariants: '', defaultMood: '', proactiveMessageHint: '',
};

async function main() {
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'Run npm run build:admin first');
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
    headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  let current = { ...profile };
  let fullPhoto;
  const anglePhotos = new Map();
  let unreadable = false;
  const sample = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
  let delayedRefresh;
  try {
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/accounts') return route.fulfill({ json: { version: 1, available: false, accounts: [] } });
      if (url.pathname === '/api/personality') {
        if (route.request().method() === 'POST') {
          current = route.request().postDataJSON().KiraMindBot;
          if (current.characterGender === 'мужской' && !current.proactiveMessageHint) {
            current.proactiveMessageHint = 'как будто ты сам написал первым';
          }
          return route.fulfill({ json: { success: true } });
        }
        if (delayedRefresh) {
          const delayed = delayedRefresh;
          delayedRefresh = undefined;
          delayed.started();
          await delayed.release;
        }
        return route.fulfill({ json: { KiraMindBot: current } });
      }
      if (url.pathname === '/api/config') return route.fulfill({ json: {
        KIRA_PROACTIVE_INTERVAL_MS: { value: '3600000', masked: false },
      } });
      if (url.pathname === '/api/auth/context') return route.fulfill({ json: { csrfEnabled: false } });
      if (url.pathname === '/api/image-generation') return route.fulfill({ json: {
        settings: { enabled: false, model: 'gpt-image-1', size: '1024x1024', quality: 'low' },
        models: [], sizes: [], qualities: [], connection: { configured: false, baseUrlSource: '', keySource: '' },
        fullBody: { present: Boolean(fullPhoto), unavailable: unreadable, source: unreadable || fullPhoto ? 'custom' : undefined },
        ...Object.fromEntries(['side', 'back'].map(slot => [slot, { present: anglePhotos.has(slot), source: anglePhotos.has(slot) ? 'custom' : undefined }])),
        reference: { present: current.characterName === 'Лев', source: 'custom' },
      } });
      if (url.pathname === '/api/image-generation/reference') {
        const slot = url.searchParams.get('slot');
        if (slot === 'side' || slot === 'back') {
          if (route.request().method() === 'GET') return route.fulfill({ contentType: 'image/png', body: anglePhotos.get(slot) });
          if (route.request().method() === 'DELETE') anglePhotos.delete(slot);
          else anglePhotos.set(slot, route.request().postDataBuffer());
          return route.fulfill({ json: { success: true } });
        }
        if (slot !== 'full') return route.fulfill({ contentType: 'image/png', body: sample });
        if (route.request().method() === 'GET') return route.fulfill({ contentType: 'image/png', body: fullPhoto });
        unreadable = false;
        fullPhoto = route.request().method() === 'DELETE' ? undefined : route.request().postDataBuffer();
        return route.fulfill({ json: { success: true } });
      }
      if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 503, json: { error: 'synthetic unavailable' } });
      const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const file = path.resolve(dist, relative);
      if (!file.startsWith(dist + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
      const mime = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css'
        : file.endsWith('.html') ? 'text/html' : file.endsWith('.json') || file.endsWith('.webmanifest') ? 'application/json' : 'image/png';
      return route.fulfill({ path: file, contentType: mime });
    });
    await page.goto(origin + '/');
    await page.getByText('Макс', { exact: true }).first().waitFor({ timeout: 5000 }).catch(async error => {
      throw new Error(`${error.message}\nPage errors: ${pageErrors.join('; ')}\nBody: ${(await page.locator('body').innerText()).slice(0, 1000)}`);
    });
    assert.match(await page.title(), /^Макс/);
    await page.getByRole('button', { name: 'Личность' }).first().click();
    await page.getByText('Макс — Личность и характер').waitFor();
    assert.match(await page.getByRole('combobox', { name: 'Род персонажа' }).textContent(), /Мужской/);
    assert.equal(await page.getByLabel('Подсказка для проактивных сообщений').getAttribute('placeholder'), 'как будто ты сам написал первым');
    await page.getByRole('combobox', { name: 'Род персонажа' }).click();
    await page.getByRole('option', { name: 'Женский' }).click();
    assert.equal(await page.getByLabel('Подсказка для проактивных сообщений').getAttribute('placeholder'), 'как будто ты сама написала первой');
    await page.getByRole('combobox', { name: 'Род персонажа' }).click();
    await page.getByRole('option', { name: 'Мужской' }).click();
    await page.getByRole('tab', { name: 'Внешность' }).click();
    for (const name of ['По пояс', 'В полный рост', 'Сбоку', 'Со спины']) await page.getByRole('group', { name }).getByText('Фото не добавлено').waitFor();
    await page.getByRole('tab', { name: 'Характер' }).click();
    unreadable = true;
    await page.getByLabel('Имя ассистента').fill('Лев');
    await page.getByRole('button', { name: 'Сохранить' }).click();
    await page.getByText('Лев', { exact: true }).first().waitFor();
    await page.waitForFunction(() => document.querySelector('input[placeholder="как будто ты сам написал первым"]')?.value === 'как будто ты сам написал первым');
    assert.equal(await page.getByLabel('Подсказка для проактивных сообщений').inputValue(), 'как будто ты сам написал первым');
    assert.match(await page.title(), /^Лев/);
    let refreshStarted;
    let releaseRefresh;
    const started = new Promise(resolve => { refreshStarted = resolve; });
    const release = new Promise(resolve => { releaseRefresh = resolve; });
    delayedRefresh = { started: refreshStarted, release };
    await page.getByRole('button', { name: 'Сохранить' }).click();
    await started;
    await page.getByLabel('Стиль общения').fill('Несохранённая правка во время обновления');
    releaseRefresh();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent?.includes('Сохранить') && !button.disabled));
    assert.equal(await page.getByLabel('Стиль общения').inputValue(), 'Несохранённая правка во время обновления');
    await page.getByRole('tab', { name: 'Внешность' }).click();
    await page.getByText('Ваш референс').waitFor();
    await page.waitForFunction(() => {
      const image = document.querySelector('img[alt="Текущий эталон внешности персонажа"]');
      return image && image.complete && image.naturalWidth > 0;
    });
    const fullSlot = page.getByRole('group', { name: 'В полный рост' });
    await fullSlot.getByText('Фото недоступно').waitFor();
    await fullSlot.getByText('Заменить фото').waitFor();
    await fullSlot.getByRole('button', { name: 'Удалить фото' }).waitFor();
    await page.getByRole('group', { name: 'По пояс' }).getByRole('img').waitFor();
    await fullSlot.locator('input[type=file]').setInputFiles({ name: 'body.png', mimeType: 'image/png', buffer: sample });
    await fullSlot.getByRole('img').waitFor();
    assert.deepEqual(fullPhoto, sample);
    await fullSlot.getByRole('button', { name: 'Удалить фото' }).click();
    await fullSlot.getByText('Фото не добавлено').waitFor();
    assert.equal(fullPhoto, undefined);
    await page.getByRole('group', { name: 'По пояс' }).getByRole('img').waitFor();
    for (const [slot, label] of [['side', 'Сбоку'], ['back', 'Со спины']]) {
      const group = page.getByRole('group', { name: label });
      await group.locator('input[type=file]').setInputFiles({ name: `${slot}.png`, mimeType: 'image/png', buffer: sample });
      await group.getByRole('img').waitFor();
      assert.deepEqual(anglePhotos.get(slot), sample);
    }
    await page.getByRole('group', { name: 'Сбоку' }).getByRole('button', { name: 'Удалить фото' }).click();
    await page.getByRole('group', { name: 'Сбоку' }).getByText('Фото не добавлено').waitFor();
    assert.equal(anglePhotos.has('side'), false);
    await page.getByRole('group', { name: 'Со спины' }).getByRole('img').waitFor();
    await page.getByRole('button', { name: 'Настройки' }).first().click();
    await page.getByRole('tab', { name: 'Система' }).click();
    await page.getByText('Проактивность и переписки').click();
    const unit = page.getByRole('dialog', { name: 'Проактивность и переписки' }).getByRole('combobox').first();
    await unit.waitFor();
    const background = await unit.evaluate(element => getComputedStyle(element).backgroundColor);
    assert.doesNotMatch(background, /rgb\(1[0-9], 1[0-9], 2[0-9]\)/, 'duration unit has a dark background');
    if (process.env.KIRA_UI_SCREENSHOT_PATH) {
      await page.waitForTimeout(250);
      await page.screenshot({ path: process.env.KIRA_UI_SCREENSHOT_PATH });
    }
    assert.deepEqual(pageErrors, []);
    console.log('Admin personalization and duration unit styling passed');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
