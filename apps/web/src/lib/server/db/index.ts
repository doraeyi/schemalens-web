import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import { env } from '$env/dynamic/private';
import * as schema from './schema';
import { tunnelStream } from './cf-tunnel';
import { redactHosts } from './redact';

// Lazy on purpose: SvelteKit's build step loads every server module to analyse
// it, and mysql2's createPool() parses the URL synchronously and throws on an
// empty string — constructing the pool eagerly at module scope would break
// `pnpm build` wherever DATABASE_URL isn't set.
//
// The placeholder URL below is only there so createPool() has something
// syntactically valid to parse — it never actually connects until a query
// runs. That matters because Auth.js's lazy config calls getDb() to build
// the adapter on *every* request, including guests with no session cookie;
// those never touch the adapter's actual query methods, so they must not
// fail just because getDb() was called. Only a real query (e.g. someone
// actually signs in) hits the network.
//
// 連線方式：
// - 有 CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET：走 Cloudflare Access 的 TCP 通道
//   （DATABASE_TUNNEL_HOST，預設 db-liam.name404.com，見 cf-tunnel.ts）。帳號、密碼、資料庫名稱
//   還是從 DATABASE_URL 讀，裡面的主機跟 port 不用。NAS 的 MySQL 現在只能這樣連。
// - 沒設 Token：照舊用 DATABASE_URL 直連（本機開發、或本機自己跑 cloudflared access tcp 時）。

const PLACEHOLDER_URL = 'mysql://unset:unset@localhost:3306/unset';
const DEFAULT_TUNNEL_HOST = 'db-liam.name404.com';

export type DbMode = 'tunnel' | 'direct' | 'unset';

let cachedPool: mysql.Pool | undefined;
let cachedDb: MySql2Database<typeof schema> | undefined;

function tunnelOptions() {
	const clientId = env.CF_ACCESS_CLIENT_ID;
	const clientSecret = env.CF_ACCESS_CLIENT_SECRET;
	if (!clientId || !clientSecret) return null;
	return { hostname: env.DATABASE_TUNNEL_HOST || DEFAULT_TUNNEL_HOST, clientId, clientSecret };
}

/** 目前會用哪種方式連（不含任何主機名稱）。 */
export function dbMode(): DbMode {
	if (!env.DATABASE_URL) return 'unset';
	return tunnelOptions() ? 'tunnel' : 'direct';
}

function getPool(): mysql.Pool {
	if (!cachedPool) {
		const uri = env.DATABASE_URL || PLACEHOLDER_URL;
		const tunnel = env.DATABASE_URL ? tunnelOptions() : null;
		cachedPool = tunnel
			? // 通道模式：mysql2 不自己開 TCP，改用 tunnelStream() 給的 stream；uri 只提供帳密跟資料庫名稱。
				mysql.createPool({ uri, connectTimeout: 10000, stream: () => tunnelStream(tunnel) })
			: mysql.createPool(uri);
	}
	return cachedPool;
}

export function getDb(): MySql2Database<typeof schema> {
	if (!cachedDb) cachedDb = drizzle(getPool(), { schema, mode: 'default' });
	return cachedDb;
}

function knownHosts(): string[] {
	const hosts = [env.DATABASE_TUNNEL_HOST || DEFAULT_TUNNEL_HOST];
	try {
		if (env.DATABASE_URL) hosts.push(new URL(env.DATABASE_URL).hostname);
	} catch {
		// 格式不對的 URL：等一下連線本身就會報錯
	}
	return hosts;
}

export type PingResult =
	| { ok: true; mode: DbMode; ms: number }
	| { ok: false; mode: DbMode; ms?: number; error: string };

/** 實際跑一次 SELECT 1，量花了多久；失敗時回傳去掉主機名稱的錯誤訊息。 */
export async function pingDb(): Promise<PingResult> {
	const mode = dbMode();
	if (mode === 'unset') return { ok: false, mode, error: 'DATABASE_URL 沒有設定' };
	const started = performance.now();
	try {
		await getPool().query('SELECT 1');
		return { ok: true, mode, ms: Math.round(performance.now() - started) };
	} catch (err) {
		const raw = err instanceof Error ? err.message || (err as { code?: string }).code || err.name : String(err);
		return { ok: false, mode, ms: Math.round(performance.now() - started), error: redactHosts(raw, knownHosts()) };
	}
}
