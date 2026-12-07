import { QuestWorker } from '../worker';
import { fetchDiscordQuests, getDiscordProfile } from '../api/client';
import { tokenIdFor } from '../core/config';
import { logger } from '../core/logger';
import type { CommandName, GatewayInteraction } from './interface';
import { editOriginal, EPHEMERAL, replyInteraction } from './rest';
import { handleHiddenButton, isHiddenButton } from './hiddenView';
import { linkAccount } from './store';
import { createRun, dispatchRun } from './workerBridge';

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
 * Lệnh duy nhất của bot: hỏi token trong modal, đếm quest, rồi đẩy việc chạy sang
 * GitHub Actions. Không có quest thì báo hết luôn, không đẩy job rỗng.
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

	// Đếm quest trước khi giao việc: 0 quest thì không có gì để chạy.
	const { quests } = await fetchDiscordQuests(token, account.tokenId).catch(() => ({ quests: [] }));
	const open = quests.filter((quest) => {
		const shape = quest as Record<string, unknown>;
		const completed = Boolean((shape.user_status as Record<string, unknown> | undefined)?.completed_at);
		const claimed = Boolean((shape.user_status as Record<string, unknown> | undefined)?.claimed_at);
		return !completed && !claimed;
	});

	if (open.length === 0) {
		await editOriginal(interaction.token, {
			embeds: [embed(`Quest · ${username}`, 'Hết quest. Tài khoản này không còn quest nào để làm.', 0x57f287)],
		}).catch(() => null);
		return;
	}

	const channelId = String((interaction as unknown as { channel_id?: string }).channel_id ?? '');
	const run = createRun({
		token,
		tokenId: account.tokenId,
		username,
		channelId,
		total: open.length,
	});

	const dispatched = await dispatchRun(run);
	if (!dispatched.ok) {
		// Không đẩy được job thì chạy ngay trong bot để người dùng không bị kẹt.
		await editOriginal(interaction.token, {
			embeds: [
				embed(
					`Quest · ${username}`,
					`Sẽ làm ${open.length} quest · không đẩy được sang GitHub (${dispatched.error ?? 'lỗi'}), chạy trực tiếp trong bot.`,
					0xfaa61a,
				),
			],
		}).catch(() => null);
		await streamRun(interaction, account.tokenId);
		return;
	}

	await editOriginal(interaction.token, {
		embeds: [
			embed(
				`Quest · ${username}`,
				`Sẽ làm ${open.length} quest. Job đã gửi sang GitHub Actions, chạy xong bot sẽ báo trong kênh này.`,
				0x5865f2,
			),
		],
	}).catch(() => null);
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
