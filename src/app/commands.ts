import { QuestWorker } from '../worker';
import { fetchDiscordQuests, getDiscordProfile } from '../api/client';
import { Quest } from '../quests/quest';
import { tokenIdFor } from '../core/config';
import { logger } from '../core/logger';
import type { CommandName, GatewayInteraction } from './interface';
import { editOriginal, editOriginalWithFile, EPHEMERAL, followUp, replyInteraction } from './rest';
import { handleHiddenButton, isHiddenButton, rememberHidden, sendHiddenPage } from './hiddenView';
import { getAccount, linkAccount, setAccountProxy, setAuto, unlinkAccount } from './store';
import { clearPersonalProxy, maskProxy, normalizeProxyUrl, setPersonalProxy, testProxy } from '../core/personalProxy';

export const commandDefs = [
	{ name: 'help', description: 'Cách dùng bot quest', type: 1 },
	{
		name: 'link',
		description: 'Liên kết tài khoản Discord bằng token (tin nhắn riêng tư)',
		type: 1,
	},
	{ name: 'unlink', description: 'Gỡ tài khoản đã liên kết', type: 1 },

	{ name: 'quests', description: 'Xem quest kèm tiến trình', type: 1 },
	{
		name: 'run',
		description: 'Làm quest, theo dõi tiến trình ngay trong tin nhắn',
		type: 1,
		options: [
			{
				name: 'quest',
				description: 'Chỉ làm đúng quest này (bỏ trống = làm hết)',
				type: 3,
				required: false,
			},
		],
	},
	{ name: 'stop', description: 'Dừng quest đang chạy', type: 1 },
	{
		name: 'hidden',
		description: 'Xem quest ẩn (danh mục công khai) và nhận quest',
		type: 1,
		options: [
			{
				name: 'enroll',
				description: 'ID quest cần nhận',
				type: 3,
				required: false,
			},
		],
	},
	{
		name: 'proxy',
		description: 'Proxy riêng của bạn, hoặc xem danh sách proxy của bot',
		type: 1,
		options: [
			{
				name: 'go',
				description: 'Đặt hoặc gỡ proxy riêng cho tài khoản của bạn',
				type: 3,
				required: false,
				choices: [
					{ name: 'Đặt proxy riêng', value: 'set' },
					{ name: 'Gỡ proxy riêng', value: 'clear' },
				],
			},
			{
				name: 'reload',
				description: 'Tải lại danh sách ngay',
				type: 5,
				required: false,
			},
			{
				name: 'test',
				description: 'Thử proxy thật: đo IP, nước, độ trễ',
				type: 5,
				required: false,
			},
		],
	},
	{ name: 'claim', description: 'Nhận thưởng cho quest đã xong', type: 1 },
	{ name: 'status', description: 'Trạng thái và log gần nhất', type: 1 },
	{
		name: 'auto',
		description: 'Bật hoặc tắt vòng quét tự động mỗi 30 phút',
		type: 1,
		options: [
			{
				name: 'bat',
				description: 'Bật (true) hay tắt (false)',
				type: 5,
				required: true,
			},
		],
	},
] as const;

const LINK_MODAL = 'quest_link_modal';
const PROXY_MODAL = 'quest_proxy_modal';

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
 * `/proxy go:Đặt proxy riêng` mở modal để dán proxy; `go:Gỡ` thì xoá.
 * Proxy của mỗi người chỉ ảnh hưởng tài khoản của chính họ.
 */
async function handleProxyCommand(interaction: GatewayInteraction, action: string): Promise<void> {
	const discordUserId = userIdOf(interaction);
	if (!discordUserId) return;

	const account = getAccount(discordUserId);
	if (!account) {
		await say(interaction, 'Chưa liên kết', 'Dùng `/link` để dán token trước đã.', 0xfaa61a);
		return;
	}

	if (action === 'clear') {
		setAccountProxy(discordUserId, null);
		clearPersonalProxy(account.tokenId);
		await say(
			interaction,
			'Đã gỡ proxy riêng',
			'Tài khoản này lại chạy từ IP của bot. Quest khoá vùng có thể bị Discord từ chối.',
			0x57f287,
		);
		return;
	}

	// Modal: ô nhập proxy, giữ kín trong tin nhắn riêng tư.
	await replyInteraction(interaction.id, interaction.token, {
		type: 9,
		data: {
			custom_id: PROXY_MODAL,
			title: 'Proxy riêng của bạn',
			components: [
				{
					type: 1,
					components: [
						{
							type: 4,
							custom_id: 'proxy_url',
							label: 'host:port:user:pass hoặc http://user:pass@host:port',
							style: 1,
							min_length: 8,
							max_length: 300,
							required: true,
							placeholder: 'vn1.example.com:8080:user:pass',
						},
					],
				},
			],
		},
	}).catch(() => null);
}

/** Nhận proxy từ modal, thử thật rồi mới lưu. */
async function handleProxyModal(interaction: GatewayInteraction): Promise<void> {
	const discordUserId = userIdOf(interaction);
	if (!discordUserId) return;

	const account = getAccount(discordUserId);
	if (!account) return;

	const raw = interaction.data?.components?.[0]?.components?.[0]?.value?.trim() ?? '';
	const proxyUrl = normalizeProxyUrl(raw);
	if (!proxyUrl) {
		await say(
			interaction,
			'Proxy không đọc được',
			'Dán theo dạng `host:port:user:pass`, `user:pass@host:port`, hoặc `http://host:port`.',
			0xed4245,
		);
		return;
	}

	const probe = await testProxy(proxyUrl);
	if (!probe.ok) {
		await say(
			interaction,
			'Proxy không dùng được',
			`Đã thử kết nối và hỏng: \`${probe.error ?? 'không rõ'}\``,
			0xed4245,
		);
		return;
	}

	setAccountProxy(discordUserId, proxyUrl);
	setPersonalProxy(account.tokenId, proxyUrl);
	await say(
		interaction,
		'Đã gắn proxy riêng',
		`Từ giờ mọi request của **${account.username}** đi qua \`${maskProxy(proxyUrl)}\` · IP ${probe.ip ?? '?'} (${probe.country ?? '?'}) · ${probe.ms}ms.`,
		0x57f287,
	);
}

async function handleLinkModal(interaction: GatewayInteraction): Promise<void> {
	const discordUserId = userIdOf(interaction);
	if (!discordUserId) return;

	const token = interaction.data?.components?.[0]?.components?.[0]?.value?.trim() ?? '';
	if (!token) {
		await say(interaction, 'Thiếu token', 'Bạn chưa dán token vào ô.', 0xed4245);
		return;
	}

	try {
		// Xác thực bằng đúng tokenId sẽ dùng về sau, để fingerprint lúc /link trùng với
		// fingerprint lúc chạy quest (trước đây mỗi bên một bộ, Discord thấy hai client).
		const tokenId = tokenIdFor(token);
		// Proxy dành riêng cho request enroll quest ẩn; /link xác thực trực tiếp từ IP
		// của bot, đúng một IP cho một token nên không sinh thêm chi phí.
		const profile = await getDiscordProfile(token, tokenId);
		const username = profile.user?.username ?? 'không rõ';
		const account = linkAccount(discordUserId, token, username, profile.user?.id ?? '');
		QuestWorker.registerToken(account.tokenId, token, false);
		await say(
			interaction,
			'Đã liên kết',
			`Tài khoản **${username}** đã sẵn sàng.\nBắt đầu bằng \`/quests\` hoặc \`/run\`.`,
			0x57f287,
		);
	} catch {
		await say(
			interaction,
			'Token không dùng được',
			'Discord từ chối token này. Lấy token mới rồi `/link` lại.',
			0xed4245,
		);
	}
}

async function handleDeferredCommand(interaction: GatewayInteraction, command: CommandName): Promise<void> {
	const discordUserId = userIdOf(interaction) ?? '';
	const account = getAccount(discordUserId);

	if (!account) {
		await editOriginal(interaction.token, {
			embeds: [embed('Chưa liên kết', 'Dùng `/link` để dán token tài khoản trước đã.', 0xfaa61a)],
		});
		return;
	}

	QuestWorker.registerToken(account.tokenId, account.token, false);

	if (command === 'quests') {
		try {
			const { quests } = await fetchDiscordQuests(account.token, account.tokenId);
			const list = quests.map((item) => Quest.create(item));
			// Chỉ hiện quest chưa làm và đang làm; quest đã xong thì ẩn đi.
			const open = list.filter((quest) => quest.isOpen());
			// Quest "ẩn": đã xong chờ nhận hoặc đã hết hạn. Không đưa vào danh sách
			// chính, chỉ đếm và gọi tên vài cái để biết cần nhận gì.
			const waiting = list.filter((quest) => quest.isCompleted() && !quest.isClaimed());
			const expired = list.filter((quest) => quest.isExpired() && !quest.isCompleted());
			const lines = open.slice(0, 18).map((quest) => {
				const orbs = quest.orbs ? ` · ${quest.orbs} orbs` : '';
				return `▸ **${quest.name}**\n\u2003\`${quest.type}\` · ${quest.label()}${orbs}\n\u2003${bar(quest.progress)}`;
			});
			const body = lines.join('\n') || 'Không còn quest nào để làm.';
			const hiddenNames = waiting
				.slice(0, 6)
				.map((quest) => `▸ ${quest.name}`)
				.join('\n');
			const hiddenParts = [
				`✔ **${waiting.length}** quest đã xong chờ nhận`,
				expired.length ? `⌛ **${expired.length}** quest hết hạn chưa xong` : '',
			].filter(Boolean);
			const footer = hiddenParts.length
				? `\n\n**Ẩn** · ${hiddenParts.join(' · ')}${hiddenNames ? `\n${hiddenNames}` : ''}${
						waiting.length > 6 ? `\n… và ${waiting.length - 6} quest khác` : ''
					}\nNhận thưởng: \`/claim\``
				: '';
			await editOriginal(interaction.token, {
				embeds: [
					embed(
						`Quest của ${account.username} · ${open.length} cần làm`,
						`${body}${footer}`,
						open.length > 0 ? 0x5865f2 : 0x57f287,
					),
				],
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await editOriginal(interaction.token, {
				embeds: [embed('Không lấy được quest', message.slice(0, 300), 0xed4245)],
			});
		}
		return;
	}

	if (command === 'run') {
		await streamRun(interaction, account.tokenId, option(interaction, 'quest') ?? undefined);
		return;
	}

	if (command === 'stop') {
		const result = QuestWorker.stopQuests(account.tokenId);
		await editOriginal(interaction.token, {
			embeds: [
				embed(
					result.stopped ? 'Đã dừng' : 'Không có gì để dừng',
					result.message,
					result.stopped ? 0x57f287 : 0xfaa61a,
				),
			],
		});
		return;
	}

	if (command === 'hidden') {
		const enrollId = option(interaction, 'enroll');
		if (enrollId) {
			const result = await QuestWorker.enrollHidden(account.tokenId, enrollId.trim());
			await editOriginal(interaction.token, {
				embeds: [
					embed(
						result.success ? 'Đã nhận quest ẩn' : 'Không nhận được',
						result.message,
						result.success ? 0x57f287 : 0xfaa61a,
					),
				],
			});
			return;
		}

		try {
			const list = await QuestWorker.hiddenQuests(account.tokenId, 'VN');
			if (list.length === 0) {
				await editOriginal(interaction.token, {
					embeds: [
						embed('Quest ẩn', 'Danh mục công khai không có quest nào ngoài danh sách của bạn.', 0x57f287),
					],
				});
				return;
			}
			const { loadProxies, proxySource } = await import('../core/proxies');
			const proxies = await loadProxies().catch(() => []);
			const source = proxySource();
			const proxyNote = proxies.length
				? `Proxy: ${proxies.length} đầu · ${source.url ? 'PROXY_LIST_URL' : 'PROXY_LIST_FILE'}`
				: source.url || source.file
					? 'Nguồn proxy có cấu hình nhưng danh sách rỗng.'
					: 'Chưa cấu hình proxy (PROXY_LIST_URL).';

			// Mỗi quest một ảnh, chuyển bằng nút Trở lại / Tiếp, nhận bằng nút giữa.
			const userId = userIdOf(interaction) ?? '';
			rememberHidden(userId, list);
			await sendHiddenPage(interaction.token, list, 0);

			const ids = list
				.slice(0, 12)
				.map((quest) => `${quest.name} · [${quest.id}](https://discord.com/quests/${quest.id})`)
				.join('\n');
			await followUp(interaction.token, {
				embeds: [
					{
						color: 0x2b2d31,
						title: 'ID quest ẩn',
						description: `${ids}${
							list.length > 12
								? `\n… và ${list.length - 12} quest khác, xem hết bằng \`npm run hidden\``
								: ''
						}\n\n${proxyNote}`,
					},
				],
				flags: EPHEMERAL,
			}).catch(() => null);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await editOriginal(interaction.token, {
				embeds: [embed('Không tải được danh mục', message.slice(0, 300), 0xed4245)],
			});
		}
		return;
	}

	if (command === 'proxy') {
		const go = option(interaction, 'go');
		if (go === 'set' || go === 'clear') {
			await handleProxyCommand(interaction, go);
			return;
		}

		const reload = Boolean(option(interaction, 'reload'));
		const { proxyStatus } = await import('../core/proxies');
		const status = await proxyStatus(reload);

		if (!status.source.url && !status.source.file) {
			await editOriginal(interaction.token, {
				embeds: [
					embed(
						'Proxy',
						'Chưa cấu hình nguồn. Đặt `PROXY_LIST_URL` (raw GitHub) hoặc `PROXY_LIST_FILE` trong `.env` rồi khởi động lại bot.',
						0xfaa61a,
					),
				],
			});
			return;
		}

		if (status.count === 0) {
			await editOriginal(interaction.token, {
				embeds: [
					embed(
						'Proxy · danh sách rỗng',
						`Nguồn: \`${status.source.url ?? status.source.file}\`\nDanh sách chưa có đầu nào dùng được. Kiểm tra lại nội dung file.`,
						0xed4245,
					),
				],
			});
			return;
		}

		if (option(interaction, 'test')) {
			const { testProxies } = await import('../core/proxies');
			const results = await testProxies(5);
			const lines = results.map((result) =>
				result.ok
					? `✔ \`${result.label}\` → ${result.ip} · ${result.country ?? '?'} · ${result.ms}ms`
					: `✖ \`${result.label}\` → ${result.error} · ${result.ms}ms`,
			);
			const good = results.filter((result) => result.ok).length;
			await editOriginal(interaction.token, {
				embeds: [
					embed(
						`Proxy · ${good}/${results.length} sống`,
						lines.join('\n') || 'Danh sách rỗng.',
						good === results.length && good > 0 ? 0x57f287 : 0xfaa61a,
					),
				],
			});
			return;
		}

		const parts = status.countries.map((item) => `${item.code} ${item.count}`);
		if (status.untagged > 0) parts.push(`không thẻ ${status.untagged}`);
		const loaded = status.loadedAt ? `<t:${Math.floor(status.loadedAt / 1000)}:R>` : 'chưa';
		const lines = [
			`**${status.count}** đầu · tải ${loaded}`,
			`Nguồn: \`${status.source.url ?? status.source.file}\``,
			`Theo nước: ${parts.join(' · ')}`,
			reload ? 'Đã tải lại danh sách.' : 'Dùng `/proxy reload:true` để tải lại ngay.',
		];
		await editOriginal(interaction.token, {
			embeds: [embed('Proxy', lines.join('\n'), 0x57f287)],
		});
		return;
	}

	if (command === 'claim') {
		try {
			const result = await QuestWorker.claimAll(account.tokenId);
			if (result.total === 0) {
				await editOriginal(interaction.token, {
					embeds: [embed('Không có gì để nhận', 'Chưa có quest nào hoàn thành chờ thưởng.', 0xfaa61a)],
				});
				return;
			}
			const list = result.names
				.slice(0, 12)
				.map((name) => `▸ ${name}`)
				.join('\n');
			const more = result.names.length > 12 ? `\n… và ${result.names.length - 12} quest khác` : '';
			const note =
				result.captcha > 0
					? '\n\n**Discord chặn nhận thưởng bằng captcha.** Mở app Discord, vào Quests, bấm nhận cho các quest trên. Bot không vượt captcha.'
					: '';
			const title =
				result.claimed > 0 ? `Đã nhận ${result.claimed}/${result.total} quest` : 'Chưa nhận được quest nào';
			await editOriginal(interaction.token, {
				embeds: [embed(title, `${list}${more}${note}`, result.claimed > 0 ? 0x57f287 : 0xfaa61a)],
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await editOriginal(interaction.token, {
				embeds: [embed('Nhận thưởng lỗi', message.slice(0, 300), 0xed4245)],
			});
		}
		return;
	}

	if (command === 'status') {
		const status = QuestWorker.getStatus(account.tokenId);
		const logs = QuestWorker.getLogs(account.tokenId).slice(-8);
		const progress = [...QuestWorker.getAllQuestProgress(account.tokenId).entries()];
		const lines = progress.map(
			([questId, item]) => `▸ \`${questId.slice(0, 8)}\` · ${bar(item.progress ?? 0)} · ${item.status}`,
		);
		await editOriginal(interaction.token, {
			embeds: [
				embed(
					`Trạng thái · ${account.username}`,
					`**${status}** · tự động: ${account.auto ? 'bật' : 'tắt'}\n${lines.join('\n')}\n\n\`\`\`\n${
						logs
							.map((entry) => entry.message)
							.join('\n')
							.slice(-1200) || 'chưa có log'
					}\n\`\`\``,
					status === 'error' ? 0xed4245 : status === 'running' ? 0x57f287 : 0x5865f2,
				),
			],
		});
		return;
	}

	if (command === 'auto') {
		const on = option(interaction, 'bat') === 'true';
		setAuto(discordUserId, on);
		await editOriginal(interaction.token, {
			embeds: [
				embed(
					on ? 'Đã bật tự động' : 'Đã tắt tự động',
					on ? 'Mỗi 30 phút bot tự quét quest còn thiếu cho bạn.' : 'Bot chỉ chạy khi bạn gọi `/run`.',
					on ? 0x57f287 : 0xfaa61a,
				),
			],
		});
		return;
	}
}

export async function handleInteraction(interaction: GatewayInteraction): Promise<void> {
	try {
		// MODAL_SUBMIT
		if (interaction.type === 5) {
			if (interaction.data?.custom_id === LINK_MODAL) await handleLinkModal(interaction);
			if (interaction.data?.custom_id === PROXY_MODAL) await handleProxyModal(interaction);
			return;
		}

		// Nút bấm trên tin nhắn quest ẩn.
		if (interaction.type === 3) {
			if (isHiddenButton(interaction.data?.custom_id ?? '')) await handleHiddenButton(interaction);
			return;
		}
		if (interaction.type !== 2) return;

		const command = (interaction.data?.name ?? '') as CommandName;

		if (command === 'help') {
			await say(
				interaction,
				'Discord Quest Auto',
				[
					'`/link` dán token tài khoản (chỉ bạn thấy)',
					'`/quests` xem quest và tiến trình',
					'`/run [quest]` làm quest, tiến trình hiện ngay trong tin nhắn',
					'`/stop` dừng lượt đang chạy',
					'`/claim` nhận thưởng quest đã xong',
					'`/status` trạng thái và log gần nhất',
					'`/auto` bật hoặc tắt quét mỗi 30 phút',
					'`/unlink` gỡ tài khoản',
					'',
					'Quest chạy tuần tự, mỗi request cách nhau 1.5–3 giây.',
				].join('\n'),
			);
			return;
		}

		if (command === 'link') {
			const existing = getAccount(userIdOf(interaction) ?? '');
			if (existing) {
				await say(
					interaction,
					'Đã liên kết rồi',
					`Đang dùng tài khoản **${existing.username}**. Gỡ bằng \`/unlink\` nếu muốn đổi.`,
					0xfaa61a,
				);
				return;
			}
			await replyInteraction(interaction.id, interaction.token, {
				type: 9,
				data: {
					custom_id: LINK_MODAL,
					title: 'Liên kết tài khoản Discord',
					components: [
						{
							type: 1,
							components: [
								{
									type: 4,
									custom_id: 'token',
									label: 'Token tài khoản',
									style: 2,
									min_length: 20,
									max_length: 200,
									placeholder: 'Dán token, bot không hiện lại token này',
									required: true,
								},
							],
						},
					],
				},
			});
			return;
		}

		if (command === 'unlink') {
			const removed = unlinkAccount(userIdOf(interaction) ?? '');
			await say(
				interaction,
				removed ? 'Đã gỡ liên kết' : 'Chưa có gì để gỡ',
				removed ? `Tài khoản **${removed.username}** đã được gỡ khỏi bot.` : 'Bạn chưa `/link` tài khoản nào.',
				removed ? 0x57f287 : 0xfaa61a,
			);
			return;
		}

		// Các lệnh cần gọi Discord API → defer trước rồi sửa tin nhắn sau.
		await replyInteraction(interaction.id, interaction.token, { type: 5, data: { flags: EPHEMERAL } });
		await handleDeferredCommand(interaction, command);
	} catch (error) {
		logger.error(`Xử lý ${interaction.data?.name ?? 'interaction'} lỗi: ${(error as Error).message}`);
	}
}

export { tokenIdFor };
