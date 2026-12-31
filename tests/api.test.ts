import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { api } from '../src/api.ts';
import { createAuth } from '../src/auth.ts';
import { createStore } from '../src/store.ts';

// Тесты очищают таблицу, поэтому берут только отдельную тестовую базу и никогда не читают .env.
const url = process.env.TEST_DATABASE_URL;
const PASSWORD = 'test-password-1';
const data = (said: number) => ({ version: 1, days: { '2026-12-30': { said } } });

test('вход: подпись, срок и смена пароля', () => {
  const auth = createAuth(PASSWORD);
  const now = 1_000_000;
  const token = auth.login(PASSWORD, now)!;
  assert.equal(auth.check(`Bearer ${token}`, now), true);
  assert.equal(auth.check(`Bearer ${token}`, now + 91 * 86_400_000), false);
  assert.equal(createAuth('another-password').check(`Bearer ${token}`, now), false);
  assert.equal(auth.check(`Bearer 9${token}`, now), false);
  for (const bad of [undefined, '', 'Bearer', 'Bearer .', `Bearer ${now * 9}.`, 'Bearer a.b'])
    assert.equal(auth.check(bad, now), false);
});

test('вход: после 20 неверных попыток нужно подождать минуту', () => {
  const auth = createAuth(PASSWORD);
  for (let i = 0; i < 20; i++) assert.equal(auth.login('wrong', 100_000), null);
  assert.equal(auth.login(PASSWORD, 100_000), 'wait');
  assert.match(auth.login(PASSWORD, 170_000)!, /^\d+\./);
});

test('API с базой', { skip: !url && 'нет TEST_DATABASE_URL' }, async t => {
  let store: Awaited<ReturnType<typeof createStore>>;
  const app = Fastify();
  let headers: Record<string, string>;
  before(async () => {
    const c = new pg.Client(url);
    await c.connect();
    await c.query('drop table if exists progress');
    await c.end();
    store = await createStore(url!);
    await app.register(api, { store, password: PASSWORD, origins: ['https://site.example'] });
    const r = await app.inject({ method: 'POST', url: '/login', payload: { password: PASSWORD } });
    headers = { authorization: `Bearer ${r.json().token}` };
  });
  after(async () => {
    await app.close();
    await store.close();
  });
  const get = () => app.inject({ url: '/progress', headers });
  const put = (version: unknown, d: unknown) =>
    app.inject({ method: 'PUT', url: '/progress', headers, payload: { version, data: d } as object });

  await t.test('без входа данные закрыты', async () => {
    assert.equal((await app.inject({ url: '/progress' })).statusCode, 401);
    assert.equal(
      (await app.inject({ method: 'PUT', url: '/progress', payload: { version: 0, data: data(1) } })).statusCode,
      401,
    );
    assert.equal((await app.inject({ method: 'POST', url: '/login', payload: { password: 'no' } })).statusCode, 401);
    assert.deepEqual((await get()).json(), { version: 0, data: null });
  });

  await t.test('сохранение, конфликт и повтор', async () => {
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
});
