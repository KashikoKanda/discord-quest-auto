/**
 * Giữ bot thức trên gói miễn phí của Render.
 *
 * Gói free chỉ có web service, không có background worker, và web service ngủ sau
 * 15 phút không có request. Module này mở một cổng HTTP nhỏ trả /health rồi tự gọi
 * chính nó mỗi 3 phút, đủ để Render coi là đang có truy cập.
 *
 * Chỉ bật khi có PORT trong môi trường, nên CLI ở máy nhà không mở cổng nào.
 */

import http from 'node:http';
import { authorizeUrl, exchangeAndProbe, resultPage } from './oauthProbe';
import { createRun, dispatchRun, finishRun, postNote, pullRun, secretMatches } from './workerBridge';
import https from 'node:https';

const PING_EVERY_MS = 3 * 60 * 1000;

export interface KeepAliveOptions {
	/** Trạng thái gateway để /health nói được bot có thật sự kết nối Discord không. */
	status: () => { connected: boolean; tag: string | null };
}

export function startKeepAlive(options: KeepAliveOptions): { stop: () => void } | null {
	const port = Number(process.env.PORT ?? '');
	if (!Number.isFinite(port) || port <= 0) return null;

	const externalUrl = process.env.RENDER_EXTERNAL_URL?.trim();
	const startedAt = Date.now();

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? '/', `http://localhost:${port}`);

		if (url.pathname === '/health' || url.pathname === '/' || url.pathname === '/healthz') {
			const gateway = options.status();
			const body = {
				status: gateway.connected ? 'alive' : 'starting',
				tag: gateway.tag,
				uptime: Math.round(process.uptime()),
				since: new Date(startedAt).toISOString(),
			};
			res.writeHead(gateway.connected ? 200 : 503, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify(body));
			return;
		}
		// Thử OAuth2 của app bot: bấm authorize rồi xem API quest có chấp nhận không.
		const base = externalUrl ?? `http://localhost:${port}`;
		if (url.pathname === '/oauth/test') {
			const { url: target } = authorizeUrl(base);
			res.writeHead(302, { Location: target });
			res.end();
			return;
		}

		if (url.pathname === '/oauth/callback') {
			const code = url.searchParams.get('code') ?? '';
			if (!code) {
				res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
				res.end('Thiếu code từ Discord');
				return;
			}
			const result = await exchangeAndProbe(base, code);
			if ('error' in result) {
				res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
				res.end(result.error);
				return;
			}
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
			res.end(resultPage(result));
			return;
		}

		// Job của GitHub Actions lấy token và báo kết quả; mọi route đều cần WORKER_SECRET.
		if (url.pathname === '/worker/pull') {
			if (!secretMatches(req.headers['x-worker-key'] as string | undefined)) {
				res.writeHead(401, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'unauthorized' }));
				return;
			}
			const runId = url.searchParams.get('run') ?? '';
			const run = pullRun(runId);
			if (!run) {
				res.writeHead(404, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'run không tồn tại' }));
				return;
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ token: run.token, username: run.username, total: run.total }));
			return;
		}

		// Chạy thử không cần Discord: nhận token, tạo phiên rồi đẩy job như lệnh /quest.
		if (url.pathname === '/worker/start' && req.method === 'POST') {
			if (!secretMatches(req.headers['x-worker-key'] as string | undefined)) {
				res.writeHead(401, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'unauthorized' }));
				return;
			}
			let raw = '';
			for await (const chunk of req) raw += chunk;
			let payload: Record<string, unknown> = {};
			try {
				payload = JSON.parse(raw) as Record<string, unknown>;
			} catch {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'body không phải JSON' }));
				return;
			}
			const token = String(payload.token ?? '').trim();
			if (token.length < 20) {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'thiếu token' }));
				return;
			}
			const run = createRun({
				token,
				tokenId: token.slice(-8),
				username: 'test',
				channelId: String(payload.channel_id ?? ''),
				total: 0,
			});
			const dispatched = await dispatchRun(run);
			res.writeHead(dispatched.ok ? 200 : 502, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ run_id: run.runId, dispatched: dispatched.ok, error: dispatched.error }));
			return;
		}

		if (url.pathname === '/worker/note' && req.method === 'POST') {
			if (!secretMatches(req.headers['x-worker-key'] as string | undefined)) {
				res.writeHead(401, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'unauthorized' }));
				return;
			}
			let raw = '';
			for await (const chunk of req) raw += chunk;
			let payload: Record<string, unknown> = {};
			try {
				payload = JSON.parse(raw) as Record<string, unknown>;
			} catch {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'body không phải JSON' }));
				return;
			}
			const result = await postNote(String(payload.run_id ?? ''), String(payload.text ?? ''));
			res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify(result));
			return;
		}

		if (url.pathname === '/worker/report' && req.method === 'POST') {
			if (!secretMatches(req.headers['x-worker-key'] as string | undefined)) {
				res.writeHead(401, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'unauthorized' }));
				return;
			}
			let raw = '';
			for await (const chunk of req) raw += chunk;
			let payload: Record<string, unknown> = {};
			try {
				payload = JSON.parse(raw) as Record<string, unknown>;
			} catch {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: 'body không phải JSON' }));
				return;
			}
			const result = await finishRun({
				run_id: String(payload.run_id ?? ''),
				status: payload.status === 'failed' ? 'failed' : 'done',
				quests_done: Number(payload.quests_done ?? 0) || 0,
				quests_total: Number(payload.quests_total ?? 0) || undefined,
				note: payload.note ? String(payload.note) : undefined,
			});
			res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify(result));
			return;
		}

		res.writeHead(404, { 'Content-Type': 'text/plain' });
		res.end('Not Found');
	});

	server.listen(port, () => {
		console.log(`[keepalive] nghe cổng ${port}${externalUrl ? ` · ${externalUrl}` : ''}`);
	});

	const timer = setInterval(() => {
		// Gọi nội bộ để chắc chắn process còn phản hồi, và gọi URL công khai để Render
		// thấy có traffic từ ngoài vào.
		http.get(`http://127.0.0.1:${port}/health`, () => undefined).on('error', () => undefined);
		if (externalUrl) {
			https.get(`${externalUrl.replace(/\/$/, '')}/health`, () => undefined).on('error', () => undefined);
		}
	}, PING_EVERY_MS);
	timer.unref?.();

	return {
		stop: () => {
			clearInterval(timer);
			server.close();
		},
	};
}
