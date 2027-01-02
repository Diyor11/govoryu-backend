import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { api } from '../src/api.ts';
import seed from '../src/seed.json' with { type: 'json' };
import { KINDS, createStore, type Item, type Store } from '../src/store.ts';

// Тесты очищают таблицу, поэтому берут только отдельную тестовую базу и никогда не читают .env.
const url = process.env.TEST_DATABASE_URL;
const data = (said: number) => ({ version: 1, days: { '2026-12-30': { said } } });

test('начальное содержание: id не повторяются, ссылки ведут на существующие записи', () => {
  for (const kind of KINDS) {
    const ids = seed[kind].map(x => x.id);
    assert.ok(ids.length);
    assert.equal(new Set(ids).size, ids.length);
  }
  const topics = new Set(seed.topics.map(t => t.id));
  const lines = new Set(seed.lines.map(l => l.id));
  assert.ok(seed.cards.every(c => topics.has(c.topic)));
  assert.ok(seed.topics.every(t => lines.has(String(t.l))));
  const sheets = new Set(seed.sheets.map(x => x.id));
  assert.ok(seed.words.every(w => sheets.has(String(w.sheet))));
  for (const e of seed.errors) assert.ok(topics.has(e.topic), e.id);
  // В проверке есть пропуск, и правильный ответ стоит среди вариантов
  for (const t of seed.topics)
    for (const c of ('check' in t && t.check) || []) {
      assert.equal(c.text.split('___').length, 2, c.text);
      assert.ok(c.options.includes(c.answer), c.text);
    }
  // У каждой изученной темы есть фразы
  for (const t of seed.topics) if (!('plan' in t)) assert.ok(seed.cards.some(c => c.topic === t.id), t.id);
});

test('страница слова: все поля сохраняются без потерь, неполные не принимаются', async () => {
  // База не нужна: проверяем только, какие поля пропускает API
  let saved: Item | null = null;
  const store = {
    get: async () => saved,
    replace: async (_: string, item: Item) => {
      saved = item;
      return true;
    },
  } as unknown as Store;
  const app = Fastify();
  await app.register(api, { store, origins: [] });
  const ex = { ru: 'Он предложил мне чай.', en: 'He offered me tea.' };
  const more = {
    acc: 'предлага́ть / предложи́ть',
    means: [
      { tr: 'to offer', uz: 'taklif qilmoq', desc: { ru: 'Дать выбор.', en: 'To give a choice.' }, ex },
      { tr: 'to suggest', desc: { ru: 'Сказать идею.' } },
    ],
    uses: [{ form: 'предложить кому? что?', ex }],
    aspect: [{ ru: 'предложить', kind: 'СВ', when: { ru: 'Один раз.', en: 'Once.' }, ex }],
    err: { bad: 'предложил меня', good: 'предложил мне', why: { ru: 'Кому? Дательный падеж.' } },
    phrases: [{ ru: 'Что ты предлагаешь?', en: 'What do you suggest?' }],
  };
  const word = { sheet: 0, ru: 'предлагать / предложить', tr: 'to offer', ex: ex.ru, more };
  const put = (m: object) => app.inject({ method: 'PUT', url: '/words/w', payload: { ...word, more: m } });
  assert.equal((await put(more)).statusCode, 200);
  assert.deepEqual((await app.inject({ url: '/words/w' })).json(), { ...word, id: 'w' });
  const bad = [
    { means: [{ tr: 'to offer' }] },
    { uses: [{ form: 'кому?' }] },
    { aspect: [{ ru: 'предложить', kind: 'СВ', ex }] },
    { err: { bad: 'а', good: 'б' } },
    { phrases: [{ en: 'no Russian' }] },
  ];
  for (const m of bad) assert.equal((await put(m)).statusCode, 400, JSON.stringify(m));
  await app.close();
});

test('первая загрузка лёгкая, остальное приходит частями, повтор не скачивается', async () => {
  const light = ({ more: _, ...x }: Item) => x as Item;
  const all = Object.fromEntries(KINDS.map(k => [k, (seed[k] as Item[]).map(light)])) as Record<string, Item[]>;
  const store = {
    list: async () => all,
    get: async (kind: string, id: string) => all[kind].find(x => x.id === id) ?? null,
    where: async (kind: string, field: string, value: string) => all[kind].filter(x => String(x[field]) === value),
  } as unknown as Store;
  const app = Fastify();
  await app.register(api, { store, origins: ['https://site.example'] });
  const get = (url: string, headers = {}) => app.inject({ url, headers });

  const start = await get('/start');
  const s = start.json();
  assert.deepEqual(Object.keys(s).sort(), ['lines', 'sheets', 'topics', 'words']);
  assert.equal(s.words.length, seed.words.length);
  const allowed = (list: object[], keys: string[]) =>
    assert.ok(list.every(x => Object.keys(x).every(k => keys.includes(k))));
  allowed(s.words, ['id', 'sheet', 'ru', 'tr', 'ask']);
  allowed(s.topics, ['id', 'l', 'name', 'en', 'short', 'test']);
  for (const t of s.topics) {
    const check = (all.topics.find(x => x.id === t.id)!.check ?? []) as unknown[];
    assert.equal(t.test, check.length ? true : undefined, t.id);
  }

  const table = (await get('/words?sheet=0')).json();
  assert.deepEqual(table, all.words.filter(w => w.sheet === 0));
  assert.ok(table.length && !('more' in table[0]));
  assert.equal((await get('/words?sheet=x')).statusCode, 400);
  const page = (await get('/topics/case/page')).json();
  assert.deepEqual(page.topic, all.topics.find(t => t.id === 'case'));
  assert.ok(page.cards.length && page.cards.every((c: Item) => c.topic === 'case'));
  assert.deepEqual(page.errors, all.errors.filter(e => e.topic === 'case'));
  assert.equal((await get('/topics/none/page')).statusCode, 404);

  const etag = String(start.headers.etag);
  assert.equal(start.headers['cache-control'], 'no-cache');
  for (const tag of [etag, `W/${etag}`, `"old", W/${etag}`]) {
    const again = await get('/start', { 'if-none-match': tag, origin: 'https://site.example' });
    assert.equal(again.statusCode, 304);
    assert.equal(again.body, '');
    assert.equal(again.headers['access-control-allow-origin'], 'https://site.example');
  }
  assert.equal((await get('/start', { 'if-none-match': '"old"' })).statusCode, 200);
  assert.equal((await get('/words/none')).headers.etag, undefined);
  await app.close();
});

test('API с базой', { skip: !url && 'нет TEST_DATABASE_URL' }, async t => {
  let store: Awaited<ReturnType<typeof createStore>>;
  const app = Fastify({ bodyLimit: 2 * 1024 * 1024 });
  before(async () => {
    const c = new pg.Client(url);
    await c.connect();
    await c.query('drop table if exists progress, content');
    await c.end();
    store = await createStore(url!);
    await app.register(api, { store, origins: ['https://site.example'] });
  });
  after(async () => {
    await app.close();
    await store.close();
  });
  const get = () => app.inject({ url: '/progress' });
  const put = (version: unknown, d: unknown) =>
    app.inject({ method: 'PUT', url: '/progress', payload: { version, data: d } as object });

  await t.test('сохранение, конфликт и повтор', async () => {
    assert.deepEqual((await get()).json(), { version: 0, data: null });
    assert.deepEqual((await put(0, data(1))).json(), { version: 1 });
    assert.deepEqual((await put(1, data(2))).json(), { version: 2 });
    assert.equal((await put(1, data(9))).statusCode, 409); // старая версия с другого устройства
    assert.equal((await put(0, data(9))).statusCode, 409);
    assert.deepEqual((await put(1, data(2))).json(), { version: 2 }); // тот же запрос ещё раз
    assert.deepEqual((await get()).json(), { version: 2, data: data(2) });
  });

  await t.test('одновременно побеждает только одно сохранение', async () => {
    const codes = (await Promise.all([10, 11, 12, 13].map(n => put(2, data(n))))).map(r => r.statusCode).sort();
    assert.deepEqual(codes, [200, 409, 409, 409]);
  });

  await t.test('неправильные данные не попадают в базу', async () => {
    for (const d of [null, [], 'x', {}, { version: 2, days: {} }, { version: 1 }])
      assert.equal((await put(3, d)).statusCode, 400);
    assert.equal((await put(-1, data(1))).statusCode, 400);
    assert.equal((await get()).json().version, 3);
  });

  await t.test('CORS разрешён только нашему сайту', async () => {
    const h = async (origin: string) =>
      (await app.inject({ url: '/health', headers: { origin } })).headers['access-control-allow-origin'];
    assert.equal(await h('https://site.example'), 'https://site.example');
    assert.equal(await h('https://evil.example'), undefined);
  });

  const send = (method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, payload });
  const list = async (url: string) => (await app.inject({ url })).json();

  await t.test('начальное содержание попадает в базу один раз и в том же порядке', async () => {
    const all = await list('/content');
    for (const kind of KINDS)
      assert.deepEqual(
        all[kind],
        seed[kind].map(({ more: _, ...x }: { more?: object }) => x),
      );
    assert.deepEqual(await list('/words'), seed.words);
    await (await createStore(url!)).close(); // второй запуск сервера
    assert.equal((await list('/words')).length, seed.words.length);
  });

  await t.test('запись можно добавить, изменить и удалить', async () => {
    const r = await send('POST', '/words', { sheet: 18, ru: 'слово', tr: 'word' });
    assert.equal(r.statusCode, 201);
    const [word] = r.json();
    assert.deepEqual(word, { id: word.id, sheet: 18, ru: 'слово', tr: 'word', ex: '' });
    assert.deepEqual((await list('/words')).at(-1), word);
    const changed = { sheet: 18, ru: 'слово', tr: 'word', ex: 'Новое слово.' };
    assert.deepEqual((await send('PUT', `/words/${word.id}`, changed)).json(), { ...changed, id: word.id });
    assert.deepEqual((await list('/words')).at(-1), { ...changed, id: word.id });
    assert.equal((await send('DELETE', `/words/${word.id}`)).statusCode, 204);
    assert.equal((await list('/words')).length, seed.words.length);
    assert.equal((await send('DELETE', `/words/${word.id}`)).statusCode, 404);
    assert.equal((await send('PUT', '/words/none', changed)).statusCode, 404);
  });

  await t.test('слова таблицы и страница темы приходят из базы по частям', async () => {
    assert.deepEqual(
      await list('/words?sheet=0'),
      seed.words.filter(w => w.sheet === 0).map(({ more: _, ...w }) => w),
    );
    const page = await list('/topics/case/page');
    assert.deepEqual(page.cards, seed.cards.filter(c => c.topic === 'case'));
    assert.deepEqual(page.errors, seed.errors.filter(e => e.topic === 'case'));
  });

  await t.test('подробности слова приходят только по его адресу', async () => {
    const word = seed.words[0];
    assert.ok('more' in word);
    assert.deepEqual(await list(`/words/${encodeURIComponent(word.id)}`), word);
    assert.equal((await app.inject({ url: '/words/none' })).statusCode, 404);
  });

  await t.test('все слова заменяются сразу или остаются прежними', async () => {
    const part = [...seed.words.slice(0, 3)].reverse();
    assert.deepEqual((await send('PUT', '/words', part)).json(), { count: 3 });
    assert.deepEqual(await list('/words'), part);
    const again = await send('PUT', '/words', [part[0], part[0]]);
    assert.equal(again.statusCode, 409);
    for (const bad of [[], [{ sheet: 1, ru: 'а', tr: 'b' }], [{ id: 'x', ru: 'а' }]])
      assert.equal((await send('PUT', '/words', bad)).statusCode, 400);
    await assert.rejects(store.swap('words', [part[0], part[0]])); // ошибка в середине замены
    assert.deepEqual(await list('/words'), part);
    assert.deepEqual((await send('PUT', '/words', seed.words)).json(), { count: seed.words.length });
    assert.deepEqual(await list('/words'), seed.words);
  });

  await t.test('id с кириллицей и пробелом работает в адресе', async () => {
    const id = '18:новое слово?';
    assert.equal((await send('POST', '/words', { id, sheet: 18, ru: 'а', tr: 'b' })).statusCode, 201);
    assert.equal((await send('DELETE', `/words/${encodeURIComponent(id)}`)).statusCode, 204);
  });

  await t.test('список добавляется целиком или никак', async () => {
    const card = (id: string, topic = 'case') => ({ id, topic, en: 'Hi', ru: 'Привет' });
    assert.equal((await send('POST', '/cards', [card('new-1'), card('case-1')])).statusCode, 409);
    assert.equal((await send('POST', '/cards', [card('new-1'), card('new-2', 'none')])).statusCode, 400);
    assert.equal((await list('/cards')).length, seed.cards.length);
    assert.equal((await send('POST', '/cards', [card('new-1'), card('new-2')])).statusCode, 201);
    assert.equal((await list('/cards')).length, seed.cards.length + 2);
  });

  await t.test('подробная тема сохраняется без потерь, проверка без пропуска не принимается', async () => {
    const { id, ...topic } = seed.topics.find(x => x.id === 'mov')!;
    assert.deepEqual((await send('PUT', `/topics/${id}`, topic)).json(), { ...topic, id });
    assert.deepEqual((await list('/topics')).find((x: { id: string }) => x.id === id), { ...topic, id });
    const { id: error, ...rest } = seed.errors[0];
    assert.deepEqual((await send('PUT', `/errors/${error}`, rest)).json(), { ...rest, id: error });
    const check = [{ text: 'Без пропуска', options: ['а', 'б'], answer: 'а', why: { ru: 'в' } }];
    assert.equal((await send('PUT', `/topics/${id}`, { ...topic, check })).statusCode, 400);
  });

  await t.test('сервер сообщает свою версию', async () => {
    assert.match((await list('/health')).version, /^\d+\.\d+\.\d+$/);
  });

  await t.test('неправильная запись не попадает в базу', async () => {
    const bad: [string, object][] = [
      ['/words', { sheet: 1, ru: 'а' }],
      ['/words', { sheet: 'x', ru: 'а', tr: 'b' }],
      ['/words', []],
      ['/errors', { good: '' }],
      ['/topics', { l: 9, name: 'а', en: 'b' }],
      ['/lines', { name: 'без номера' }],
      ['/sheets', { name: 'без номера' }],
      ['/sheets', { id: '01', name: 'а' }],
      ['/cards', { id: 'a/b', topic: 'case', en: 'a', ru: 'б' }],
    ];
    for (const [url, body] of bad) assert.equal((await send('POST', url, body)).statusCode, 400, url);
    assert.equal((await send('PUT', '/cards/case-1', { topic: 'none', en: 'a', ru: 'б' })).statusCode, 400);
  });

  await t.test('тему с фразами и линию с темами удалить нельзя', async () => {
    assert.equal((await send('DELETE', '/topics/case')).statusCode, 409);
    assert.equal((await send('DELETE', '/lines/1')).statusCode, 409);
    assert.equal((await send('POST', '/lines', { id: '4', name: 'Новая' })).statusCode, 201);
    assert.equal((await send('POST', '/topics', { id: 'tmp', l: 4, name: 'Тема', en: 'Topic' })).statusCode, 201);
    assert.equal((await send('DELETE', '/topics/tmp')).statusCode, 204);
    assert.equal((await send('DELETE', '/lines/4')).statusCode, 204);
  });
});
