/**
 * Proxy riêng của từng người dùng.
 *
 * Vì sao cần: bot chạy trên Render nên IP là datacenter, còn token thì được tạo ở nhà.
 * Ai có proxy dân dụng riêng (cùng nước với nơi tạo token) thì cho mọi request của
 * tài khoản mình đi qua đó, thay vì đi từ IP của server. Một IP tại một thời điểm,
 * đúng nước, nên Discord không thấy phiên bị đánh cắp.
 *
 * Proxy được lưu cùng tài khoản trong store, đọc lại lúc khởi động.
 */

import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { readStore } from '../app/store';

const map = new Map<string, string>();
let loaded = false;

/** Nạp proxy đã lưu cho mọi tài khoản (gọi một lần sau khi store sẵn sàng). */
export function loadPersonalProxies(): void {
	if (loaded) return;
	loaded = true;
	const store = readStore();
	for (const account of Object.values(store.users)) {
		if (account.proxy) map.set(account.tokenId, account.proxy);
	}
}

export function personalProxy(tokenId: string | undefined): string | null {
	if (!tokenId) return null;
	loadPersonalProxies();
	return map.get(tokenId) ?? null;
}

export function setPersonalProxy(tokenId: string, proxyUrl: string): void {
	map.set(tokenId, proxyUrl);
}

export function clearPersonalProxy(tokenId: string): void {
	map.delete(tokenId);
}

/**
 * Chấp nhận nhiều kiểu người ta hay dán:
 *   host:port:user:pass · user:pass@host:port · http://host:port · socks5://...
 */
export function normalizeProxyUrl(input: string): string | null {
	const text = input.trim().replace(/\s+/g, '');
	if (!text) return null;

	if (/^(https?|socks5):\/\//i.test(text)) {
		try {
			const url = new URL(text);
			return url.hostname && url.port ? url.toString() : null;
		} catch {
			return null;
		}
	}

	// Dạng user:pass@host:port (không có scheme) thì thêm http:// rồi phân tích.
	if (text.includes('@') && /:\d+$/.test(text)) {
		try {
			const url = new URL(`http://${text}`);
			return url.hostname && url.port ? url.toString() : null;
		} catch {
			return null;
		}
	}

	const parts = text.split(':');
	if (parts.length === 4) {
		const [host, port, user, pass] = parts;
		if (!/^\d+$/.test(port)) return null;
		return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
	}
	if (parts.length === 2 && /^\d+$/.test(parts[1])) return `http://${parts[0]}:${parts[1]}`;
	return null;
}

/** Che mật khẩu trước khi in ra log hay tin nhắn. */
export function maskProxy(url: string): string {
	return url.replace(/\/\/([^:@/]+):([^@/]+)@/, '//$1:<đã che>@');
}

/** Thử proxy bằng một request thật, trả IP và nước nó thoát ra. */
export async function testProxy(
	url: string,
): Promise<{ ok: boolean; ip?: string; country?: string; ms: number; error?: string }> {
	const started = Date.now();
	try {
		const agent = new ProxyAgent(url);
		const res = await undiciFetch('https://ipwho.is/', {
			dispatcher: agent,
			signal: AbortSignal.timeout(15_000),
			headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0 Safari/537.36' },
		});
		const body = (await res.json().catch(() => ({}))) as { ip?: string; country_code?: string; success?: boolean };
		await agent.close().catch(() => undefined);
		if (!res.ok || body.success === false) {
			return { ok: false, ms: Date.now() - started, error: `HTTP ${res.status}` };
		}
		return { ok: true, ip: body.ip, country: body.country_code?.toUpperCase(), ms: Date.now() - started };
	} catch (error) {
		return { ok: false, ms: Date.now() - started, error: (error as Error).message.slice(0, 120) };
	}
}
