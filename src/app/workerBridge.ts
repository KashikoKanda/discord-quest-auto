/**
 * Cầu nối giữa bot và GitHub Actions.
 *
 * Bot giữ token trong RAM rất ngắn: ngay sau khi người dùng dán token, bot đếm quest
 * rồi đẩy một `repository_dispatch` sang GitHub. Job của Actions gọi ngược về đây để
 * lấy token, chạy hết quest, báo kết quả, và bot xoá phiên. Token không bao giờ đi vào
 * input của workflow (repo public nên ai cũng đọc được) và không ghi xuống đĩa.
 */

import { randomBytes } from 'node:crypto';
import { sendChannelMessage } from './rest';
import { logger } from '../core/logger';

export interface PendingRun {
	runId: string;
	token: string;
	tokenId: string;
	username: string;
	channelId: string;
	total: number;
	startedAt: number;
}

const runs = new Map<string, PendingRun>();

/** Khoá chia sẻ giữa bot và workflow; đặt bằng WORKER_SECRET trên Render. */
export function workerSecret(): string {
	return (process.env.WORKER_SECRET ?? '').trim();
}

export function secretMatches(header: string | undefined): boolean {
	const secret = workerSecret();
	if (!secret) return false;
	return (header ?? '') === secret;
}

export function createRun(input: Omit<PendingRun, 'runId' | 'startedAt'>): PendingRun {
	const run = { ...input, runId: randomBytes(12).toString('hex'), startedAt: Date.now() };
	runs.set(run.runId, run);
	return run;
}

/** Job gọi lấy token; trả null nếu run không tồn tại (đã xong hoặc đã xoá). */
export function pullRun(runId: string): PendingRun | null {
	return runs.get(runId) ?? null;
}

/** Xoá phiên ngay khi job báo xong: token không nằm lại trong RAM. */
export function dropRun(runId: string): void {
	runs.delete(runId);
}

/** Job báo một dòng tiến trình (ví dụ số quest sẽ làm) mà không kết thúc phiên. */
export async function postNote(runId: string, text: string): Promise<{ ok: boolean; message: string }> {
	const run = runs.get(runId);
	if (!run) return { ok: false, message: 'run không tồn tại' };
	try {
		await sendChannelMessage(run.channelId, { content: text.slice(0, 1800) });
		return { ok: true, message: 'đã gửi' };
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}
}

export interface RunReport {
	run_id: string;
	status: 'done' | 'failed';
	quests_done?: number;
	quests_total?: number;
	note?: string;
}

/** Job báo kết quả: bot nhắn vào kênh rồi xoá phiên. */
export async function finishRun(report: RunReport): Promise<{ ok: boolean; message: string }> {
	const run = runs.get(report.run_id);
	if (!run) return { ok: false, message: 'run không tồn tại hoặc đã xoá' };

	const total = report.quests_total ?? run.total;
	const done = report.quests_done ?? 0;
	const lines: string[] = [];

	if (report.status === 'done') {
		lines.push(`✔ **${run.username}** xong toàn bộ quest · ${done}/${total} quest hoàn thành.`);
	} else {
		lines.push(`⚠️ **${run.username}** dừng giữa chừng · ${done}/${total} quest hoàn thành.`);
	}
	if (report.note) lines.push(report.note.slice(0, 900));
	lines.push('Phiên đã xoá, token không còn trong bộ nhớ bot.');

	if (run.channelId) {
		try {
			await sendChannelMessage(run.channelId, { content: lines.join('\n') });
		} catch (error) {
			logger.warn(`Không báo được kết quả vào kênh: ${(error as Error).message}`);
		}
	} else {
		logger.info(`Kết quả run ${run.runId}: ${lines[0]}`);
	}

	dropRun(report.run_id);
	return { ok: true, message: 'đã báo kết quả và xoá phiên' };
}

/**
 * Đẩy job sang GitHub Actions.
 * Cần GITHUB_DISPATCH_TOKEN (quyền actions:write / repo) và GITHUB_DISPATCH_REPO dạng owner/name.
 */
export async function dispatchRun(run: PendingRun): Promise<{ ok: boolean; error?: string }> {
	const token = (process.env.GITHUB_DISPATCH_TOKEN ?? '').trim();
	const repo = (process.env.GITHUB_DISPATCH_REPO ?? '').trim();
	if (!token || !repo) return { ok: false, error: 'Chưa cấu hình GITHUB_DISPATCH_TOKEN hoặc GITHUB_DISPATCH_REPO' };

	try {
		const res = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: 'application/vnd.github+json',
				'Content-Type': 'application/json',
				'User-Agent': 'DiscordQuestAuto',
			},
			body: JSON.stringify({
				event_type: 'quest-run',
				client_payload: { run_id: run.runId, total: run.total },
			}),
			signal: AbortSignal.timeout(15_000),
		});

		if (res.status === 204) return { ok: true };
		const text = await res.text().catch(() => '');
		return { ok: false, error: `GitHub ${res.status}: ${text.slice(0, 200)}` };
	} catch (error) {
		return { ok: false, error: (error as Error).message };
	}
}
