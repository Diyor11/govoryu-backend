import pg from 'pg';

export interface Saved {
  /** 0 = на сервере ещё ничего нет */
  version: number;
  data: unknown;
}

export interface Store {
  load(): Promise<Saved>;
  /** Новая версия или null, если на сервере уже есть другие, более новые данные */
  save(version: number, data: unknown): Promise<number | null>;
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

    close: () => pool.end(),
  };
  return store;
}
