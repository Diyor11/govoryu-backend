import { createHash } from 'node:crypto';
import cors from '@fastify/cors';
import type { FastifyInstance } from 'fastify';
import { content } from './content.ts';
import pkg from '../package.json' with { type: 'json' };
import type { Store } from './store.ts';

interface Options {
  store: Store;
  origins: string[];
}

/** Все адреса API. Входа нет: читать и менять данные может любой, кто знает адрес. */
export async function api(app: FastifyInstance, { store, origins }: Options) {
  await app.register(cors, { origin: origins, methods: ['GET', 'PUT', 'POST', 'DELETE'], maxAge: 86_400 });

  // Браузер хранит ответ и каждый раз спрашивает, изменился ли он. Если нет, данные второй раз не скачиваются.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.method !== 'GET' || reply.statusCode !== 200 || typeof payload !== 'string') return payload;
    const etag = `"${createHash('sha256').update(payload).digest('base64url').slice(0, 27)}"`;
    reply.header('etag', etag).header('cache-control', 'no-cache');
    // Хостинг при сжатии добавляет к метке W/
    const known = req.headers['if-none-match']?.split(',').map(x => x.trim().replace(/^W\//, ''));
    if (!known?.includes(etag)) return payload;
    reply.code(304).removeHeader('content-type');
    return '';
  });

  await app.register(content, { store });

  app.get('/health', async () => ({ ok: true, version: pkg.version }));

  app.get('/progress', () => store.load());

  app.put<{ Body: { version: number; data: object } }>(
    '/progress',
    {
      schema: {
        body: {
          type: 'object',
          required: ['version', 'data'],
          properties: {
            version: { type: 'integer', minimum: 0, maximum: 2_000_000_000 },
            data: {
              type: 'object',
              required: ['version', 'days'],
              properties: { version: { const: 1 }, days: { type: 'object' } },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const version = await store.save(req.body.version, req.body.data);
      if (version === null) return reply.code(409).send({ error: 'На сервере есть более новые данные' });
      return { version };
    },
  );
}
