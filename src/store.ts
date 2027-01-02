import pg from 'pg';
import seed from './seed.json' with { type: 'json' };

export interface Saved {
  /** 0 = на сервере ещё ничего нет */
  version: number;
  data: unknown;
}

/** Содержание сайта: линии маршрута, темы, фразы, таблицы слов, слова, частые ошибки */
export const KINDS = ['lines', 'topics', 'cards', 'sheets', 'words', 'errors'] as const;
export type Kind = (typeof KINDS)[number];
export interface Item {
  id: string;
  [field: string]: unknown;
}

export interface Store {
  load(): Promise<Saved>;
  /** Новая версия или null, если на сервере уже есть другие, более новые данные */
  save(version: number, data: unknown): Promise<number | null>;
  /** Записи в том порядке, в котором их добавляли. Без kind отдаёт всё содержание, но без поля more. */
  list(kind?: Kind): Promise<Record<Kind, Item[]>>;
  get(kind: Kind, id: string): Promise<Item | null>;
  /** Записи, у которых поле field равно value, в том же порядке и без поля more */
  where(kind: Kind, field: string, value: string): Promise<Item[]>;
  /** Добавляет все записи или ни одной. false, если такой id уже есть */
  add(kind: Kind, items: Item[]): Promise<boolean>;
  /** Заменяет весь список сразу: либо новый список целиком, либо всё остаётся как было */
  swap(kind: Kind, items: Item[]): Promise<void>;
  /** false, если записи с таким id нет */
  replace(kind: Kind, item: Item): Promise<boolean>;
  remove(kind: Kind, id: string): Promise<boolean>;
  /** Есть ли запись, у которой поле field равно value */
  exists(kind: Kind, field: string, value: string): Promise<boolean>;
}

export async function createStore(url: string) {
  const pool = new pg.Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 15_000 });
  // Neon закрывает соединения, когда засыпает. Без этой строки Node.js остановился бы с ошибкой.
  pool.on('error', e => console.error('Соединение с базой закрыто:', e.message));

  await pool.query(`
    create table if not exists progress (
      id         smallint    primary key check (id = 1),
      version    integer     not null,
      data       jsonb       not null,
      updated_at timestamptz not null default now()
    )`);
  await pool.query(`
    create table if not exists content (
      kind text      not null,
      id   text      not null,
      pos  bigserial,
      data jsonb     not null,
      primary key (kind, id)
    )`);

  const insert = (rows: [Kind, Item][], end = '', db: pg.Pool | pg.PoolClient = pool) =>
    db.query(
      `insert into content (kind, id, data)
       select k, i, d from unnest($1::text[], $2::text[], $3::jsonb[]) with ordinality as t (k, i, d, n) order by n ${end}`,
      [
        rows.map(r => r[0]),
        rows.map(r => r[1].id),
        rows.map(([, { id: _, ...data }]) => JSON.stringify(data)),
      ],
    );

  // Первый запуск: переносим в базу начальное содержание. Дальше оно меняется только через API.
  if (!(await pool.query('select 1 from content limit 1')).rows.length)
    await insert(
      KINDS.flatMap(kind => seed[kind].map((item): [Kind, Item] => [kind, item])),
      'on conflict do nothing',
    );

  const store: Store & { close(): Promise<void> } = {
    async load() {
      const { rows } = await pool.query<Saved>('select version, data from progress where id = 1');
      return rows[0] ?? { version: 0, data: null };
    },

    async save(version, data) {
      const json = JSON.stringify(data);
      const { rows } =
        version === 0
          ? await pool.query<{ version: number }>(
              'insert into progress (id, version, data) values (1, 1, $1) on conflict (id) do nothing returning version',
              [json],
            )
          : await pool.query<{ version: number }>(
              'update progress set version = version + 1, data = $1, updated_at = now() where id = 1 and version = $2 returning version',
              [json, version],
            );
      if (rows[0]) return rows[0].version;
      // Прошлое сохранение дошло, а ответ потерялся: те же данные уже лежат в базе.
      const again = await pool.query<{ version: number }>(
        'select version from progress where id = 1 and version = $1 and data = $2::jsonb',
        [version + 1, json],
      );
      return again.rows[0]?.version ?? null;
    },

    async list(kind) {
      const { rows } = await pool.query<{ kind: Kind; id: string; data: object }>(
        kind
          ? 'select kind, id, data from content where kind = $1 order by pos'
          : `select kind, id, data - 'more' as data from content order by pos`,
        kind ? [kind] : [],
      );
      const all: Record<Kind, Item[]> = { lines: [], topics: [], cards: [], sheets: [], words: [], errors: [] };
      for (const r of rows) all[r.kind].push({ id: r.id, ...r.data });
      return all;
    },

    async get(kind, id) {
      const { rows } = await pool.query<{ data: object }>('select data from content where kind = $1 and id = $2', [kind, id]);
      return rows[0] ? { id, ...rows[0].data } : null;
    },

    async where(kind, field, value) {
      const { rows } = await pool.query<{ id: string; data: object }>(
        "select id, data - 'more' as data from content where kind = $1 and data ->> $2::text = $3 order by pos",
        [kind, field, value],
      );
      return rows.map(r => ({ id: r.id, ...r.data }));
    },

    async add(kind, items) {
      try {
        await insert(items.map(item => [kind, item]));
        return true;
      } catch (e) {
        if ((e as { code?: string }).code === '23505') return false; // такой id уже есть
        throw e;
      }
    },

    async swap(kind, items) {
      const db = await pool.connect();
      try {
        await db.query('begin');
        await db.query('delete from content where kind = $1', [kind]);
        await insert(
          items.map(item => [kind, item]),
          '',
          db,
        );
        await db.query('commit');
      } catch (e) {
        await db.query('rollback');
        throw e;
      } finally {
        db.release();
      }
    },

    async replace(kind, { id, ...data }) {
      const r = await pool.query('update content set data = $3 where kind = $1 and id = $2', [
        kind,
        id,
        JSON.stringify(data),
      ]);
      return !!r.rowCount;
    },

    async remove(kind, id) {
      return !!(await pool.query('delete from content where kind = $1 and id = $2', [kind, id])).rowCount;
    },

    async exists(kind, field, value) {
      const { rows } = await pool.query(
        `select 1 from content where kind = $1 and case when $2 = 'id' then id else data ->> $2 end = $3 limit 1`,
        [kind, field, value],
      );
      return !!rows.length;
    },

    close: () => pool.end(),
  };
  return store;
}
