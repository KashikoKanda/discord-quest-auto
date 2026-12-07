import { QuestWorker } from '../worker';
import { getDiscordProfile } from '../api/client';
import { tokenIdFor } from '../core/config';
import { logger } from '../core/logger';
import type { CommandName, GatewayInteraction } from './interface';
import { editOriginal, EPHEMERAL, replyInteraction } from './rest';
import { handleHiddenButton, isHiddenButton } from './hiddenView';
import { linkAccount } from './store';

export const commandDefs = [
	{
		name: 'quest',
		description: 'Nhập token rồi chạy toàn bộ quest của tài khoản đó',
		type: 1,
	},
];

const QUEST_MODAL = 'quest_enter_modal';

function bar(percent: number): string {
	const filled = Math.max(0, Math.min(10, Math.round(percent / 10)));
	return `${'█'.repeat(filled)}${'░'.repeat(10 - filled)} ${Math.round(percent)}%`;
}

function userIdOf(interaction: GatewayInteraction): string | null {
	return interaction.member?.user.id ?? interaction.user?.id ?? null;
}

function option(interaction: GatewayInteraction, name: string): string | null {
	const found = interaction.data?.options?.find((item) => item.name === name);
	if (found === undefined) return null;
	return String(found.value);
}

function embed(title: string, description: string, color = 0x5865f2): Record<string, unknown> {
	return {
		color,
		title,
		description,
		footer: { text: 'Discord Quest Auto' },
		timestamp: new Date().toISOString(),
	};
}

async function say(
	interaction: GatewayInteraction,
	title: string,
	description: string,
	color = 0x5865f2,
): Promise<void> {
	await replyInteraction(interaction.id, interaction.token, {
		type: 4,
		data: { embeds: [embed(title, description, color)], flags: EPHEMERAL },
	}).catch((error: Error) => logger.warn(error.message));
}

/** Bắt đầu một lần chạy và cập nhật tin nhắn theo log của engine. */
async function streamRun(interaction: GatewayInteraction, tokenId: string, questId?: string): Promise<void> {
	// Mặc định chạy song song: mọi quest cùng lúc. Có quest_id thì chỉ chạy quest đó.
	const started = QuestWorker.startQuests(tokenId, questId ?? undefined, questId ? false : true, 10000);
	if (!started.started) {
		await editOriginal(interaction.token, {
			embeds: [embed('Không chạy được', started.message, 0xfaa61a)],
		});
		return;
	}

	const deadline = Date.now() + 20 * 60 * 1000;
	let printed = 0;

	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 4000));

		const logs = QuestWorker.getLogs(tokenId);
		const lines = logs.slice(Math.max(0, logs.length - 8)).map((entry) => `${entry.message}`);
		printed = logs.length;

		const running = [...QuestWorker.getAllQuestProgress(tokenId).entries()].filter(
			([, item]) => item.status === 'running',
		);
		const status = QuestWorker.getStatus(tokenId);
		const head =
			running.length > 0
				? running.map(([questId, item]) => `▸ ${questId.slice(0, 8)} · ${bar(item.progress ?? 0)}`).join('\n')
				: status === 'running'
					? '▸ đang chuẩn bị quest tiếp theo'
					: '▸ không còn quest đang chạy';

		await editOriginal(interaction.token, {
			embeds: [
				embed(
					status === 'error' ? 'Quest gặp lỗi' : 'Đang làm quest',
					`${head}\n\n\`\`\`\n${lines.join('\n').slice(-1400) || 'chưa có log'}\n\`\`\``,
					status === 'error' ? 0xed4245 : 0x57f287,
				),
			],
		});

		if (status !== 'running' && running.length === 0) {
			await editOriginal(interaction.token, {
				embeds: [
					embed(
						'Xong lượt chạy',
						`${lines.slice(-6).join('\n') || 'không có log'}\n\nNhận thưởng: \`/claim\` · xem lại: \`/quests\``,
						0x57f287,
					),
				],
			});
			return;
		}
		if (printed === 0) break;
	}

	await editOriginal(interaction.token, {
		embeds: [embed('Vẫn đang chạy', 'Lượt này lâu hơn dự kiến. Xem tiến trình bằng `/status`.', 0xfaa61a)],
	});
}

/**
 * Lệnh duy nhất của bot: hỏi token trong modal, xác thực, lưu tài khoản rồi chạy
 * toàn bộ quest của tài khoản đó ngay trong tin nhắn riêng tư.
 */
async function handleQuestModal(interaction: GatewayInteraction): Promise<void> {
	const discordUserId = userIdOf(interaction);
	if (!discordUserId) return;

	const token = interaction.data?.components?.[0]?.components?.[0]?.value?.trim() ?? '';
	if (!token) {
		await say(interaction, 'Thiếu token', 'Bạn chưa dán token vào ô.', 0xed4245);
		return;
	}

	let profile: Awaited<ReturnType<typeof getDiscordProfile>>;
	try {
		// Xác thực bằng đúng tokenId sẽ dùng về sau, để fingerprint trùng lúc chạy quest.
		profile = await getDiscordProfile(token, tokenIdFor(token));
	} catch {
		await say(
			interaction,
			'Token không dùng được',
			'Discord từ chối token này. Lấy token mới rồi thử lại.',
			0xed4245,
		);
		return;
	}

	const username = profile.user?.username ?? 'không rõ';
	const account = linkAccount(discordUserId, token, username, profile.user?.id ?? '');
	QuestWorker.registerToken(account.tokenId, token, false);

	await editOriginal(interaction.token, {
		embeds: [embed(`Quest · ${username}`, 'Đã nhận token, đang chạy toàn bộ quest...', 0x5865f2)],
	}).catch(() => null);

	await streamRun(interaction, account.tokenId);
}

export async function handleInteraction(interaction: GatewayInteraction): Promise<void> {
	try {
		// Modal: người dùng vừa dán token → xác thực và chạy quest.
		if (interaction.type === 5) {
			if (interaction.data?.custom_id === QUEST_MODAL) await handleQuestModal(interaction);
			return;
		}

		// Nút trên tin nhắn quest ẩn (vẫn dùng được nếu tin nhắn cũ còn).
		if (interaction.type === 3) {
			if (isHiddenButton(interaction.data?.custom_id ?? '')) await handleHiddenButton(interaction);
			return;
		}
		if (interaction.type !== 2) return;

		const command = (interaction.data?.name ?? '') as CommandName;
		if (command !== 'quest') return;

		// Lệnh duy nhất: mở modal hỏi token, không hỏi gì thêm.
		await replyInteraction(interaction.id, interaction.token, {
			type: 9,
			data: {
				custom_id: QUEST_MODAL,
				title: 'Dán token tài khoản',
				components: [
					{
						type: 1,
						components: [
							{
								type: 4,
								custom_id: 'token',
								label: 'Token Discord (chỉ bạn thấy tin nhắn này)',
								style: 2,
								min_length: 20,
								max_length: 200,
								required: true,
								placeholder: 'dán token vào đây',
							},
						],
					},
				],
			},
		}).catch((error: Error) => logger.warn(`Không mở được modal token: ${error.message}`));
	} catch (error) {
		logger.error(`Lỗi xử lý tương tác: ${(error as Error).message}`);
	}
}

export { tokenIdFor };
