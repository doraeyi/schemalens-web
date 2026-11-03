import { json } from '@sveltejs/kit';
import { pingDb } from '$lib/server/db';
import type { RequestHandler } from './$types';

/**
 * 資料庫連線檢查：回傳連線方式（tunnel／direct／unset）跟 SELECT 1 花了幾毫秒，失敗時回傳原因。
 * 不需要登入，所以回應裡不帶任何主機名稱（pingDb() 會把錯誤訊息裡的主機換成 <host>）。
 */
export const GET: RequestHandler = async () => {
	const result = await pingDb();
	return json(result, {
		status: result.ok ? 200 : 503,
		headers: { 'cache-control': 'no-store' }
	});
};
