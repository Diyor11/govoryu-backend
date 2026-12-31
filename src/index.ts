import Fastify from 'fastify';
import { api } from './api.ts';
import { createStore } from './store.ts';

const { DATABASE_URL, APP_PASSWORD = '', CORS_ORIGIN = '', PORT = '3000' } = process.env;

const stop = (text: string): never => {
  console.error(text);
  process.exit(1);
};

const url = DATABASE_URL || stop('Не задан DATABASE_URL. Скопируй .env.example в .env и заполни его.');
if (APP_PASSWORD.length < 12) stop('APP_PASSWORD должен быть не короче 12 символов.');
const origins = CORS_ORIGIN.split(',')
  .map(s => s.trim().replace(/\/$/, ''))
  .filter(Boolean);

const store = await createStore(url).catch(e => stop(`Не получилось подключиться к базе: ${e.message}`));

const app = Fastify({ logger: true, bodyLimit: 2 * 1024 * 1024 });
await app.register(api, { store, password: APP_PASSWORD, origins });
// Без await: Vercel перехватывает listen() и не сообщает о запуске, await ждал бы вечно.
app
  .listen({ port: Number(PORT), host: '0.0.0.0' })
  .catch(e => stop(`Не получилось запустить сервер: ${e.message}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, async () => {
    await app.close();
    await store.close();
    process.exit(0);
  });
