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
