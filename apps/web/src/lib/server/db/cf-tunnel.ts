import WebSocket, { createWebSocketStream } from 'ws';
import type { Duplex } from 'node:stream';

// 透過 Cloudflare Access 的 TCP 通道連 MySQL（等同 `cloudflared access tcp`，但不用另外跑 cloudflared）。
// NAS 的 MySQL 不再直接對外，只能經 db-liam.name404.com → Cloudflare Tunnel → NAS。
// 程式用 SchemaLens 自己的 Service Token（名稱 schemalens，CF-Access-Client-Id / Secret）通過門禁，
// 不跟打卡系統共用。通道裡跑的就是原本的 MySQL 連線，WebSocket 的每個 binary 訊息就是一段 TCP 資料。
// 做法跟 zengji-punch 的 src/lib/server/db/cf-tunnel.ts 相同。

export type TunnelOptions = { hostname: string; clientId: string; clientSecret: string };

/**
 * Cloudflare 拒絕連線時的錯誤訊息。錯誤頁的 <title> 跟 cf-ray 分得出是 Access 規則擋的，
 * 還是 WAF／機器人驗證擋的（後者的標題是「Just a moment...」）。
 */
export function describeRejection(status: number | undefined, title?: string, ray?: string): string {
	let hint = '';
	if (title && /just a moment/i.test(title)) {
		hint = '（被 Cloudflare 的機器人驗證擋下，不是程式或 Token 的問題：請 NAS 管理員在 WAF 設定讓 db-liam 跳過驗證）';
	} else if ([302, 401, 403].includes(status ?? 0)) {
		hint = '（SchemaLens 的 Service Token 錯了，或 db-liam 的 Access 應用沒有把這組 Token 加進 Service Auth 規則）';
	}
	const details = [title, ray && `Ray ${ray}`].filter(Boolean).join('，');
	return `Cloudflare 通道被拒：HTTP ${status ?? '?'}${hint}${details ? `［${details}］` : ''}`;
}

/** `url` 只給測試用（指到本機假的伺服器）；正式一律是 wss://<hostname>。 */
export function tunnelStream({ hostname, clientId, clientSecret }: TunnelOptions, url = `wss://${hostname}`): Duplex {
	const ws = new WebSocket(url, {
		headers: { 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': clientSecret },
		handshakeTimeout: 8000,
		perMessageDeflate: false
	});
	const stream = createWebSocketStream(ws);
	// 門禁沒過時 Cloudflare 會回 401 / 403 / 302，ws 只會報「WebSocket was closed before the connection
	// was established」，這裡把錯誤訊息換成看得懂的（ws 的錯誤一定會先經過這個排在最前面的 listener）。
	let rejected: string | null = null;
	ws.prependListener('error', (err) => {
		if (rejected) err.message = rejected;
	});
	ws.on('unexpected-response', (_req, res) => {
		rejected = describeRejection(res.statusCode);
		let body = '';
		res.setEncoding('utf8');
		res.on('data', (chunk: string) => {
			if (body.length < 4000) body += chunk.slice(0, 4000 - body.length);
		});
		res.on('end', () => {
			const title = body.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim();
			const ray = res.headers['cf-ray'];
			rejected = describeRejection(res.statusCode, title, typeof ray === 'string' ? ray : undefined);
			ws.terminate();
		});
	});
	return stream;
}
