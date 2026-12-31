import { createHmac, scryptSync, timingSafeEqual } from 'node:crypto';

const DAY = 86_400_000;
const TOKEN_DAYS = 90;
const MAX_FAILS = 20;

const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/**
 * Вход для одного человека. Токен подписан ключом из пароля,
 * поэтому после смены APP_PASSWORD все старые входы перестают работать.
 */
export function createAuth(password: string) {
  const hash = (s: string) => scryptSync(s, 'govoryu', 32);
  const key = hash(password);
  const sign = (s: string) => createHmac('sha256', key).update(s).digest();

  // Счётчик общий, а не по IP: адрес за прокси легко подделать, а пользователь здесь один.
  let fails = 0;
  let since = 0;

  return {
    /** Токен, null при неверном пароле или 'wait', если неверных попыток слишком много */
    login(attempt: string, now = Date.now()): string | null {
      if (now - since > 60_000) [fails, since] = [0, now];
      if (fails >= MAX_FAILS) return 'wait';
      if (!same(hash(attempt), key)) {
        fails++;
        return null;
      }
      const until = String(now + TOKEN_DAYS * DAY);
      return `${until}.${sign(until).toString('base64url')}`;
    },
    check(header: string | undefined, now = Date.now()): boolean {
      const [until = '', mac = ''] = (header?.replace(/^Bearer /, '') ?? '').split('.');
      return /^\d+$/.test(until) && Number(until) > now && same(Buffer.from(mac, 'base64url'), sign(until));
    },
  };
}
