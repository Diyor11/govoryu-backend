import cors from '@fastify/cors';
import type { FastifyInstance } from 'fastify';
import { createAuth } from './auth.ts';
import type { Store } from './store.ts';

interface Options {
  store: Store;
  password: string;
  origins: string[];
}

/** Все адреса API. Подключается в index.ts: app.register(api, { ... }) */
export async function api(app: FastifyInstance, { store, password, origins }: Options) {
  const auth = createAuth(password);
  await app.register(cors, { origin: origins, methods: ['GET', 'PUT', 'POST'], maxAge: 86_400 });

  app.get('/health', async () => ({ ok: true }));

  app.post<{ Body: { password: string } }>(
    '/login',
    {
      schema: {
        body: {
          type: 'object',
          required: ['password'],
          properties: { password: { type: 'string', maxLength: 200 } },
        },
      },
    },
    async (req, reply) => {
      const token = auth.login(req.body.password);
      if (token === 'wait') return reply.code(429).send({ error: 'Слишком много попыток' });
      if (!token) return reply.code(401).send({ error: 'Неверный пароль' });
      return { token };
    },
  );

  // Всё, что внутри, доступно только после входа.
  await app.register(async closed => {
    closed.addHook('onRequest', async (req, reply) => {
      if (!auth.check(req.headers.authorization)) return reply.code(401).send({ error: 'Нужен вход' });
    });

    closed.get('/progress', () => store.load());

    closed.put<{ Body: { version: number; data: object } }>(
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
  });
}
