import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { KINDS, type Item, type Kind, type Store } from './store.ts';

const text = (max: number) => ({ type: 'string', minLength: 1, maxLength: max });
const optional = (max: number) => ({ type: 'string', maxLength: max, default: '' });
const list = { type: 'array', maxItems: 100, items: text(1000) };
const listOf = (required: string[], properties: object) => ({
  type: 'array',
  maxItems: 100,
  items: { type: 'object', additionalProperties: false, required, properties },
});
/** Текст на двух языках сайта */
const BOTH = { required: ['ru'], properties: { ru: text(500), en: { type: 'string', maxLength: 500 } } };
const both = { type: 'object', additionalProperties: false, ...BOTH };

/** Какие поля есть у записи. Лишние поля отбрасываются. */
const FIELDS: Record<Kind, { required: string[]; properties: object }> = {
  lines: { required: ['name'], properties: { name: text(100), en: optional(100), note: optional(200) } },
  topics: {
    required: ['l', 'name', 'en'],
    properties: {
      l: { type: 'integer', minimum: 1, maximum: 99 },
      name: text(200),
      en: text(500),
      short: both,
      rules: list,
      choose: listOf(['when', 'form', 'ex'], { when: both, form: text(200), ex: text(500) }),
      marks: listOf(['form', 'words'], { form: text(200), words: list }),
      tables: {
        type: 'array',
        maxItems: 20,
        items: {
          type: 'object',
          required: ['t', 'h', 'r'],
          properties: {
            t: text(200),
            en: text(200),
            h: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 1000 } },
            r: {
              type: 'array',
              maxItems: 200,
              items: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 1000 } },
            },
          },
        },
      },
      ex: list,
      examples: listOf(BOTH.required, BOTH.properties),
      errs: listOf(['bad', 'good', 'why'], { bad: text(500), good: text(500), why: both }),
      phrases: listOf(BOTH.required, BOTH.properties),
      check: listOf(['text', 'options', 'answer', 'why'], {
        text: { ...text(500), pattern: '___' },
        options: { ...list, minItems: 2, maxItems: 6 },
        answer: text(200),
        why: both,
      }),
      plan: list,
    },
  },
  cards: {
    required: ['topic', 'en', 'ru'],
    properties: { topic: text(100), en: text(500), ru: text(500), hint: optional(500), mine: { type: 'boolean' } },
  },
  sheets: { required: ['name'], properties: { name: text(100), en: optional(100), fresh: { type: 'boolean' } } },
  words: {
    required: ['sheet', 'ru', 'tr'],
    properties: {
      sheet: { type: 'integer', minimum: 0, maximum: 999 },
      ru: text(200),
      tr: text(300),
      ex: optional(1000),
      ask: { type: 'string', maxLength: 200 },
      use: { type: 'string', maxLength: 300 },
      more: {
        type: 'object',
        additionalProperties: false,
        properties: {
          acc: text(200),
          kind: both,
          case: both,
          desc: both,
          ex: listOf(BOTH.required, BOTH.properties),
          sim: listOf(['ru', 'tr', 'why'], { ru: text(200), tr: text(300), why: both }),
          means: listOf(['tr', 'desc'], { tr: text(300), uz: { type: 'string', maxLength: 300 }, desc: both, ex: both }),
          uses: listOf(['form', 'ex'], { form: text(200), ex: both }),
          aspect: listOf(['ru', 'kind', 'when', 'ex'], { ru: text(200), kind: text(20), when: both, ex: both }),
          err: {
            type: 'object',
            additionalProperties: false,
            required: ['bad', 'good', 'why'],
            properties: { bad: text(300), good: text(300), why: both },
          },
          phrases: listOf(BOTH.required, BOTH.properties),
          forms: listOf(['t', 'c', 'r'], {
            t: both,
            c: { type: 'array', maxItems: 10, items: both },
            r: { type: 'array', maxItems: 20, items: { type: 'array', maxItems: 10, items: text(100) } },
          }),
        },
      },
    },
  },
  errors: {
    required: ['good'],
    properties: { bad: optional(500), good: text(500), rule: optional(500), en: optional(500), topic: optional(100) },
  },
};

/** Запись ссылается на другую: фраза на тему, тема на линию */
const PARENT: Partial<Record<Kind, { kind: Kind; field: string }>> = {
  cards: { kind: 'topics', field: 'topic' },
  topics: { kind: 'lines', field: 'l' },
};

// id линии и таблицы слов это номер. Остальные id можно не присылать: сервер придумает сам.
const ID: Partial<Record<Kind, object>> = {
  lines: { type: 'string', pattern: '^[1-9][0-9]?$' },
  sheets: { type: 'string', pattern: '^(0|[1-9][0-9]{0,2})$' },
};
const ANY_ID = { type: 'string', pattern: '^[^/]{1,100}$' };

/** Только перечисленные поля */
const pick = (x: Item, ...fields: string[]) =>
  Object.fromEntries(fields.filter(f => x[f] !== undefined).map(f => [f, x[f]]));

/** GET /start отдаёт то, что нужно сайту сразу, а /cards, /words и другие адреса меняют содержание без пересборки сайта. */
export async function content(app: FastifyInstance, { store }: { store: Store }) {
  app.get('/content', () => store.list());

  /** Первая загрузка сайта. Примеры, правила и подробности приходят потом, когда открывают таблицу, тему или слово. */
  app.get('/start', async () => {
    const all = await store.list();
    return {
      lines: all.lines,
      sheets: all.sheets,
      topics: all.topics.map(t => ({
        ...pick(t, 'id', 'l', 'name', 'en', 'short'),
        ...(Array.isArray(t.check) && t.check.length && { test: true }),
      })),
      words: all.words.map(w => pick(w, 'id', 'sheet', 'ru', 'tr', 'ask')),
    };
  });

  /** Страница темы: сама тема, её фразы и частые ошибки */
  app.get<{ Params: { id: string } }>('/topics/:id/page', async (req, reply) => {
    const { id } = req.params;
    const [topic, cards, errors] = await Promise.all([
      store.get('topics', id),
      store.where('cards', 'topic', id),
      store.where('errors', 'topic', id),
    ]);
    return topic ? { topic, cards, errors } : reply.code(404).send({ error: 'Такой записи нет' });
  });

  /** Текст ошибки, если запись ссылается на то, чего нет */
  const orphan = async (kind: Kind, items: Item[]) => {
    const p = PARENT[kind];
    if (!p) return null;
    for (const value of new Set(items.map(x => String(x[p.field]))))
      if (!(await store.exists(p.kind, 'id', value))) return `Нет записи ${p.kind} с id «${value}»`;
    return null;
  };

  for (const kind of KINDS) {
    const { required, properties } = FIELDS[kind];
    const base = { type: 'object', additionalProperties: false };
    const id = ID[kind] ?? ANY_ID;

    if (kind === 'words')
      // С номером таблицы: только её слова и без подробностей
      app.get<{ Querystring: { sheet?: number } }>(
        '/words',
        { schema: { querystring: { type: 'object', properties: { sheet: { type: 'integer', minimum: 0, maximum: 999 } } } } },
        async req =>
          req.query.sheet === undefined
            ? (await store.list('words')).words
            : store.where('words', 'sheet', String(req.query.sheet)),
      );
    else app.get(`/${kind}`, async () => (await store.list(kind))[kind]);

    app.get<{ Params: { id: string } }>(
      `/${kind}/:id`,
      async (req, reply) =>
        (await store.get(kind, req.params.id)) ?? reply.code(404).send({ error: 'Такой записи нет' }),
    );

    // Можно прислать одну запись или список до 500 записей
    app.post<{ Body: (Omit<Item, 'id'> & { id?: string })[] }>(
      `/${kind}`,
      {
        preValidation: async req => {
          if (!Array.isArray(req.body)) req.body = [req.body] as never;
        },
        schema: {
          body: {
            type: 'array',
            minItems: 1,
            maxItems: 500,
            items: {
              ...base,
              required: ID[kind] ? ['id', ...required] : required,
              properties: { id, ...properties },
            },
          },
        },
      },
      async (req, reply) => {
        const items = req.body.map((x): Item => ({ ...x, id: x.id ?? randomUUID() }));
        const error = await orphan(kind, items);
        if (error) return reply.code(400).send({ error });
        if (!(await store.add(kind, items))) return reply.code(409).send({ error: 'Такой id уже есть' });
        return reply.code(201).send(items);
      },
    );

    app.put<{ Params: { id: string }; Body: Record<string, unknown> }>(
      `/${kind}/:id`,
      { schema: { body: { ...base, required, properties } } },
      async (req, reply) => {
        const item: Item = { ...req.body, id: req.params.id };
        const error = await orphan(kind, [item]);
        if (error) return reply.code(400).send({ error });
        if (!(await store.replace(kind, item))) return reply.code(404).send({ error: 'Такой записи нет' });
        return item;
      },
    );

    app.delete<{ Params: { id: string } }>(`/${kind}/:id`, async (req, reply) => {
      for (const child of KINDS) {
        const p = PARENT[child];
        if (p?.kind === kind && (await store.exists(child, p.field, req.params.id)))
          return reply.code(409).send({ error: `Сначала удали записи ${child}, которые сюда относятся` });
      }
      if (!(await store.remove(kind, req.params.id))) return reply.code(404).send({ error: 'Такой записи нет' });
      return reply.code(204).send();
    });
  }

  // Слов около тысячи. Замена одним запросом не оставляет сайт без слов, если связь оборвётся.
  const { required, properties } = FIELDS.words;
  app.put<{ Body: Item[] }>(
    '/words',
    {
      schema: {
        body: {
          type: 'array',
          minItems: 1,
          maxItems: 5000,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', ...required],
            properties: { id: ANY_ID, ...properties },
          },
        },
      },
    },
    async (req, reply) => {
      if (new Set(req.body.map(w => w.id)).size < req.body.length)
        return reply.code(409).send({ error: 'id повторяются' });
      await store.swap('words', req.body);
      return { count: req.body.length };
    },
  );
}
