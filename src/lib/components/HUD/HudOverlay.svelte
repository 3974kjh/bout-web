<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { goto } from '$app/navigation';
	import { playUiBossWarning, playUiModalOpen } from '$lib/audio/sfx';
	import { EventBus } from '$lib/game/bridge/EventBus';
	import { InputManager } from '$lib/game/core/InputManager';
	import { inputSettings } from '$lib/stores/inputSettings';
	import {
		getUpgradePickInfo,
		rarityGradePoints,
		type UpgradeCardInfo
	} from '$lib/game/systems/UpgradeSystem';
	import { computeRunScore, VICTORY_SURVIVAL_SECONDS } from '$lib/game/constants/GameConfig';
	import { getShopSettingsForGame, refreshShopSettingsForGame } from '$lib/game/shopGameCache';
	import { appendRankRunRecordForUser } from '$lib/storage/userGameStorage';
	import AudioSettingsModal from '$lib/components/AudioSettingsModal.svelte';
	import InputSettingsModal from '$lib/components/InputSettingsModal.svelte';
	import HudEvoMiniPreview from '$lib/components/HUD/HudEvoMiniPreview.svelte';
	import TouchControls from '$lib/components/HUD/TouchControls.svelte';
	import DefenseMapOverlay from '$lib/components/HUD/DefenseMapOverlay.svelte';
	import './game-ui.css';
	import { locale, translate as tr, numberLocaleTag } from '$lib/i18n';
	import type { MechBase } from '$lib/domain/types';
	import type { DefenseHudState } from '$lib/game/constants/DefenseConfig';

	let { mode = 'survival' }: { mode?: 'survival' | 'defense' } = $props();
	const isDefense = $derived(mode === 'defense');

	const MECH_BASES: MechBase[] = [
		'hypersuit',
		'azonas-v',
		'geren',
		'expressive',
		'soldier',
		'cyberpunk-human',
		'neon-human'
	];
	function coerceMechBase(x: unknown): MechBase {
		return typeof x === 'string' && (MECH_BASES as readonly string[]).includes(x)
			? (x as MechBase)
			: 'hypersuit';
	}

	// ── 미니맵 ──────────────────────────────────────────────────────────────────
	let minimapCanvas: HTMLCanvasElement | undefined = $state(undefined);
	const MMAP_SIZE = 160;
	const MMAP_RES = 320; // 표시 크기보다 높은 해상도로 그려 흐릿하지 않게

	// ── 캐릭터 진화 프리뷰 (정비소 기체 · Three.js) ────────────────────────────
	let mechBase = $state<MechBase>(getShopSettingsForGame().mechBase);

	interface MinimapData {
		player: { x: number; z: number; fx: number; fz: number };
		monsters: { x: number; z: number; isBoss: boolean; isFlying?: boolean }[];
		bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
		viewport: { x: number; z: number; halfW: number; halfD: number };
		loot?: { kind: 'health' | 'card'; x: number; z: number }[];
		defense?: {
			core: { x: number; z: number };
			turrets: { x: number; z: number; kind: string }[];
			walls: { ax: number; az: number; bx: number; bz: number }[];
			pads: { x: number; z: number }[];
			spawnDirs: number[];
			phase: 'waiting' | 'wave';
		};
	}

	function drawMinimap(data: MinimapData): void {
		if (!minimapCanvas) return;
		const ctx = minimapCanvas.getContext('2d');
		if (!ctx) return;
		ctx.setTransform(MMAP_RES / MMAP_SIZE, 0, 0, MMAP_RES / MMAP_SIZE, 0, 0);

		const { bounds, player, monsters, viewport, loot = [] } = data;
		const mapW = bounds.maxX - bounds.minX;
		const mapD = bounds.maxZ - bounds.minZ;
		const scaleX = MMAP_SIZE / mapW;
		const scaleZ = MMAP_SIZE / mapD;

		const wx = (wx: number) => (wx - bounds.minX) * scaleX;
		const wz = (wz: number) => (wz - bounds.minZ) * scaleZ;

		// 배경
		ctx.fillStyle = 'rgba(10, 12, 20, 0.88)';
		ctx.fillRect(0, 0, MMAP_SIZE, MMAP_SIZE);

		// 뷰포트 직사각형
		const vx0 = wx(viewport.x - viewport.halfW);
		const vz0 = wz(viewport.z - viewport.halfD);
		const vw = viewport.halfW * 2 * scaleX;
		const vd = viewport.halfD * 2 * scaleZ;
		ctx.strokeStyle = 'rgba(255,255,255,0.25)';
		ctx.lineWidth = 1;
		ctx.strokeRect(vx0, vz0, vw, vd);

		// 맵 아이템 (체력 포션 / 카드 보급)
		for (const L of loot) {
			const lx = wx(L.x);
			const lz = wz(L.z);
			if (L.kind === 'health') {
				ctx.beginPath();
				ctx.arc(lx, lz, 2.4, 0, Math.PI * 2);
				ctx.fillStyle = '#33ff99';
				ctx.fill();
				ctx.strokeStyle = 'rgba(255,255,255,0.5)';
				ctx.lineWidth = 0.6;
				ctx.stroke();
			} else {
				ctx.fillStyle = '#aa66ff';
				ctx.fillRect(lx - 2.5, lz - 2.5, 5, 5);
				ctx.strokeStyle = 'rgba(255,255,255,0.45)';
				ctx.lineWidth = 0.6;
				ctx.strokeRect(lx - 2.5, lz - 2.5, 5, 5);
			}
		}

		// 코어 디펜스: 패드/벽/타워/코어/스폰 방향
		if (data.defense) {
			const d = data.defense;
			for (const pad of d.pads) {
				ctx.beginPath();
				ctx.arc(wx(pad.x), wz(pad.z), 3.4, 0, Math.PI * 2);
				ctx.strokeStyle = 'rgba(255,170,51,0.75)';
				ctx.lineWidth = 1.2;
				ctx.stroke();
			}
			ctx.strokeStyle = '#7fa8c9';
			ctx.lineWidth = 2.4;
			for (const w of d.walls) {
				ctx.beginPath();
				ctx.moveTo(wx(w.ax), wz(w.az));
				ctx.lineTo(wx(w.bx), wz(w.bz));
				ctx.stroke();
			}
			for (const t of d.turrets) {
				ctx.fillStyle =
					t.kind === 'ground' ? '#ff8830' : t.kind === 'antiair' ? '#33ccff' : '#bb66ff';
				ctx.fillRect(wx(t.x) - 2.6, wz(t.z) - 2.6, 5.2, 5.2);
			}
			// 스폰 방향 경고 (준비 단계에서 더 진하게)
			for (const dir of d.spawnDirs) {
				const sx = wx(Math.cos(dir) * 66);
				const sz = wz(Math.sin(dir) * 66);
				ctx.beginPath();
				ctx.arc(sx, sz, d.phase === 'waiting' ? 5 : 3.4, 0, Math.PI * 2);
				ctx.fillStyle =
					d.phase === 'waiting' ? 'rgba(255,60,60,0.85)' : 'rgba(255,60,60,0.4)';
				ctx.fill();
			}
			ctx.beginPath();
			ctx.arc(wx(d.core.x), wz(d.core.z), 5, 0, Math.PI * 2);
			ctx.fillStyle = '#00d5ff';
			ctx.fill();
			ctx.strokeStyle = '#ffffff';
			ctx.lineWidth = 1.2;
			ctx.stroke();
		}

		// 적 (빨간 점, 비행은 보라 다이아몬드)
		for (const m of monsters) {
			const mx = wx(m.x),
				mz = wz(m.z);
			if (m.isFlying) {
				ctx.beginPath();
				ctx.moveTo(mx, mz - 4);
				ctx.lineTo(mx + 3.4, mz);
				ctx.lineTo(mx, mz + 4);
				ctx.lineTo(mx - 3.4, mz);
				ctx.closePath();
				ctx.fillStyle = '#bb66ff';
				ctx.fill();
				continue;
			}
			ctx.beginPath();
			ctx.arc(mx, mz, m.isBoss ? 4 : 2.5, 0, Math.PI * 2);
			ctx.fillStyle = m.isBoss ? '#ff4400' : '#ff2222';
			ctx.fill();
		}

		// 플레이어 (밝은 삼각형 방향 표시)
		const px = wx(player.x),
			pz = wz(player.z);
		const angle = Math.atan2(player.fx, -player.fz);
		ctx.save();
		ctx.translate(px, pz);
		ctx.rotate(angle);
		ctx.beginPath();
		ctx.moveTo(0, -5);
		ctx.lineTo(3.5, 4);
		ctx.lineTo(-3.5, 4);
		ctx.closePath();
		ctx.fillStyle = '#00eeff';
		ctx.fill();
		ctx.restore();

		// 테두리
		ctx.strokeStyle = 'rgba(0, 200, 255, 0.4)';
		ctx.lineWidth = 1.5;
		ctx.strokeRect(0, 0, MMAP_SIZE, MMAP_SIZE);
	}

	// ── 기본 스탯 ───────────────────────────────────────────────────────────────
	let hp = $state(150);
	let maxHp = $state(150);

	/** 획득 카드(id별) — 표시 레벨 = 동일 id 선택 시 등급 점수(커먼1/레어2/에픽3) 합 */
	type PickedEntry = { emoji: string; name: string; points: number };
	let pickedById = $state<Record<string, PickedEntry>>({});
	const pickedRows = $derived(
		Object.entries(pickedById)
			.map(([id, v]) => ({ id, emoji: v.emoji, name: v.name, points: v.points }))
			.sort((a, b) => b.points - a.points || a.name.localeCompare(b.name))
	);

	// ── 생존 시간 / 승리 목표(15분) 카운트다운 ─────────────────────────────────────────────
	let survivalSeconds = $state(0);
	function fmtMMSS(totalSec: number): string {
		const s = Math.max(0, Math.floor(totalSec));
		const m = Math.floor(s / 60);
		const r = s % 60;
		return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
	}
	/** 경과는 floor(초), 남은 시간은 ceil(목표−경과)초 — 목표는 VICTORY_SURVIVAL_SECONDS */
	const elapsedWholeSec = $derived(Math.floor(Math.max(0, survivalSeconds)));
	const remainingWholeSec = $derived(
		Math.max(0, Math.ceil(VICTORY_SURVIVAL_SECONDS - survivalSeconds - Number.EPSILON))
	);
	/** 상단 중앙: 목표까지 남은 시간 (20:00 → 00:00) */
	const countdownDisplay = $derived(fmtMMSS(remainingWholeSec));
	/** 경과 생존 시간 */
	const elapsedDisplay = $derived(fmtMMSS(elapsedWholeSec));

	type BossKillKey = 'bear' | 'wolf' | 'dragon' | 'tiger' | 'ironlord';
	type GameOverDetail = {
		victory: boolean;
		survivalTime: number;
		level: number;
		normalKills: number;
		bosses: Record<BossKillKey, number>;
		scoreTotal: number;
		scoreBoss: number;
		scoreLevel: number;
		scoreTime: number;
		waveBossCount: number;
	};
	let killNormal = $state(0);
	let killBosses = $state<Record<BossKillKey, number>>({
		bear: 0,
		wolf: 0,
		dragon: 0,
		tiger: 0,
		ironlord: 0
	});

	// ── 경험치 & 레벨 ───────────────────────────────────────────────────────────
	let level = $state(1);
	let expProg = $state(0);

	// ── 알림 & 특수 상태 ─────────────────────────────────────────────────────────
	let bossAlert = $state(false);
	let bossCleared = $state(false);
	let gameOver = $state(false);
	let goDetail = $state<GameOverDetail | null>(null);
	let killStreak = $state(0);
	let killStreakVisible = $state(false);
	let killStreakTimer = 0;

	// ── 레벨업 / 발판 보급 카드 선택 ─────────────────────────────────────────────
	let showCards = $state(false);
	let cards: UpgradeCardInfo[] = $state([]);
	let levelUpNum = $state(1);
	type CardModalKind = 'idle' | 'levelup' | 'supply';
	let cardModalKind = $state<CardModalKind>('idle');
	let levelUpNumForModal = $state(1);
	const numLoc = $derived(numberLocaleTag($locale));
	const cardModalTitle = $derived(
		cardModalKind === 'levelup'
			? tr($locale, 'hud.levelUpTitle', { level: String(levelUpNumForModal) })
			: cardModalKind === 'supply'
				? tr($locale, 'hud.supplyTitle')
				: ''
	);
	const cardPickHint = $derived(
		cardModalKind === 'levelup'
			? tr($locale, 'hud.cardPickHint')
			: cardModalKind === 'supply'
				? tr($locale, 'hud.supplyHint')
				: ''
	);
	/** 카드 모달이 열릴 때마다 증가 — 등장 Y축 회전 애니 재생 */
	let cardAnimEpoch = $state(0);

	// ── ESC 일시정지 ───────────────────────────────────────────────────────────
	let pauseOpen = $state(false);
	let audioSettingsOpen = $state(false);
	let inputSettingsOpen = $state(false);

	let prevPauseOpen = false;
	$effect(() => {
		if (pauseOpen && !prevPauseOpen) playUiModalOpen();
		prevPauseOpen = pauseOpen;
	});

	let prevShowCards = false;
	$effect(() => {
		if (showCards && !prevShowCards) playUiModalOpen();
		prevShowCards = showCards;
	});

	let prevGameOver = false;
	$effect(() => {
		if (gameOver && !prevGameOver) playUiModalOpen();
		prevGameOver = gameOver;
	});

	function togglePause(): void {
		if (gameOver || showCards) return;
		pauseOpen = !pauseOpen;
		EventBus.emit('game-pause-set', { paused: pauseOpen });
	}

	function resumeGame(): void {
		audioSettingsOpen = false;
		inputSettingsOpen = false;
		pauseOpen = false;
		EventBus.emit('game-pause-set', { paused: false });
	}

	function goMenu(): void {
		audioSettingsOpen = false;
		inputSettingsOpen = false;
		pauseOpen = false;
		EventBus.emit('game-pause-set', { paused: false });
		goto('/');
	}

	// ── 파생 ────────────────────────────────────────────────────────────────────
	const hpPct = $derived(maxHp > 0 ? (hp / maxHp) * 100 : 0);

	// ── 타이머 ──────────────────────────────────────────────────────────────────
	let bossAlertTimer = 0;
	let bossClearedTimer = 0;

	// ── 키보드: 일시정지 / 카드 선택 ────────────────────────────────────────
	// ── 코어 디펜스 ─────────────────────────────────────────────────────────────
	type DefenseState = DefenseHudState;
	let defenseState = $state<DefenseState | null>(null);
	let defenseBanner = $state('');
	let defenseBannerTimer = 0;
	let defenseToast = $state('');
	let defenseToastTimer = 0;
	// 코인 획득 시 칩 팝 피드백
	let defenseCoinPop = $state(false);
	let prevDefenseCoins: number | null = null;
	let defenseCoinPopTimer = 0;
	$effect(() => {
		const coins = defenseState?.coins;
		if (coins === undefined) return;
		if (prevDefenseCoins !== null && coins > prevDefenseCoins) {
			defenseCoinPop = true;
			clearTimeout(defenseCoinPopTimer);
			defenseCoinPopTimer = window.setTimeout(() => (defenseCoinPop = false), 380);
		}
		prevDefenseCoins = coins;
	});

	function showDefenseBanner(text: string, ms = 3200): void {
		defenseBanner = text;
		clearTimeout(defenseBannerTimer);
		defenseBannerTimer = window.setTimeout(() => (defenseBanner = ''), ms);
	}
	function dirNames(dirs: number[]): string {
		const names = dirs.map((d) => {
			const x = Math.cos(d);
			const z = Math.sin(d);
			if (Math.abs(z) >= Math.abs(x)) return tr($locale, z < 0 ? 'defense.dirN' : 'defense.dirS');
			return tr($locale, x > 0 ? 'defense.dirE' : 'defense.dirW');
		});
		return [...new Set(names)].join('·');
	}
	function onDefenseState(...args: unknown[]): void {
		defenseState = args[0] as DefenseState;
	}
	function onDefenseFeedback(...args: unknown[]): void {
		const kind = (args[0] as { kind: string }).kind;
		const key =
			'defense.fb' + kind.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join('');
		defenseToast = tr($locale, key);
		clearTimeout(defenseToastTimer);
		defenseToastTimer = window.setTimeout(() => (defenseToast = ''), 2200);
	}
	function onDefenseWaveStart(...args: unknown[]): void {
		const d = args[0] as { wave: number; spawnDirs: number[] };
		showDefenseBanner(
			tr($locale, 'defense.waveStart', { wave: d.wave }) +
				' ' +
				tr($locale, 'defense.incomingFrom', { dirs: dirNames(d.spawnDirs) })
		);
	}
	function onDefenseWaveClear(...args: unknown[]): void {
		const d = args[0] as { wave: number; reward: number; noDamageBonus: number };
		showDefenseBanner(
			tr($locale, 'defense.waveClear', { wave: d.wave, reward: d.reward }) +
				(d.noDamageBonus > 0
					? ' ' + tr($locale, 'defense.noDamageBonus', { bonus: d.noDamageBonus })
					: '')
		);
	}
	function formatDefenseTime(sec: number): string {
		const m = Math.floor(sec / 60);
		return `${m}:${String(sec % 60).padStart(2, '0')}`;
	}
	const defenseMapView = $derived(
		isDefense && defenseState?.phase === 'waiting' && defenseState?.view === 'map'
	);

	function onKeydown(e: KeyboardEvent): void {
		if (e.code === 'Escape') {
			if (gameOver || showCards) return;
			if (audioSettingsOpen) {
				e.preventDefault();
				audioSettingsOpen = false;
				return;
			}
			if (inputSettingsOpen) {
				e.preventDefault();
				inputSettingsOpen = false;
				return;
			}
			e.preventDefault();
			togglePause();
			return;
		}
		if (isDefense && !showCards && !gameOver && !pauseOpen && defenseState?.phase === 'waiting') {
			// 대기 상태: M으로 설치/진입 보기 전환, Enter로 라운드 시작 (맵 모드 Enter는 오버레이가 처리)
			if (e.code === 'KeyM') {
				EventBus.emit('defense-view-mode', {
					view: defenseState.view === 'map' ? 'enter' : 'map'
				});
				return;
			}
			if (e.code === 'Enter' && defenseState.view === 'enter' && !e.repeat) {
				EventBus.emit('defense-start-round');
				return;
			}
		}
		if (!showCards) return;
		if (e.code === 'Digit1' || e.key === '1') selectCard(0);
		else if (e.code === 'Digit2' || e.key === '2') selectCard(1);
		else if (e.code === 'Digit3' || e.key === '3') selectCard(2);
	}

	function selectCard(idx: number): void {
		if (!cards[idx]) return;
		showCards = false;
		EventBus.emit('upgrade-chosen', { id: cards[idx].id });
	}

	// ── EventBus 핸들러 ─────────────────────────────────────────────────────────
	function onHpUpdate(...args: unknown[]): void {
		const d = args[0] as { hp: number; maxHp: number };
		hp = d.hp;
		maxHp = d.maxHp;
	}
	function onUpgradePicked(...args: unknown[]): void {
		const { id } = args[0] as { id: string };
		const info = getUpgradePickInfo(id);
		if (!info) return;
		const add = rarityGradePoints(info.rarity);
		const cur = pickedById[id];
		pickedById = {
			...pickedById,
			[id]: cur
				? { emoji: cur.emoji, name: cur.name, points: cur.points + add }
				: { emoji: info.emoji, name: info.name, points: add }
		};
	}
	function onMonsterCount(..._args: unknown[]): void {
		// 적 수 표시 제거 — 이벤트만 수신
	}
	function onSurvivalTimeUpdate(...args: unknown[]): void {
		survivalSeconds = (args[0] as { seconds: number }).seconds;
	}
	function onKillStatsUpdate(...args: unknown[]): void {
		const d = args[0] as { normal: number; bosses: Record<BossKillKey, number> };
		killNormal = d.normal;
		killBosses = { ...d.bosses };
	}
	function onExpUpdate(...args: unknown[]): void {
		const d = args[0] as { level: number; progress: number };
		level = d.level;
		expProg = d.progress;
	}
	function onLevelUp(...args: unknown[]): void {
		const d = args[0] as { level: number; cards: UpgradeCardInfo[] };
		levelUpNum = d.level;
		cards = d.cards;
		levelUpNumForModal = d.level;
		cardModalKind = 'levelup';
		cardAnimEpoch++;
		showCards = true;
	}
	function onFieldCardOffer(...args: unknown[]): void {
		const d = args[0] as { cards: UpgradeCardInfo[] };
		cards = d.cards;
		cardModalKind = 'supply';
		cardAnimEpoch++;
		showCards = true;
	}
	function onBossIncoming(): void {
		playUiBossWarning();
		bossAlert = true;
		bossCleared = false;
		clearTimeout(bossAlertTimer);
		bossAlertTimer = window.setTimeout(() => {
			bossAlert = false;
		}, 4000);
	}
	function onBossCleared(): void {
		bossAlert = false;
		bossCleared = true;
		clearTimeout(bossClearedTimer);
		bossClearedTimer = window.setTimeout(() => {
			bossCleared = false;
		}, 3500);
	}
	function onGameOver(...args: unknown[]): void {
		const d = args[0] as
			| {
					victory?: boolean;
					survivalTime?: number;
					bossCount?: number;
					level?: number;
					normalKills?: number;
					bosses?: Record<BossKillKey, number>;
					scoreTotal?: number;
					scoreBoss?: number;
					scoreLevel?: number;
					scoreTime?: number;
					mechBase?: unknown;
					mode?: string;
					coreDestroyed?: boolean;
			  }
			| undefined;
		const surv = Math.floor(d?.survivalTime ?? survivalSeconds);
		const lv = d?.level ?? level;
		const norm = d?.normalKills ?? killNormal;
		const bosses: Record<BossKillKey, number> = d?.bosses ? { ...d.bosses } : { ...killBosses };
		const sc =
			d?.scoreTotal != null
				? {
						total: d.scoreTotal,
						partBoss: d.scoreBoss ?? 0,
						partLevel: d.scoreLevel ?? 0,
						partTime: d.scoreTime ?? 0
					}
				: computeRunScore({ level: lv, survivalSeconds: surv, bossKills: bosses });
		goDetail = {
			victory: d?.victory === true,
			survivalTime: surv,
			level: lv,
			normalKills: norm,
			bosses,
			scoreTotal: sc.total,
			scoreBoss: sc.partBoss,
			scoreLevel: sc.partLevel,
			scoreTime: sc.partTime,
			waveBossCount: d?.bossCount ?? 0
		};
		// 코어 디펜스 프로토타입은 서바이벌 랭킹에 기록하지 않는다
		if (d?.mode !== 'defense')
			void appendRankRunRecordForUser({
			mechBase: coerceMechBase(d?.mechBase),
			scoreTotal: sc.total,
			scoreBoss: sc.partBoss,
			scoreLevel: sc.partLevel,
			scoreTime: sc.partTime,
			level: lv,
			survivalTime: surv,
			normalKills: norm,
				bossCount: d?.bossCount ?? 0
			});
		if (d?.coreDestroyed) showDefenseBanner(tr($locale, 'defense.coreDestroyed'), 4000);
		gameOver = true;
		pauseOpen = false;
		EventBus.emit('game-pause-set', { paused: false });
	}
	function onMinimapUpdate(...args: unknown[]): void {
		drawMinimap(args[0] as MinimapData);
	}
	function onKillStreak(...args: unknown[]): void {
		killStreak = (args[0] as { streak: number }).streak;
		killStreakVisible = true;
		clearTimeout(killStreakTimer);
		killStreakTimer = window.setTimeout(() => {
			killStreakVisible = false;
		}, 2500);
	}

	function restart(): void {
		gameOver = false;
		bossAlert = false;
		bossCleared = false;
		showCards = false;
		pauseOpen = false;
		goDetail = null;
		killNormal = 0;
		killBosses = { bear: 0, wolf: 0, dragon: 0, tiger: 0, ironlord: 0 };
		pickedById = {};
		cardModalKind = 'idle';
		EventBus.emit('game-pause-set', { paused: false });
		EventBus.emit('restart-game');
	}

	function goShop(): void {
		void goto('/shop');
	}

	/** IDB 정비소 설정과 HUD 프리뷰 동기화 (첫 진입·재시작 공통) */
	function syncMechBaseFromShop(): void {
		void refreshShopSettingsForGame().then(() => {
			mechBase = coerceMechBase(getShopSettingsForGame().mechBase);
		});
	}

	function onRestartShopSync(): void {
		syncMechBaseFromShop();
	}

	const inputManager = new InputManager();
	let gamepadRafId = 0;

	function tickGamepad(): void {
		inputManager.update($inputSettings);
		if (inputManager.pauseJustDown()) {
			togglePause();
		}
		if (inputManager.backJustDown()) {
			goMenu();
		}
		if (showCards) {
			if (inputManager.cardSelect1JustDown()) selectCard(0);
			else if (inputManager.cardSelect2JustDown()) selectCard(1);
			else if (inputManager.cardSelect3JustDown()) selectCard(2);
		}
		gamepadRafId = requestAnimationFrame(tickGamepad);
	}

	onMount(() => {
		syncMechBaseFromShop();
		EventBus.on('restart-game', onRestartShopSync);
		EventBus.on('hp-update', onHpUpdate);
		EventBus.on('monster-count-update', onMonsterCount);
		EventBus.on('survival-time-update', onSurvivalTimeUpdate);
		EventBus.on('exp-update', onExpUpdate);
		EventBus.on('level-up', onLevelUp);
		EventBus.on('field-card-offer', onFieldCardOffer);
		EventBus.on('boss-incoming', onBossIncoming);
		EventBus.on('boss-cleared', onBossCleared);
		EventBus.on('game-over', onGameOver);
		EventBus.on('minimap-update', onMinimapUpdate);
		EventBus.on('kill-stats-update', onKillStatsUpdate);
		EventBus.on('kill-streak', onKillStreak);
		EventBus.on('upgrade-picked', onUpgradePicked);
		if (isDefense) {
			EventBus.on('defense-state', onDefenseState);
			EventBus.on('defense-feedback', onDefenseFeedback);
			EventBus.on('defense-wave-start', onDefenseWaveStart);
			EventBus.on('defense-wave-clear', onDefenseWaveClear);
		}
		window.addEventListener('keydown', onKeydown);
		gamepadRafId = requestAnimationFrame(tickGamepad);
	});
	onDestroy(() => {
		EventBus.off('restart-game', onRestartShopSync);
		EventBus.off('hp-update', onHpUpdate);
		EventBus.off('monster-count-update', onMonsterCount);
		EventBus.off('survival-time-update', onSurvivalTimeUpdate);
		EventBus.off('exp-update', onExpUpdate);
		EventBus.off('level-up', onLevelUp);
		EventBus.off('field-card-offer', onFieldCardOffer);
		EventBus.off('boss-incoming', onBossIncoming);
		EventBus.off('boss-cleared', onBossCleared);
		EventBus.off('game-over', onGameOver);
		EventBus.off('minimap-update', onMinimapUpdate);
		EventBus.off('kill-stats-update', onKillStatsUpdate);
		EventBus.off('kill-streak', onKillStreak);
		EventBus.off('upgrade-picked', onUpgradePicked);
		EventBus.off('defense-state', onDefenseState);
		EventBus.off('defense-feedback', onDefenseFeedback);
		EventBus.off('defense-wave-start', onDefenseWaveStart);
		EventBus.off('defense-wave-clear', onDefenseWaveClear);
		window.removeEventListener('keydown', onKeydown);
		cancelAnimationFrame(gamepadRafId);
		inputManager.destroy();
		clearTimeout(bossAlertTimer);
		clearTimeout(bossClearedTimer);
	});
</script>

<div
	class={[
		'hud',
		{
			defense: isDefense,
			'defense-map': defenseMapView,
			'defense-waiting':
				isDefense && defenseState?.phase === 'waiting' && !defenseMapView
		}
	]}
>
	<!-- ── HP 위험 비넷 (HP 30% 이하) ─────────────────────────────────────── -->
	{#if hpPct < 30}
		<div class="danger-vignette" style="opacity:{(1 - hpPct / 30) * 0.75};"></div>
	{/if}

	<!-- ── 킬 스트릭 ────────────────────────────────────────────────────────── -->
	{#if killStreakVisible}
		<div class="streak-banner">{killStreak} {tr($locale, 'hud.streak')}</div>
	{/if}

	<!-- ── 상단 HUD ─────────────────────────────────────────────────────────── -->
	<div class="hud-top">
		<!-- 왼쪽: 캐릭터 진화 프리뷰 -->
		<div class="left-panel">
			<div class="left-panel-main">
				<div class="left-evo-column">
					<div class="evo-hp-block">
						<div class="evo-hp-label">HP{#if isDefense} · Lv.{level}{/if}</div>
						<div class="evo-hp-values">
							<span class="evo-hp-cur">{hp}</span>
							<span class="evo-hp-sep">/</span>
							<span class="evo-hp-max">{maxHp}</span>
						</div>
						<div class="g-bar evo-hp-bar" aria-hidden="true">
							<div
								class={['g-bar-fill', 'hp', { low: hpPct < 30 }]}
								style="width:{Math.max(0, Math.min(100, hpPct))}%;"
							></div>
						</div>
						<div class="char-exp" aria-hidden="true">
							<span class="char-exp-label">EXP</span>
							<div class="g-bar char-exp-bar">
								<div class="g-bar-fill" style="width:{expProg * 100}%;"></div>
							</div>
						</div>
					</div>
					<div class="evo-wrap">
						{#key mechBase}
							<HudEvoMiniPreview {mechBase} {level} />
						{/key}
						<div class="evo-label">Lv.{level}</div>
					</div>
				</div>
				{#if pickedRows.length > 0}
					<div class="picked-cards-grid" aria-label={tr($locale, 'hud.pickedUpgradesAria')}>
						{#each pickedRows as row (row.id)}
							<span
								class="card-chip"
								title={tr($locale, 'hud.chipTitle', { name: row.name, points: row.points })}
							>
								<span class="chip-emoji">{row.emoji}</span>
								<span class="chip-lv">Lv.{row.points}</span>
							</span>
						{/each}
					</div>
				{/if}
			</div>
		</div>

		<!-- 가운데: 남은 목표 시간 + 경과 생존 -->
		<div class="center-panel">
			<div class="time-display">{countdownDisplay}</div>
			<div class="time-label">{tr($locale, 'hud.timeRemaining')}</div>
			<div class="time-elapsed-row" aria-label={tr($locale, 'hud.elapsedAria')}>
				<span class="time-elapsed-label">{tr($locale, 'hud.elapsed')}</span>
				<span class="time-elapsed-value">{elapsedDisplay}</span>
			</div>
			<div class="kill-stats" aria-label={tr($locale, 'hud.killStatsAria')}>
				<div class="kill-stats-boss">
					<span class="ks-head">{tr($locale, 'hud.boss')}</span>
					<span class="ks-segs">
						<span title={tr($locale, 'hud.bossBearTitle')}
							>{tr($locale, 'hud.bossBear')} {killBosses.bear}</span
						>
						<span class="ks-dot">·</span>
						<span title={tr($locale, 'hud.bossWolfTitle')}
							>{tr($locale, 'hud.bossWolf')} {killBosses.wolf}</span
						>
						<span class="ks-dot">·</span>
						<span title={tr($locale, 'hud.bossDragonTitle')}
							>{tr($locale, 'hud.bossDragon')} {killBosses.dragon}</span
						>
						<span class="ks-dot">·</span>
						<span title={tr($locale, 'hud.bossTigerTitle')}
							>{tr($locale, 'hud.bossTiger')} {killBosses.tiger}</span
						>
						<span class="ks-dot">·</span>
						<span title={tr($locale, 'hud.bossIronlordTitle')}
							>{tr($locale, 'hud.bossIronlord')} {killBosses.ironlord}</span
						>
					</span>
				</div>
				<div class="kill-stats-norm">
					{tr($locale, 'hud.normalMonsters')} <strong>{killNormal}</strong>
				</div>
			</div>
		</div>

		<!-- 오른쪽: 미니맵 -->
		<div class="right-panel">
			<div class="minimap-wrap">
				<canvas
					bind:this={minimapCanvas}
					width={MMAP_RES}
					height={MMAP_RES}
					class="minimap-canvas"
				></canvas>
				<div class="minimap-label">MAP</div>
			</div>
		</div>
	</div>

	<!-- ── 바닥 EXP 바 ──────────────────────────────────────────────────────── -->
	<div class="exp-bar-wrap">
		<div class="exp-bar-fill" style="width:{expProg * 100}%;"></div>
		<span class="exp-label">EXP</span>
	</div>

	<!-- ── BOSS 알림 ────────────────────────────────────────────────────────── -->
	{#if bossAlert}
		<div class="boss-banner"><span class="boss-text">{tr($locale, 'hud.bossIncoming')}</span></div>
	{/if}
	{#if bossCleared}
		<div class="cleared-banner">
			<span class="cleared-text">{tr($locale, 'hud.bossDefeated')}</span>
		</div>
	{/if}

	<TouchControls
		visible={!pauseOpen && !showCards && !gameOver && !defenseMapView}
		onPause={togglePause}
		defense={isDefense}
	/>

	<!-- ── 코어 디펜스: 대기 상태 2D 맵 설치 모드 ─────────────────────────── -->
	{#if isDefense && defenseState && defenseMapView && !gameOver}
		<DefenseMapOverlay defense={defenseState} onPause={togglePause} />
	{/if}

	<!-- ── 코어 디펜스 패널 (라운드 중 / 맵 진입 모드) ─────────────────────── -->
	{#if isDefense && defenseState && !defenseMapView}
		<div class="defense-top g-panel">
			<div class="defense-core-row">
				<span class="defense-core-label">
					<i class="g-core-ic"></i>{tr($locale, 'defense.core')}
				</span>
				<div class="g-bar defense-core-bar">
					<div
						class={[
							'g-bar-fill',
							{
								low:
									defenseState.coreMaxHp > 0 &&
									defenseState.coreHp / defenseState.coreMaxHp < 0.3
							}
						]}
						style="width:{Math.max(
							0,
							Math.min(100, (defenseState.coreHp / defenseState.coreMaxHp) * 100)
						)}%;"
					></div>
				</div>
				<span
					class={[
						'defense-core-hp',
						{
							danger:
								defenseState.coreMaxHp > 0 &&
								defenseState.coreHp / defenseState.coreMaxHp < 0.3
						}
					]}>{defenseState.coreHp}/{defenseState.coreMaxHp}</span
				>
				<span class={['g-chip', { pop: defenseCoinPop }]}>
					<i class="g-coin-ic"></i><span class="g-num">{defenseState.coins}</span>
				</span>
				<span
					class={['g-chip', { over: defenseState.elapsedSec > defenseState.targetRunSec }]}
				>
					<i class="g-clock-ic"></i><span class="g-num">
						{formatDefenseTime(defenseState.elapsedSec)} / {formatDefenseTime(
							defenseState.targetRunSec
						)}
					</span>
				</span>
			</div>
			<div class="defense-wave-row">
				<span class="defense-wave-badge">
					{tr($locale, 'defense.wave', {
						wave: defenseState.wave,
						final: defenseState.finalWave
					})}
				</span>
				<span class={['defense-diff-badge', `diff-chip--${defenseState.difficulty}`]}>
					{tr(
						$locale,
						'defense.diff' +
							defenseState.difficulty.charAt(0).toUpperCase() +
							defenseState.difficulty.slice(1)
					)}
				</span>
				{#if defenseState.phase === 'waiting'}
					<span class="defense-prep">{tr($locale, 'defense.waiting')}</span>
					<span class="defense-wave-info">
						{tr($locale, 'defense.prepNext', {
							count: defenseState.enemyCount,
							flying: defenseState.flyingCount
						})}
						{#if defenseState.hasBoss}· {tr($locale, 'defense.prepBoss')}{/if}
						· {tr($locale, 'defense.incomingFrom', {
							dirs: dirNames(defenseState.spawnDirs)
						})}
					</span>
				{:else}
					<span class="defense-wave-info">
						{tr($locale, 'defense.waveLeft', { count: defenseState.remaining })}
					</span>
					{#if defenseState.overtime}
						<span class="defense-overtime">{tr($locale, 'defense.overtime')}</span>
					{/if}
				{/if}
			</div>
		</div>

		{#if defenseState.phase === 'waiting' && !gameOver && !showCards && !pauseOpen}
			<div class="defense-enter-actions">
				<button
					type="button"
					class="g-btn g-btn--secondary defense-mode-btn"
					onclick={() => EventBus.emit('defense-view-mode', { view: 'map' })}
				>
					{tr($locale, 'defense.mapInstall')}
				</button>
				<button
					type="button"
					class="g-btn g-btn--primary defense-start-btn"
					onclick={() => EventBus.emit('defense-start-round')}
				>
					<span class="g-play-ic" aria-hidden="true"></span>
					{tr($locale, 'defense.startRound', { wave: defenseState.wave })}
				</button>
			</div>
		{/if}
	{/if}

	{#if isDefense && defenseBanner}
		<div class="defense-banner">{defenseBanner}</div>
	{/if}
	{#if isDefense && defenseToast && !defenseMapView}
		<div class="defense-toast">{defenseToast}</div>
	{/if}

	<!-- ── 일시정지 (ESC) ───────────────────────────────────────────────────── -->
	{#if pauseOpen}
		<div
			class="pause-overlay"
			class:pause-overlay--blocked={audioSettingsOpen || inputSettingsOpen}
			role="dialog"
			aria-modal="true"
			aria-labelledby="pause-title"
		>
			<div class="pause-modal">
				<h2 id="pause-title">{tr($locale, 'hud.pauseTitle')}</h2>
				{#if pickedRows.length > 0}
					<div class="pause-picked" aria-label={tr($locale, 'hud.pickedUpgradesAria')}>
						{#each pickedRows as row (row.id)}
							<span class="card-chip" title={row.name}>
								<span class="chip-emoji">{row.emoji}</span>
								<span class="chip-lv">Lv.{row.points}</span>
							</span>
						{/each}
					</div>
				{/if}
				<p class="pause-hint">{tr($locale, 'hud.pauseHintEsc')}</p>
				<div class="pause-settings-row">
					<button
						type="button"
						class="pause-open-setting"
						onclick={() => (audioSettingsOpen = true)}
					>
						<span class="pause-open-setting__icn" aria-hidden="true">
							<img class="sound-img" src="/images/etc/sound.svg" alt="" width="20" height="20" />
						</span>
						<span class="pause-open-setting__label">{tr($locale, 'hud.audioSettings')}</span>
					</button>
					<button
						type="button"
						class="pause-open-setting"
						onclick={() => (inputSettingsOpen = true)}
					>
						<span class="pause-open-setting__icn" aria-hidden="true">
							<img
								class="gamepad-img"
								src="/images/etc/gamepad.svg"
								alt=""
								width="20"
								height="20"
							/>
						</span>
						<span class="pause-open-setting__label">{tr($locale, 'hud.inputSettings')}</span>
					</button>
				</div>
				<div class="pause-actions">
					<button type="button" class="pause-btn primary" onclick={resumeGame}
						>{tr($locale, 'hud.resume')}</button
					>
					<button type="button" class="pause-btn" onclick={goMenu}
						>{tr($locale, 'hud.backToMenu')}</button
					>
				</div>
			</div>
		</div>
	{/if}

	<AudioSettingsModal bind:open={audioSettingsOpen} layer="game" />
	<InputSettingsModal bind:open={inputSettingsOpen} layer="game" />

	<!-- ── 레벨업 카드 선택 ─────────────────────────────────────────────────── -->
	{#if showCards}
		<div class="card-overlay">
			<div class="card-modal">
				<div class="card-title">{cardModalTitle}</div>
				<p class="card-hint">{cardPickHint}</p>
				{#key cardAnimEpoch}
					<div class="card-row">
						{#each cards as card, i (card.id)}
							<button
								type="button"
								class="upgrade-card rarity-{card.rarity}"
								style="--card-i:{i}"
								onclick={() => selectCard(i)}
							>
								<span class="card-arcade-shine" aria-hidden="true"></span>
								<div class="card-num">[{i + 1}]</div>
								<div class="card-emoji">{card.emoji}</div>
								<div class="card-name">{card.name}</div>
								<div class="card-desc">{card.description}</div>
								<div class="card-rarity-tag">{card.rarity.toUpperCase()}</div>
							</button>
						{/each}
					</div>
				{/key}
			</div>
		</div>
	{/if}

	<!-- ── 게임 오버 ──────────────────────────────────────────────────────────── -->
	{#if gameOver && goDetail}
		<div class="overlay">
			<div class="box over go-box" class:go-victory={goDetail.victory}>
				<h2>{goDetail.victory ? tr($locale, 'hud.missionClear') : tr($locale, 'hud.gameOver')}</h2>
				<p class="go-score-line">
					{tr($locale, 'hud.totalScore')}
					<strong class="go-score-total">{goDetail.scoreTotal.toLocaleString(numLoc)}</strong>
				</p>
				<div class="go-score-grid" aria-label={tr($locale, 'hud.scoreDetailAria')}>
					<span class="go-key">{tr($locale, 'hud.scoreBoss')}</span><strong class="go-part"
						>{goDetail.scoreBoss.toLocaleString(numLoc)}</strong
					>
					<span class="go-key">{tr($locale, 'hud.scoreLevel')}</span><strong class="go-part"
						>{goDetail.scoreLevel.toLocaleString(numLoc)}</strong
					>
					<span class="go-key">{tr($locale, 'hud.scoreTime')}</span><strong class="go-part"
						>{goDetail.scoreTime.toLocaleString(numLoc)}</strong
					>
				</div>
				<p>
					{tr($locale, 'hud.survivalTime')}
					<strong
						>{String(Math.floor(goDetail.survivalTime / 60)).padStart(2, '0')}:{String(
							goDetail.survivalTime % 60
						).padStart(2, '0')}</strong
					>
					<span class="go-inline-meta">
						&nbsp;·&nbsp; {tr($locale, 'hud.levelReached')} <strong>{goDetail.level}</strong></span
					>
				</p>
				<div class="go-kill-block">
					<div class="go-kill-title">{tr($locale, 'hud.bossKillsByWave')}</div>
					<ul class="go-kill-list">
						<li>
							<span>{tr($locale, 'hud.bossBearTitle')}</span>
							<strong>{goDetail.bosses.bear}</strong>
						</li>
						<li>
							<span>{tr($locale, 'hud.bossWolfTitle')}</span>
							<strong>{goDetail.bosses.wolf}</strong>
						</li>
						<li>
							<span>{tr($locale, 'hud.bossDragonTitle')}</span>
							<strong>{goDetail.bosses.dragon}</strong>
						</li>
						<li>
							<span>{tr($locale, 'hud.bossTigerTitle')}</span>
							<strong>{goDetail.bosses.tiger}</strong>
						</li>
						<li>
							<span>{tr($locale, 'hud.bossIronlordTitle')}</span>
							<strong>{goDetail.bosses.ironlord}</strong>
						</li>
					</ul>
					<p class="go-norm-line">
						{tr($locale, 'hud.normalKills')}
						<strong>{goDetail.normalKills.toLocaleString(numLoc)}</strong>
					</p>
					{#if goDetail.waveBossCount > 0}
						<p class="go-wave-hint">
							{tr($locale, 'hud.waveBossHint', { count: goDetail.waveBossCount })}
						</p>
					{/if}
				</div>
				<div class="go-actions">
					<button type="button" class="go-btn" onclick={restart}
						>{tr($locale, 'hud.restart')}</button
					>
					<button type="button" class="go-btn go-btn-shop" onclick={goShop}
						>{tr($locale, 'hud.shop')}</button
					>
				</div>
			</div>
		</div>
	{/if}
</div>

<style>
	.hud {
		position: absolute;
		inset: 0;
		pointer-events: none;
		font-family: var(--g-font);
		color: #eee;
		z-index: 10;
	}

	/* ── 상단 ── */
	.hud-top {
		position: relative;
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		padding: calc(env(safe-area-inset-top, 0px) + 10px)
			calc(env(safe-area-inset-right, 0px) + 12px) 8px
			calc(env(safe-area-inset-left, 0px) + 12px);
	}

	.left-panel {
		min-width: 0;
		max-width: min(420px, 96vw);
		display: flex;
		flex-direction: column;
		align-items: flex-start;
	}
	.left-panel-main {
		display: flex;
		flex-direction: row;
		align-items: flex-start;
		gap: 10px;
	}
	.left-evo-column {
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 6px;
		flex-shrink: 0;
		width: max-content;
		max-width: min(100%, 200px);
	}
	.evo-hp-block {
		background: var(--g-panel);
		border: 1px solid var(--g-line);
		border-radius: var(--g-radius-sm);
		padding: 7px 11px 9px;
		box-shadow: var(--g-shadow);
		box-sizing: border-box;
	}
	.evo-hp-bar {
		margin-top: 5px;
		height: 9px;
	}
	.evo-hp-label {
		font-size: 0.52rem;
		font-weight: 800;
		letter-spacing: 0.2em;
		color: rgba(0, 200, 255, 0.65);
		margin-bottom: 2px;
	}
	.evo-hp-values {
		font-variant-numeric: tabular-nums;
		font-size: 0.95rem;
		font-weight: 800;
		letter-spacing: 0.02em;
		white-space: nowrap;
	}
	.evo-hp-cur {
		color: #7effb0;
		text-shadow: 0 0 8px rgba(0, 255, 160, 0.35);
	}
	.evo-hp-sep {
		color: rgba(180, 200, 220, 0.55);
		margin: 0 1px;
		font-weight: 600;
	}
	.evo-hp-max {
		color: rgba(220, 235, 255, 0.88);
	}

	/* 획득 카드: 7열 그리드, 넘치면 다음 행(세로 스크롤 없음) */
	.picked-cards-grid {
		display: grid;
		grid-template-columns: repeat(7, minmax(0, 1fr));
		grid-auto-rows: minmax(34px, auto);
		gap: 4px;
		width: min(100%, 278px);
		flex-shrink: 0;
		overflow: visible;
		align-content: start;
		padding: 2px 0;
		box-sizing: border-box;
	}
	.card-chip {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 1px;
		padding: 3px 2px;
		min-width: 0;
		font-size: 0.5rem;
		font-weight: 700;
		border-radius: 8px;
		background: linear-gradient(180deg, rgba(24, 48, 78, 0.9), rgba(10, 22, 40, 0.92));
		border: 1px solid var(--g-line-soft);
		box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12);
		color: #ddeeff;
		text-align: center;
		line-height: 1.1;
		pointer-events: auto;
		cursor: default;
	}
	.chip-emoji {
		font-size: 0.72rem;
		line-height: 1;
	}
	.chip-lv {
		font-variant-numeric: tabular-nums;
		color: #88ddff;
		font-size: 0.5rem;
		letter-spacing: 0.02em;
	}
	/* 뷰포트 가로 정중앙 정렬 (좌·우 패널 너비와 무관) */
	.center-panel {
		position: absolute;
		left: 50%;
		top: 12px;
		transform: translateX(-50%);
		z-index: 2;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 2px;
		width: max-content;
		max-width: min(calc(100vw - 32px), 360px);
		text-align: center;
	}
	.kill-stats {
		margin-top: 6px;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 3px;
		font-size: 0.52rem;
		font-weight: 600;
		letter-spacing: 0.04em;
		color: rgba(180, 210, 235, 0.88);
		line-height: 1.35;
		text-align: center;
	}
	.kill-stats-boss {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		align-items: baseline;
		gap: 0 4px;
		max-width: 100%;
	}
	.kill-stats .ks-head {
		color: rgba(255, 140, 80, 0.95);
		font-weight: 800;
		margin-right: 2px;
	}
	.kill-stats .ks-segs {
		display: inline;
		font-variant-numeric: tabular-nums;
	}
	.kill-stats .ks-dot {
		color: rgba(120, 160, 190, 0.55);
		margin: 0 1px;
	}
	.kill-stats-norm {
		color: rgba(160, 200, 230, 0.82);
		font-variant-numeric: tabular-nums;
	}
	.kill-stats-norm strong {
		color: #a8f0ff;
		font-weight: 800;
	}
	.time-display {
		font-size: 2.2rem;
		font-weight: 900;
		letter-spacing: 0.12em;
		color: #ffffff;
		text-shadow:
			0 0 14px rgba(0, 200, 255, 0.9),
			0 0 28px rgba(0, 120, 255, 0.5);
		font-variant-numeric: tabular-nums;
		text-align: center;
		width: 100%;
	}
	.time-label {
		font-size: 0.6rem;
		font-weight: 700;
		letter-spacing: 0.22em;
		color: rgba(0, 200, 255, 0.75);
		text-transform: uppercase;
		text-align: center;
		width: 100%;
	}
	.time-elapsed-row {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.4rem;
		margin-top: 1px;
		font-size: 0.65rem;
		font-weight: 600;
		letter-spacing: 0.08em;
		color: rgba(170, 205, 230, 0.82);
	}
	.time-elapsed-label {
		opacity: 0.88;
		text-transform: uppercase;
		font-size: 0.58rem;
		letter-spacing: 0.14em;
	}
	.time-elapsed-value {
		font-variant-numeric: tabular-nums;
		color: rgba(230, 248, 255, 0.95);
		font-weight: 800;
	}
	.right-panel {
		min-width: 180px;
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		gap: 8px;
	}

	/* ── 진화 프리뷰 (너비 = 위 HP 블록과 동일) ── */
	.evo-wrap {
		position: relative;
		width: 100%;
		height: 110px;
		box-sizing: border-box;
		border-radius: var(--g-radius-sm);
		background: rgba(0, 10, 25, 0.82);
		border: 1px solid var(--g-line);
		box-shadow: var(--g-shadow);
		overflow: hidden;
	}
	.evo-label {
		position: absolute;
		top: 4px;
		left: 0;
		right: 0;
		bottom: auto;
		text-align: center;
		font-size: 0.65rem;
		font-weight: 800;
		letter-spacing: 0.08em;
		color: #00eeff;
		text-shadow: 0 0 6px #0099ff;
		pointer-events: none;
	}

	/* ── 일시정지 모달 ── */
	.pause-overlay {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(0, 8, 20, 0.78);
		pointer-events: auto;
		z-index: 80;
		backdrop-filter: blur(4px);
	}
	/* 소리 설정 모달이 열린 동안 일시정지 레이어가 포인터를 가로채지 않도록 */
	.pause-overlay--blocked {
		pointer-events: none;
	}
	.pause-modal {
		padding: 28px 36px 32px;
		min-width: min(92vw, 300px);
		border-radius: 18px;
		background: var(--g-panel);
		border: 1px solid var(--g-line);
		box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55), 0 0 32px rgba(0, 120, 200, 0.25);
		text-align: center;
		animation: g-pop 0.18s ease-out;
	}
	.pause-modal h2 {
		margin: 0 0 8px;
		font-size: 1.35rem;
		font-weight: 800;
		letter-spacing: 0.12em;
		color: #00ddff;
		text-shadow: 0 0 12px rgba(0, 200, 255, 0.5);
	}
	.pause-hint {
		margin: 0 0 22px;
		font-size: 0.78rem;
		color: rgba(180, 200, 220, 0.75);
	}
	.pause-settings-row {
		/* 두 버튼이 라벨 길이와 무관하게 같은 너비(1fr 1fr)로,
		   아래 계속하기/메뉴 버튼과 좌우 가장자리가 정렬된다 */
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 10px;
		align-items: stretch;
		width: 100%;
		margin: 0 auto 16px;
		box-sizing: border-box;
	}
	.pause-settings-row .pause-open-setting {
		width: 100%;
		min-width: 0;
		box-sizing: border-box;
	}
	.pause-open-setting__label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.pause-settings-row .pause-open-setting {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		min-height: 48px;
		padding: 12px 14px;
		border-radius: var(--g-radius-sm);
		border: 1.5px solid var(--g-line-soft);
		background: linear-gradient(180deg, rgba(30, 58, 92, 0.9), rgba(13, 30, 52, 0.9));
		color: var(--g-ink);
		font-family: var(--g-font);
		font-size: 0.84rem;
		font-weight: 800;
		letter-spacing: 0.04em;
		cursor: pointer;
		box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
		transition:
			transform 0.08s ease,
			filter 0.12s ease;
	}
	.pause-open-setting:active {
		transform: scale(0.97);
	}
	.pause-open-setting {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		padding: 12px 14px;
		border-radius: 10px;
		border: 1px solid rgba(0, 200, 255, 0.3);
		background: rgba(0, 20, 40, 0.7);
		color: rgba(160, 220, 255, 0.9);
		font-size: 0.82rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		cursor: pointer;
		transition:
			border-color 0.15s,
			background 0.15s,
			color 0.15s;
	}
	.pause-open-setting:hover {
		border-color: rgba(0, 220, 255, 0.55);
		background: rgba(0, 40, 70, 0.7);
		color: #b8f8ff;
	}
	.pause-open-setting__icn {
		display: flex;
		flex-shrink: 0;
		opacity: 0.9;
	}
	.pause-open-setting__icn img {
		filter: brightness(0) invert(1);
	}
	.pause-open-setting__icn .sound-img {
		filter: brightness(0) invert(1);
	}
	.pause-open-setting__icn .gamepad-img {
		filter: brightness(0) invert(1);
	}
	.pause-open-setting__label {
		white-space: nowrap;
	}
	.pause-actions {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.pause-btn {
		min-height: 50px;
		padding: 12px 18px;
		font-size: 0.94rem;
		font-weight: 800;
		border-radius: 12px;
		cursor: pointer;
		font-family: var(--g-font);
		border: 1.5px solid var(--g-line-soft);
		background: linear-gradient(180deg, rgba(30, 58, 92, 0.92), rgba(13, 30, 52, 0.92));
		color: var(--g-ink);
		box-shadow:
			0 4px 14px rgba(0, 0, 0, 0.4),
			inset 0 1px 0 rgba(255, 255, 255, 0.15);
		transition:
			transform 0.08s ease,
			filter 0.12s ease;
	}
	.pause-btn:active {
		transform: scale(0.97);
	}
	.pause-btn:hover {
		border-color: #6af;
		color: #bff;
	}
	.pause-btn.primary {
		border: 2px solid #9dffc0;
		background: linear-gradient(180deg, #2fae57, #17703a);
		color: #f2fff6;
		box-shadow:
			0 8px 24px rgba(47, 220, 110, 0.35),
			inset 0 1px 0 rgba(255, 255, 255, 0.32);
	}
	.pause-btn.primary:hover {
		box-shadow: 0 0 16px rgba(0, 200, 255, 0.35);
	}

	/* ── 미니맵 ── */
	.minimap-wrap {
		position: relative;
		width: 160px;
		height: 160px;
		border-radius: var(--g-radius);
		border: 1.5px solid var(--g-line);
		overflow: hidden;
		box-shadow: var(--g-shadow), 0 0 14px rgba(0, 200, 255, 0.28);
		box-sizing: border-box;
	}
	.minimap-canvas {
		display: block;
		width: 160px;
		height: 160px;
	}
	.minimap-label {
		position: absolute;
		bottom: 5px;
		left: 7px;
		font-size: 0.6rem;
		font-weight: 900;
		letter-spacing: 0.16em;
		color: rgba(190, 240, 255, 0.85);
		background: rgba(4, 12, 22, 0.65);
		border-radius: 5px;
		padding: 1px 6px;
		pointer-events: none;
	}

	/* ── EXP 바 ── */
	.exp-bar-wrap {
		position: absolute;
		bottom: 0;
		left: 0;
		right: 0;
		height: 18px;
		background: rgba(2, 8, 16, 0.72);
		border-top: 1px solid var(--g-line-soft);
		box-shadow: inset 0 2px 5px rgba(0, 0, 0, 0.65);
	}
	.exp-bar-fill {
		height: 100%;
		background: linear-gradient(180deg, #8df5ff, #19b8e8 55%, #0a6fd8);
		box-shadow: 0 0 10px rgba(25, 211, 255, 0.65);
		transition: width 0.3s ease-out;
	}
	.exp-label {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 0.7rem;
		font-weight: 700;
		letter-spacing: 0.1em;
		color: rgba(255, 255, 255, 0.7);
		text-shadow: 1px 1px 2px #000;
		pointer-events: none;
	}

	/* ── 레벨업 카드 오버레이 ── */
	.card-overlay {
		position: absolute;
		inset: 0;
		z-index: 60;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(0, 0, 0, 0.72);
		pointer-events: auto;
		backdrop-filter: blur(2px);
	}
	.card-modal {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 16px;
		padding: 32px 24px 28px;
		max-width: 900px;
		width: 95%;
	}
	.card-title {
		font-size: 2rem;
		font-weight: 900;
		letter-spacing: 0.12em;
		color: #ffdd44;
		text-shadow:
			0 0 20px #ffaa00,
			0 0 40px #ff8800,
			2px 2px 4px #000;
		animation: titlePulse 0.9s ease-in-out infinite alternate;
	}
	@keyframes titlePulse {
		to {
			text-shadow:
				0 0 30px #ffcc00,
				0 0 60px #ffaa00,
				2px 2px 4px #000;
		}
	}
	.card-hint {
		font-size: 0.85rem;
		color: #aaa;
		margin: 0;
		text-shadow: 1px 1px 2px #000;
	}
	.card-row {
		display: flex;
		gap: 18px;
		flex-wrap: wrap;
		justify-content: center;
		perspective: 1200px;
		perspective-origin: 50% 35%;
	}
	.upgrade-card {
		position: relative;
		width: 230px;
		padding: 20px 14px 18px;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 8px;
		border-radius: 6px;
		cursor: pointer;
		color: #f2f4ff;
		text-align: center;
		font-family: 'Segoe UI', system-ui, sans-serif;
		transform-style: preserve-3d;
		backface-visibility: hidden;
		border: none;
		overflow: hidden;
		animation: cardDealY 0.72s cubic-bezier(0.2, 0.85, 0.32, 1) both;
		animation-delay: calc(var(--card-i, 0) * 0.12s);
		transition:
			transform 0.18s ease-out,
			box-shadow 0.18s ease-out,
			filter 0.18s ease-out;
		box-shadow:
			0 0 0 2px rgba(10, 12, 20, 0.95),
			0 0 0 4px rgba(255, 210, 80, 0.5),
			0 14px 32px rgba(0, 0, 0, 0.55),
			inset 0 1px 0 rgba(255, 255, 255, 0.18);
	}
	.upgrade-card::before {
		content: '';
		position: absolute;
		inset: 8px;
		border-radius: 3px;
		border: 1px solid rgba(0, 0, 0, 0.45);
		box-shadow:
			inset 0 0 20px rgba(0, 0, 0, 0.35),
			inset 0 1px 0 rgba(255, 255, 255, 0.1);
		pointer-events: none;
		z-index: 0;
	}
	.card-arcade-shine {
		position: absolute;
		top: 0;
		left: 8%;
		right: 8%;
		height: 42%;
		background: linear-gradient(180deg, rgba(255, 255, 255, 0.2) 0%, transparent 100%);
		border-radius: 4px 4px 50% 50%;
		pointer-events: none;
		z-index: 1;
		opacity: 0.85;
	}
	.upgrade-card > :not(.card-arcade-shine) {
		position: relative;
		z-index: 2;
	}
	@keyframes cardDealY {
		0% {
			opacity: 0;
			transform: rotateY(-92deg) translateZ(-55px) scale(0.86);
			filter: brightness(1.35) saturate(1.1);
		}
		100% {
			opacity: 1;
			transform: rotateY(0deg) translateZ(0) scale(1);
			filter: brightness(1) saturate(1);
		}
	}
	.upgrade-card:hover,
	.upgrade-card:focus {
		transform: translateY(-8px) scale(1.045) rotateY(0deg);
		outline: none;
		filter: brightness(1.08);
	}
	.rarity-common {
		background: linear-gradient(165deg, #3d4a66 0%, #1a2238 45%, #0d1428 100%);
		box-shadow:
			0 0 0 2px rgba(10, 12, 20, 0.95),
			0 0 0 4px rgba(120, 200, 255, 0.55),
			0 14px 32px rgba(0, 60, 120, 0.45),
			inset 0 1px 0 rgba(255, 255, 255, 0.15);
	}
	.rarity-common:hover {
		box-shadow:
			0 0 0 2px rgba(10, 12, 20, 0.95),
			0 0 0 4px #9cf,
			0 18px 40px rgba(80, 160, 255, 0.55),
			inset 0 1px 0 rgba(255, 255, 255, 0.22);
	}
	.rarity-rare {
		background: linear-gradient(165deg, #4a3080 0%, #241050 50%, #120828 100%);
		box-shadow:
			0 0 0 2px rgba(10, 12, 20, 0.95),
			0 0 0 4px rgba(200, 120, 255, 0.65),
			0 14px 36px rgba(100, 40, 180, 0.5),
			inset 0 1px 0 rgba(255, 255, 255, 0.14);
	}
	.rarity-rare:hover {
		box-shadow:
			0 0 0 2px rgba(10, 12, 20, 0.95),
			0 0 0 4px #daf,
			0 20px 44px rgba(160, 80, 255, 0.65),
			inset 0 1px 0 rgba(255, 255, 255, 0.2);
	}
	.rarity-epic {
		background: linear-gradient(165deg, #6a3018 0%, #381008 48%, #180604 100%);
		box-shadow:
			0 0 0 2px rgba(10, 12, 20, 0.95),
			0 0 0 4px rgba(255, 140, 40, 0.75),
			0 14px 36px rgba(120, 40, 0, 0.55),
			inset 0 1px 0 rgba(255, 220, 160, 0.12);
	}
	.rarity-epic:hover {
		box-shadow:
			0 0 0 2px rgba(10, 12, 20, 0.95),
			0 0 0 4px #fc6,
			0 22px 48px rgba(255, 100, 20, 0.65),
			inset 0 1px 0 rgba(255, 240, 200, 0.18);
	}

	.card-num {
		font-size: 0.68rem;
		color: rgba(255, 255, 255, 0.45);
		font-weight: 900;
		letter-spacing: 0.14em;
		text-shadow: 0 1px 2px #000;
	}
	.card-emoji {
		font-size: 2.35rem;
		filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.5));
	}
	.card-name {
		font-size: 1.08rem;
		font-weight: 900;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		font-family: 'Arial Black', 'Helvetica Neue', 'Segoe UI', system-ui, sans-serif;
		text-shadow:
			0 0 12px rgba(255, 255, 255, 0.25),
			0 2px 4px #000;
	}
	.card-desc {
		font-size: 0.78rem;
		color: rgba(230, 235, 255, 0.88);
		line-height: 1.38;
		text-shadow: 0 1px 2px #000;
	}
	.card-rarity-tag {
		font-size: 0.62rem;
		font-weight: 900;
		letter-spacing: 0.22em;
		color: rgba(255, 255, 255, 0.55);
		padding: 4px 10px;
		border: 1px solid rgba(255, 255, 255, 0.22);
		border-radius: 2px;
		background: rgba(0, 0, 0, 0.35);
		text-shadow: 0 1px 2px #000;
	}

	/* ── BOSS 배너 (뷰포트 높이 상단 1/3 구간의 중앙 ≈ top 16.67%) ── */
	.boss-banner {
		position: absolute;
		top: clamp(300px, 42%, 380px);
		left: 50%;
		transform: translate(-50%, -50%);
		animation: bossFlash 0.5s ease-in-out infinite alternate;
	}
	.boss-text {
		font-size: 2.2rem;
		font-weight: 900;
		letter-spacing: 0.15em;
		color: #ff4400;
		text-shadow:
			0 0 20px #ff2200,
			0 0 40px #ff0000,
			2px 2px 4px #000;
	}
	@keyframes bossFlash {
		to {
			opacity: 0.4;
		}
	}

	.cleared-banner {
		position: absolute;
		top: 58%;
		left: 50%;
		transform: translateX(-50%);
		animation: slideFade 3.5s ease-out forwards;
	}
	.cleared-text {
		font-size: 1.5rem;
		font-weight: 800;
		letter-spacing: 0.1em;
		color: #44ff88;
		white-space: nowrap;
		text-shadow:
			0 0 16px #22dd66,
			2px 2px 4px #000;
	}
	@keyframes slideFade {
		0% {
			opacity: 0;
			transform: translateX(-50%) translateY(20px);
		}
		15% {
			opacity: 1;
			transform: translateX(-50%) translateY(0);
		}
		75% {
			opacity: 1;
		}
		100% {
			opacity: 0;
		}
	}

	/* ── HP 위험 비넷 ── */
	.danger-vignette {
		position: absolute;
		inset: 0;
		pointer-events: none;
		background: radial-gradient(ellipse at center, transparent 35%, rgba(220, 20, 20, 0.82) 100%);
		animation: dangerPulse 0.7s ease-in-out infinite alternate;
	}
	@keyframes dangerPulse {
		to {
			opacity: 0.55;
		}
	}

	/* ── 킬 스트릭 ── */
	.streak-banner {
		position: absolute;
		top: 42%;
		left: 50%;
		transform: translateX(-50%);
		font-size: 1.8rem;
		font-weight: 900;
		letter-spacing: 0.12em;
		color: #ff8800;
		text-shadow:
			0 0 20px #ff4400,
			2px 2px 4px #000;
		animation: streakIn 2.5s ease-out forwards;
		pointer-events: none;
	}
	@keyframes streakIn {
		0% {
			opacity: 0;
			transform: translateX(-50%) scale(1.4);
		}
		10% {
			opacity: 1;
			transform: translateX(-50%) scale(1);
		}
		70% {
			opacity: 1;
		}
		100% {
			opacity: 0;
			transform: translateX(-50%) translateY(-30px);
		}
	}

	/* ── 게임 오버 ── */
	.overlay {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(0, 0, 0, 0.65);
		pointer-events: auto;
	}
	.box {
		text-align: center;
		padding: 2.5rem 3.5rem;
		border-radius: 12px;
		border: 1px solid rgba(255, 255, 255, 0.1);
	}
	.box.over {
		background: rgba(60, 20, 20, 0.92);
	}
	.box.go-box.go-victory {
		background: rgba(16, 52, 40, 0.94);
		border-color: rgba(0, 220, 150, 0.28);
	}
	.box.go-box.go-victory h2 {
		color: #66ffaa !important;
		text-shadow: 0 0 18px rgba(0, 220, 140, 0.35);
	}
	.box.go-box {
		max-width: min(420px, 94vw);
		max-height: min(88vh, 640px);
		overflow-y: auto;
		padding: 1.75rem 2rem 2rem;
		text-align: left;
	}
	.box h2 {
		margin: 0 0 0.5rem;
		font-size: 2.2rem;
		letter-spacing: 0.15em;
		color: #ff5555;
		text-align: center;
	}
	.box p {
		margin: 0 0 0.4rem;
		color: #ccc;
	}
	.box p strong {
		color: #66ccff;
		font-size: 1.3rem;
	}
	.go-score-line {
		text-align: center;
		font-size: 1rem;
		margin-bottom: 0.25rem !important;
	}
	.go-score-total {
		font-size: 1.85rem !important;
		color: #ffee88 !important;
		text-shadow: 0 0 12px rgba(255, 220, 100, 0.35);
	}
	.go-score-grid {
		margin: 0 0 0.9rem;
		padding: 0.55rem 0.7rem;
		display: grid;
		grid-template-columns: 1fr auto;
		gap: 0.25rem 0.8rem;
		border-radius: 8px;
		background: rgba(0, 0, 0, 0.24);
		border: 1px solid rgba(255, 255, 255, 0.08);
		align-items: center;
	}
	.go-key {
		font-size: 0.76rem;
		color: #9aa;
		letter-spacing: 0.04em;
	}
	.go-part {
		color: #b8e8ff;
		font-weight: 700;
		font-variant-numeric: tabular-nums;
		text-align: right;
	}
	.go-inline-meta {
		font-size: 0.9rem;
		color: #aaa;
	}
	.go-inline-meta strong {
		font-size: inherit;
		color: #8cf;
	}
	.go-kill-block {
		margin: 0.85rem 0 1.25rem;
		padding: 0.75rem 0.9rem;
		border-radius: 8px;
		background: rgba(0, 0, 0, 0.28);
		border: 1px solid rgba(255, 255, 255, 0.08);
	}
	.go-kill-title {
		font-size: 0.72rem;
		font-weight: 800;
		letter-spacing: 0.12em;
		color: rgba(255, 160, 120, 0.95);
		margin-bottom: 0.45rem;
	}
	.go-kill-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: 1fr;
		gap: 0.28rem 0;
		font-size: 0.78rem;
		color: #c8c8c8;
	}
	.go-kill-list li {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.5rem;
		padding: 0.22rem 0.1rem;
		border-bottom: 1px solid rgba(255, 255, 255, 0.06);
	}
	.go-kill-list li strong {
		font-size: 0.85rem;
		color: #7df;
		font-variant-numeric: tabular-nums;
	}
	.go-norm-line {
		margin-top: 0.65rem !important;
		margin-bottom: 0 !important;
		font-size: 0.82rem;
		color: #bbb;
	}
	.go-norm-line strong {
		font-size: 0.95rem;
		color: #9f9;
	}
	.go-wave-hint {
		margin: 0.35rem 0 0 !important;
		font-size: 0.65rem;
		color: #777;
	}
	.go-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		align-items: center;
		gap: 0.65rem;
		margin-top: 0.5rem;
	}
	.go-btn {
		min-height: 50px;
		padding: 12px 26px;
		font-size: 0.98rem;
		font-weight: 800;
		font-family: var(--g-font);
		border: 2px solid #9dffc0;
		background: linear-gradient(180deg, #2fae57, #17703a);
		color: #f2fff6;
		border-radius: 12px;
		cursor: pointer;
		box-shadow:
			0 8px 24px rgba(47, 220, 110, 0.3),
			inset 0 1px 0 rgba(255, 255, 255, 0.32);
		transition:
			transform 0.08s ease,
			filter 0.12s ease;
	}
	.go-btn:active {
		transform: scale(0.97);
	}
	.go-btn:hover {
		filter: brightness(1.1);
	}
	.go-btn-shop {
		border-color: rgba(255, 211, 77, 0.8);
		background: linear-gradient(180deg, rgba(96, 72, 14, 0.95), rgba(58, 42, 6, 0.95));
		color: #ffe9a8;
		box-shadow: 0 8px 24px rgba(255, 211, 77, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.2);
	}
	.go-btn-shop:hover {
		filter: brightness(1.12);
	}
	.box button {
		padding: 0.6rem 2rem;
		font-size: 1rem;
		font-weight: 600;
		border: 2px solid #6af;
		background: transparent;
		color: #6af;
		border-radius: 6px;
		cursor: pointer;
		transition: all 0.2s;
	}
	.box button:hover {
		background: #6af;
		color: #111;
	}

	/* ── 모바일·작은 화면 ─────────────────────────────────────────────────── */
	/* 너비가 넓은 가로 폰(852~932px)도 높이가 낮아 같은 축소가 필요하다 */
	@media (max-width: 820px), (max-height: 500px) and (pointer: coarse) {
		.hud-top {
			padding: calc(env(safe-area-inset-top, 0px) + 8px)
				calc(env(safe-area-inset-right, 0px) + 10px) 8px calc(env(safe-area-inset-left, 0px) + 10px);
		}
		.left-panel {
			max-width: 40vw;
		}
		.left-panel-main {
			gap: 6px;
		}
		.evo-wrap {
			height: 62px;
		}
		.evo-hp-values {
			font-size: 0.8rem;
		}
		.picked-cards-grid {
			grid-template-columns: repeat(4, minmax(0, 1fr));
			width: min(100%, 132px);
		}
		.center-panel {
			top: calc(env(safe-area-inset-top, 0px) + 8px);
			max-width: 34vw;
		}
		.time-display {
			font-size: 1.35rem;
		}
		.time-label,
		.kill-stats {
			display: none;
		}
		.right-panel {
			min-width: 0;
		}
		.minimap-wrap,
		.minimap-canvas {
			width: 96px;
			height: 96px;
		}
		.exp-bar-wrap {
			height: 14px;
		}
		.boss-text {
			font-size: 1.4rem;
			white-space: nowrap;
		}
		.streak-banner {
			font-size: 1.2rem;
			white-space: nowrap;
		}
		/* backdrop blur는 모바일 GPU에서 비싸다 */
		.pause-overlay,
		.card-overlay {
			backdrop-filter: none;
		}
		.pause-modal {
			padding: 20px 18px 22px;
			max-width: calc(100vw - 32px);
			max-height: calc(100dvh - 24px);
			overflow-y: auto;
			box-sizing: border-box;
		}
		.card-overlay {
			overflow-y: auto;
			padding: calc(env(safe-area-inset-top, 0px) + 12px) 10px
				calc(env(safe-area-inset-bottom, 0px) + 12px);
			box-sizing: border-box;
		}
		.card-modal {
			gap: 10px;
			padding: 14px 6px 10px;
			width: 100%;
			margin: auto;
		}
		.card-title {
			font-size: 1.3rem;
			text-align: center;
		}
		.card-hint {
			font-size: 0.75rem;
			text-align: center;
		}
		.card-row {
			flex-wrap: nowrap;
			gap: 8px;
			width: 100%;
		}
		.upgrade-card {
			flex: 1 1 0;
			width: auto;
			min-width: 0;
			padding: 12px 8px 10px;
			gap: 5px;
		}
		.card-emoji {
			font-size: 1.5rem;
		}
		.card-name {
			font-size: 0.82rem;
			word-break: keep-all;
		}
		.card-desc {
			font-size: 0.68rem;
			line-height: 1.3;
		}
		.box.go-box {
			padding: 1.1rem 1rem 1.25rem;
			max-height: calc(100dvh - 32px);
		}
		.box h2 {
			font-size: 1.5rem;
		}
	}

	/* 세로 모드: 카드는 세로로 쌓아 설명이 잘리지 않게 */
	@media (max-width: 640px) and (orientation: portrait) {
		.card-row {
			flex-direction: column;
			align-items: stretch;
		}
		.upgrade-card {
			flex: none;
			width: min(100%, 340px);
			margin: 0 auto;
		}
		.left-panel {
			max-width: 38vw;
		}
		.left-panel-main {
			flex-direction: column;
			gap: 5px;
		}
		.center-panel {
			max-width: 26vw;
		}
		.time-elapsed-row {
			display: none;
		}
	}

	/* ── 코어 디펜스 (진입·전투 모드) ──────────────────────────────────────
	 * 구역: 상단 HUD 아래 중앙 디펜스 패널 / 하단 중앙 액션 바 /
	 * 토스트는 액션 바 위, 배너는 화면 중앙 상단. 터치 컨트롤(좌하단 스틱,
	 * 우하단 버튼)과 겹치지 않게 방향별로 오프셋을 둔다. */
	/* 디펜스에서는 생존 카운트다운 대신 디펜스 패널이 시간·자원을 보여준다 */
	.hud.defense .center-panel {
		display: none;
	}
	/* 설치 모드에서는 오버레이 프레임이 상단 바를 가지므로 기존 상단 HUD 숨김 */
	.hud.defense-map .hud-top,
	.hud.defense-map .exp-bar-wrap {
		display: none;
	}
	/* 진입·전투 프레임: 상단 정보 바가 게임 뷰포트와 분리된 패널 영역 */
	.hud.defense:not(.defense-map) .hud-top {
		background: var(--g-panel);
		border-bottom: 1px solid var(--g-line-soft);
		box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
		z-index: 20;
	}
	.defense-top {
		position: relative;
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 9px calc(env(safe-area-inset-right, 0px) + 14px) 10px
			calc(env(safe-area-inset-left, 0px) + 14px);
		pointer-events: none;
		z-index: 30;
		border: none;
		border-bottom: 2px solid var(--g-line);
		border-radius: 0;
		box-sizing: border-box;
	}
	/* 하단 컨트롤 프레임 (터치 기기): 조이스틱·버튼 전용 영역 */
	@media (pointer: coarse) {
		.hud.defense:not(.defense-map)::after {
			content: '';
			position: absolute;
			left: 0;
			right: 0;
			bottom: 0;
			height: calc(env(safe-area-inset-bottom, 0px) + 182px);
			background: var(--g-panel);
			border-top: 2px solid var(--g-line);
			box-shadow: 0 -6px 18px rgba(0, 0, 0, 0.5);
			z-index: 5;
			pointer-events: none;
		}
		/* 세로 대기 상태: 액션 버튼 행까지 프레임 안에 포함 */
		@media (orientation: portrait) {
			.hud.defense-waiting:not(.defense-map)::after {
				height: calc(env(safe-area-inset-bottom, 0px) + 262px);
			}
		}
	}
	.defense-core-row {
		display: flex;
		align-items: center;
		gap: 9px;
		min-width: 0;
	}
	.defense-core-label {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		font-size: 0.84rem;
		font-weight: 900;
		letter-spacing: 0.04em;
		color: var(--g-ink);
		white-space: nowrap;
	}
	.defense-core-bar {
		flex: 1 1 auto;
		min-width: 60px;
		height: 14px;
	}
	.defense-core-hp {
		font-size: 0.86rem;
		font-weight: 900;
		font-variant-numeric: tabular-nums;
		color: #bdf3ff;
		white-space: nowrap;
	}
	.defense-wave-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		gap: 4px 10px;
		color: var(--g-ink-dim);
		font-size: 0.78rem;
		font-weight: 600;
		text-align: center;
	}
	.defense-wave-badge {
		font-weight: 900;
		color: #0a1626;
		background: linear-gradient(180deg, #8df5ff, var(--g-cyan));
		border-radius: 6px;
		padding: 2px 9px;
		letter-spacing: 0.03em;
		white-space: nowrap;
	}
	.defense-diff-badge {
		font-weight: 900;
		letter-spacing: 0.08em;
		font-size: 0.78rem;
	}
	.diff-chip--easy { color: #3fe07c; }
	.diff-chip--normal { color: #33ccff; }
	.diff-chip--hard { color: #ff9a3c; }
	.diff-chip--hell { color: #ff5566; }
	.defense-prep {
		color: #8dffb0;
		font-weight: 800;
		white-space: nowrap;
	}
	.defense-overtime {
		color: #ff9d7a;
		font-weight: 900;
		white-space: nowrap;
	}
	.defense-banner {
		position: relative;
		width: fit-content;
		margin: 12px auto 0;
		padding: 8px 22px;
		background: rgba(9, 19, 34, 0.9);
		border: 1.5px solid var(--g-line);
		border-radius: 999px;
		z-index: 40;
		pointer-events: none;
		color: #fff;
		font-size: clamp(1.1rem, 3.6vw, 1.7rem);
		font-weight: 900;
		letter-spacing: 0.04em;
		text-align: center;
		text-shadow:
			0 0 18px rgba(25, 211, 255, 0.55),
			0 2px 10px rgba(0, 0, 0, 0.95);
		max-width: 92vw;
		animation: g-pop 0.2s ease-out;
	}
	/* 토스트: 상단 프레임 아래 스트립 영역 */
	.defense-toast {
		position: relative;
		width: fit-content;
		margin: 10px auto 0;
		z-index: 45;
		pointer-events: none;
		background: rgba(24, 18, 4, 0.92);
		border: 1.5px solid rgba(255, 211, 77, 0.7);
		color: #ffe9a8;
		border-radius: 999px;
		padding: 9px 18px;
		font-size: 0.84rem;
		font-weight: 800;
		white-space: nowrap;
		max-width: calc(100vw - 32px);
		overflow: hidden;
		text-overflow: ellipsis;
		box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
		animation: g-slide-down 0.18s ease-out;
	}
	.defense-enter-actions {
		position: absolute;
		bottom: calc(env(safe-area-inset-bottom, 0px) + 30px);
		left: 50%;
		transform: translateX(-50%);
		z-index: 35;
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 8px 10px;
		background: rgba(9, 19, 34, 0.88);
		border: 1px solid var(--g-line-soft);
		border-radius: 18px;
		/* .hud 가 pointer-events:none 이라 명시하지 않으면 버튼 클릭이 통과한다 */
		pointer-events: auto;
	}
	.defense-mode-btn {
		min-height: 52px;
		border-radius: 14px;
		padding: 12px 20px;
		font-size: 0.92rem;
		white-space: nowrap;
	}
	.defense-start-btn {
		white-space: nowrap;
	}
	@media (pointer: coarse) and (orientation: landscape) {
		/* 가로: 액션 바는 하단 프레임 안 스틱·버튼 사이 중앙 */
		.defense-enter-actions {
			bottom: calc(env(safe-area-inset-bottom, 0px) + 26px);
		}
	}
	@media (pointer: coarse) and (orientation: portrait) {
		/* 세로 디펜스: 좌측 패널 높이를 제한해 디펜스 패널과 겹치지 않게 */
		.hud.defense .evo-wrap {
			height: 48px;
		}
		.hud.defense .picked-cards-grid {
			max-height: 80px;
			overflow-y: auto;
			pointer-events: auto;
		}
		/* 액션 바는 하단 프레임 상단 행 (터치 컨트롤 위) */
		.defense-enter-actions {
			bottom: calc(env(safe-area-inset-bottom, 0px) + 198px);
		}
	}
	@media (max-width: 640px) {
		.defense-core-label {
			display: none;
		}
		.defense-top {
			padding: 8px 10px 9px;
		}
		.g-chip {
			font-size: 0.76rem;
			padding: 4px 8px 4px 5px;
		}
		.defense-start-btn {
			padding: 13px 22px;
			font-size: 1rem;
			min-height: 52px;
		}
		.defense-mode-btn {
			padding: 11px 14px;
			font-size: 0.86rem;
			min-height: 48px;
		}
	}
	@media (max-width: 430px) {
		.defense-core-row {
			flex-wrap: wrap;
		}
		.defense-core-bar {
			flex: 1 1 120px;
		}
	}

	/* ── 디펜스 게임 모드(진입·전투): 필수 요소만, 한 줄 슬림 상단 바 ──────
	 * 상단 바 한 줄(HP·레벨 | 코어·코인·시간·라운드 | 미니맵)만 상시 표시하고
	 * 진화 프리뷰·획득 카드·범례·힌트는 숨긴다(카드는 일시정지 화면에서 확인).
	 * 하단 풀폭 프레임도 없애 터치 컨트롤은 모서리에만 둔다. */
	.hud.defense:not(.defense-map) .hud-top {
		height: calc(env(safe-area-inset-top, 0px) + 54px);
		box-sizing: border-box;
		padding: calc(env(safe-area-inset-top, 0px) + 5px)
			calc(env(safe-area-inset-right, 0px) + 10px) 5px
			calc(env(safe-area-inset-left, 0px) + 10px);
		align-items: center;
	}
	.hud.defense:not(.defense-map) .evo-wrap,
	.hud.defense:not(.defense-map) .picked-cards-grid,
	.hud.defense:not(.defense-map) .minimap-label,
	.hud.defense:not(.defense-map) .exp-label {
		display: none;
	}
	.hud.defense:not(.defense-map) .left-panel-main {
		gap: 0;
		align-items: center;
	}
	.hud.defense:not(.defense-map) .evo-hp-block {
		width: 126px;
		padding: 4px 9px 6px;
	}
	.hud.defense:not(.defense-map) .evo-hp-values {
		font-size: 0.86rem;
	}
	.hud.defense:not(.defense-map) .evo-hp-bar {
		margin-top: 3px;
		height: 7px;
	}
	.hud.defense:not(.defense-map) .right-panel {
		min-width: 0;
	}
	.hud.defense:not(.defense-map) .minimap-wrap,
	.hud.defense:not(.defense-map) .minimap-canvas {
		width: 44px;
		height: 44px;
	}
	.hud.defense:not(.defense-map) .minimap-wrap {
		border-radius: 10px;
	}
	/* 디펜스 정보는 별도 패널이 아니라 상단 바 가운데 한 줄 칩으로 통합 */
	.hud.defense:not(.defense-map) .defense-top {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 7px);
		left: calc(env(safe-area-inset-left, 0px) + 150px);
		right: calc(env(safe-area-inset-right, 0px) + 66px);
		height: 40px;
		flex-direction: row;
		align-items: center;
		gap: 10px;
		padding: 0;
		background: transparent;
		border: none;
		box-shadow: none;
	}
	.hud.defense:not(.defense-map) .defense-core-row {
		flex: 1 1 auto;
		gap: 7px;
	}
	.hud.defense:not(.defense-map) .defense-core-bar {
		min-width: 34px;
		height: 11px;
	}
	.hud.defense:not(.defense-map) .defense-core-hp {
		font-size: 0.8rem;
	}
	.hud.defense:not(.defense-map) .defense-top .g-chip {
		font-size: 0.76rem;
		padding: 3px 8px 3px 4px;
		white-space: nowrap;
	}
	.hud.defense:not(.defense-map) .defense-wave-row {
		flex: 0 1 auto;
		flex-wrap: nowrap;
		gap: 6px;
		font-size: 0.74rem;
		white-space: nowrap;
	}
	/* 대기 중 다음 라운드 상세는 설치 모드에서 본다 — 진입 모드에선 숨김 */
	.hud.defense-waiting:not(.defense-map) .defense-wave-info {
		display: none;
	}
	/* EXP는 하단 가장자리 얇은 바만 */
	.hud.defense:not(.defense-map) .exp-bar-wrap {
		height: 6px;
	}
	/* 하단 풀폭 프레임 제거: 컨트롤은 모서리에만, 중앙은 비운다 */
	.hud.defense:not(.defense-map)::after {
		display: none;
	}
	/* 일시정지 화면의 획득 카드 목록 */
	.pause-picked {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 5px;
		margin: 4px 0 10px;
	}
	.pause-picked .card-chip {
		min-width: 44px;
		padding: 5px 4px;
	}
	/* 세로 화면: 상단 바 아래 슬림한 둘째 줄로 디펜스 칩을 내린다 */
	@media (orientation: portrait) and (max-width: 640px) {
		.hud.defense:not(.defense-map) .hud-top {
			height: calc(env(safe-area-inset-top, 0px) + 50px);
		}
		.hud.defense:not(.defense-map) .evo-hp-block {
			width: 108px;
		}
		.hud.defense:not(.defense-map) .minimap-wrap,
		.hud.defense:not(.defense-map) .minimap-canvas {
			width: 40px;
			height: 40px;
		}
		.hud.defense:not(.defense-map) .defense-top {
			top: calc(env(safe-area-inset-top, 0px) + 54px);
			left: calc(env(safe-area-inset-left, 0px) + 8px);
			right: calc(env(safe-area-inset-right, 0px) + 8px);
			height: 34px;
			gap: 6px;
			padding: 0 8px;
			background: var(--g-panel);
			border: 1px solid var(--g-line-soft);
			border-radius: 10px;
		}
		.hud.defense:not(.defense-map) .defense-core-row {
			gap: 5px;
		}
		.hud.defense:not(.defense-map) .defense-core-hp {
			font-size: 0.72rem;
		}
		.hud.defense:not(.defense-map) .defense-top .g-chip {
			font-size: 0.68rem;
			padding: 2px 6px 2px 3px;
		}
		.hud.defense:not(.defense-map) .defense-wave-row {
			font-size: 0.68rem;
			gap: 4px;
		}
		.hud.defense:not(.defense-map) .defense-wave-badge {
			padding: 2px 6px;
		}
		/* 대기 액션 버튼은 상단 바 아래 중앙 (터치 컨트롤과 분리) */
		.hud.defense-waiting:not(.defense-map) .defense-enter-actions {
			bottom: auto;
			top: calc(env(safe-area-inset-top, 0px) + 98px);
		}
	}

	/* ── 플로팅 HUD 위젯: 캐릭터(좌상단) · 미니맵(우상단) ────────────────
	 * 상단 바에 붙이지 않고 z-index로 게임 화면 위에 띄운다. 상단 중앙에는
	 * 생존 시간(생존) / 코어·코인·시간·라운드 칩(디펜스)만 남긴다. */
	.hud-top {
		position: absolute;
		top: 0;
		left: 0;
		right: 0;
		height: 0;
		padding: 0;
		z-index: 30;
		pointer-events: none;
	}
	.left-panel {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 10px);
		left: calc(env(safe-area-inset-left, 0px) + 12px);
		z-index: 30;
		max-width: none;
		padding: 8px;
		border-radius: var(--g-radius);
		border: 1.5px solid var(--g-line);
		background:
			linear-gradient(135deg, rgba(25, 211, 255, 0.32) 0 12px, transparent 12px),
			var(--g-panel);
		box-shadow:
			var(--g-shadow),
			0 0 18px rgba(0, 213, 255, 0.16);
	}
	.left-panel-main {
		flex-direction: column;
		gap: 7px;
	}
	.left-evo-column {
		flex-direction: row;
		align-items: stretch;
		gap: 8px;
		width: 236px;
		max-width: 236px;
	}
	.evo-wrap {
		order: -1;
		flex: 0 0 84px;
		width: 84px;
		height: 84px;
		border: 1.5px solid rgba(25, 211, 255, 0.5);
		box-shadow:
			inset 0 0 18px rgba(0, 140, 220, 0.35),
			0 0 12px rgba(0, 213, 255, 0.22);
	}
	.evo-hp-block {
		flex: 1 1 auto;
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: center;
	}
	.char-exp {
		display: flex;
		align-items: center;
		gap: 6px;
		margin-top: 6px;
	}
	.char-exp-label {
		font-size: 0.52rem;
		font-weight: 900;
		letter-spacing: 0.16em;
		color: rgba(140, 230, 255, 0.85);
	}
	.char-exp-bar {
		flex: 1 1 auto;
		height: 7px;
	}
	.picked-cards-grid {
		width: 236px;
	}
	/* 하단 풀폭 EXP 바는 캐릭터 패널 안 EXP 바로 대체 */
	.exp-bar-wrap {
		display: none;
	}
	.right-panel {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 10px);
		right: calc(env(safe-area-inset-right, 0px) + 12px);
		z-index: 30;
		min-width: 0;
	}
	.minimap-wrap,
	.minimap-canvas {
		width: 168px;
		height: 168px;
	}
	.minimap-wrap {
		border: 2px solid rgba(25, 211, 255, 0.55);
		box-shadow:
			var(--g-shadow),
			0 0 20px rgba(0, 213, 255, 0.28),
			inset 0 0 0 1px rgba(140, 230, 255, 0.25);
	}
	.center-panel {
		top: calc(env(safe-area-inset-top, 0px) + 10px);
		z-index: 29;
		max-width: min(360px, calc(100vw - 500px));
		padding: 6px 18px 8px;
		border-radius: var(--g-radius);
		border: 1px solid var(--g-line-soft);
		background: var(--g-panel);
		box-shadow: var(--g-shadow);
	}
	/* 디펜스 게임 모드: 상단 바 배경 제거, 칩만 중앙 플로팅 패널로 */
	.hud.defense:not(.defense-map) .hud-top {
		height: 0;
		padding: 0;
		background: transparent;
		border-bottom: none;
		box-shadow: none;
	}
	.hud.defense:not(.defense-map) .evo-wrap {
		display: block;
	}
	.hud.defense:not(.defense-map) .minimap-label {
		display: block;
	}
	.hud.defense:not(.defense-map) .evo-hp-block {
		width: auto;
		padding: 6px 10px 8px;
	}
	.hud.defense:not(.defense-map) .minimap-wrap,
	.hud.defense:not(.defense-map) .minimap-canvas {
		width: 168px;
		height: 168px;
	}
	.hud.defense:not(.defense-map) .minimap-wrap {
		border-radius: var(--g-radius);
	}
	.hud.defense:not(.defense-map) .defense-top {
		top: calc(env(safe-area-inset-top, 0px) + 10px);
		left: calc(env(safe-area-inset-left, 0px) + 276px);
		right: calc(env(safe-area-inset-right, 0px) + 196px);
		height: 46px;
		padding: 0 12px;
		background: var(--g-panel);
		border: 1px solid var(--g-line-soft);
		border-radius: var(--g-radius);
		box-shadow: var(--g-shadow);
		z-index: 29;
	}
	/* 배너·토스트는 칩 패널 아래 중앙에 일시 표시 */
	.defense-banner {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 68px);
		left: 50%;
		transform: translateX(-50%);
		margin: 0;
		white-space: nowrap;
	}
	.defense-toast {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 126px);
		left: 50%;
		transform: translateX(-50%);
		margin: 0;
	}
	@media (max-width: 820px), (max-height: 500px) and (pointer: coarse) {
		.left-panel {
			max-width: none;
			padding: 6px;
		}
		.left-evo-column {
			width: 196px;
			max-width: 196px;
		}
		.evo-wrap {
			flex-basis: 62px;
			width: 62px;
			height: 62px;
		}
		.picked-cards-grid {
			width: 196px;
		}
		.minimap-wrap,
		.minimap-canvas,
		.hud.defense:not(.defense-map) .minimap-wrap,
		.hud.defense:not(.defense-map) .minimap-canvas {
			width: 128px;
			height: 128px;
		}
		.center-panel {
			max-width: min(320px, calc(100vw - 390px));
		}
		.hud.defense:not(.defense-map) .defense-top {
			left: calc(env(safe-area-inset-left, 0px) + 230px);
			right: calc(env(safe-area-inset-right, 0px) + 152px);
		}
	}
	@media (orientation: portrait) and (max-width: 640px) {
		.left-panel {
			max-width: none;
		}
		.left-evo-column {
			width: 172px;
			max-width: 172px;
		}
		.evo-wrap {
			flex-basis: 54px;
			width: 54px;
			height: 54px;
		}
		.picked-cards-grid {
			width: 172px;
		}
		.minimap-wrap,
		.minimap-canvas,
		.hud.defense:not(.defense-map) .minimap-wrap,
		.hud.defense:not(.defense-map) .minimap-canvas {
			width: 116px;
			height: 116px;
		}
		/* 세로: 중앙 정보는 위젯 아래 줄로 내려 겹치지 않게 */
		.center-panel {
			top: calc(env(safe-area-inset-top, 0px) + 138px);
			max-width: calc(100vw - 32px);
		}
		.hud.defense:not(.defense-map) .hud-top {
			height: 0;
		}
		.hud.defense:not(.defense-map) .evo-hp-block {
			width: auto;
		}
		.hud.defense:not(.defense-map) .defense-top {
			top: calc(env(safe-area-inset-top, 0px) + 138px);
			left: calc(env(safe-area-inset-left, 0px) + 10px);
			right: calc(env(safe-area-inset-right, 0px) + 10px);
			height: 38px;
			padding: 0 8px;
		}
		.defense-banner {
			top: calc(env(safe-area-inset-top, 0px) + 188px);
		}
		.defense-toast {
			top: calc(env(safe-area-inset-top, 0px) + 242px);
		}
		.hud.defense-waiting:not(.defense-map) .defense-enter-actions {
			top: calc(env(safe-area-inset-top, 0px) + 188px);
		}
	}

	.defense-core-hp.danger {
		color: #ff9d8a;
		text-shadow: 0 0 10px rgba(255, 90, 77, 0.8);
	}

	/* 리뷰 루프1: 칩 패널 과폭 제한 + 세로 대기 배너/액션 겹침 해소 */
	.hud.defense:not(.defense-map) .defense-top {
		left: 50%;
		right: auto;
		transform: translateX(-50%);
		width: min(560px, calc(100vw - 484px));
	}
	@media (max-width: 820px), (max-height: 500px) and (pointer: coarse) {
		.hud.defense:not(.defense-map) .defense-top {
			width: min(560px, calc(100vw - 394px));
		}
	}
	@media (orientation: portrait) and (max-width: 640px) {
		.hud.defense:not(.defense-map) .defense-top {
			left: calc(env(safe-area-inset-left, 0px) + 10px);
			right: calc(env(safe-area-inset-right, 0px) + 10px);
			transform: none;
			width: auto;
		}
		.hud.defense-waiting:not(.defense-map) .defense-banner {
			top: calc(env(safe-area-inset-top, 0px) + 268px);
		}
		.hud.defense-waiting:not(.defense-map) .defense-toast {
			top: calc(env(safe-area-inset-top, 0px) + 324px);
		}
	}

	/* 리뷰 루프2: 칩 패널은 위젯 사이 가용 영역 안에서만 중앙 정렬,
	   좁은 화면에서는 코어 라벨을 접어 내용 넘침 방지 */
	.hud.defense:not(.defense-map) .defense-top {
		left: calc(env(safe-area-inset-left, 0px) + 276px);
		right: calc(env(safe-area-inset-right, 0px) + 196px);
		transform: none;
		width: auto;
		max-width: 560px;
		margin-inline: auto;
		overflow: hidden;
	}
	@media (max-width: 820px), (max-height: 500px) and (pointer: coarse) {
		.hud.defense:not(.defense-map) .defense-top {
			left: calc(env(safe-area-inset-left, 0px) + 230px);
			right: calc(env(safe-area-inset-right, 0px) + 152px);
			width: auto;
		}
		.hud.defense:not(.defense-map) .defense-core-label {
			display: none;
		}
		.hud.defense:not(.defense-map) .defense-core-bar {
			min-width: 24px;
		}
		/* 획득 카드가 많아도 캐릭터 패널이 화면을 덮지 않게 */
		.picked-cards-grid {
			max-height: 84px;
			overflow-y: auto;
			pointer-events: auto;
			scrollbar-width: none;
		}
		.picked-cards-grid::-webkit-scrollbar { display: none; }
	}
	@media (orientation: portrait) and (max-width: 640px) {
		.hud.defense:not(.defense-map) .defense-top {
			left: calc(env(safe-area-inset-left, 0px) + 10px);
			right: calc(env(safe-area-inset-right, 0px) + 10px);
			max-width: none;
			margin-inline: 0;
		}
	}

	/* 리뷰 루프3: 821~1024px 구간도 위젯 축소해 중앙 정보와 겹치지 않게 */
	@media (max-width: 1024px) and (min-width: 821px) and (min-height: 501px) {
		.left-panel { padding: 6px; }
		.left-evo-column { width: 196px; max-width: 196px; }
		.evo-wrap { flex-basis: 62px; width: 62px; height: 62px; }
		.picked-cards-grid { width: 196px; max-height: 84px; overflow-y: auto; pointer-events: auto; scrollbar-width: none; }
		.minimap-wrap, .minimap-canvas,
		.hud.defense:not(.defense-map) .minimap-wrap,
		.hud.defense:not(.defense-map) .minimap-canvas { width: 128px; height: 128px; }
		.center-panel { max-width: min(320px, calc(100vw - 390px)); }
		.hud.defense:not(.defense-map) .defense-top {
			left: calc(env(safe-area-inset-left, 0px) + 230px);
			right: calc(env(safe-area-inset-right, 0px) + 152px);
		}
		.hud.defense:not(.defense-map) .defense-core-label { display: none; }
	}

	/* ── 진입·전투 상단 구역 컴팩트 배치 ──────────────────────────────
	 * 캐릭터(좌상단)·미니맵(우상단) 아래에 자원 바와 액션 버튼을
	 * 상단에 붙여 한 구역으로 정리한다. 버튼이 화면 중간 시야를
	 * 가리지 않게 크기를 줄이고, 전투 중에는 자원 바만 슬림하게 남는다. */
	@media (orientation: portrait) and (max-width: 640px) {
		.hud.defense:not(.defense-map) .left-panel {
			top: calc(env(safe-area-inset-top, 0px) + 8px);
			left: calc(env(safe-area-inset-left, 0px) + 8px);
			padding: 5px;
		}
		.hud.defense:not(.defense-map) .left-evo-column {
			width: 154px;
			max-width: 154px;
			gap: 6px;
		}
		.hud.defense:not(.defense-map) .evo-wrap {
			flex-basis: 46px;
			width: 46px;
			height: 46px;
		}
		/* 획득 카드는 일시정지에서 확인 — 패널이 자원 바를 덮지 않게 숨긴다 */
		.hud.defense:not(.defense-map) .picked-cards-grid {
			display: none;
		}
		.hud.defense:not(.defense-map) .right-panel {
			top: calc(env(safe-area-inset-top, 0px) + 8px);
			right: calc(env(safe-area-inset-right, 0px) + 8px);
		}
		.hud.defense:not(.defense-map) .minimap-wrap,
		.hud.defense:not(.defense-map) .minimap-canvas {
			width: 92px;
			height: 92px;
		}
		/* 자원/라운드 바: 위젯 바로 아래 상단 줄 */
		.hud.defense:not(.defense-map) .defense-top {
			top: calc(env(safe-area-inset-top, 0px) + 108px);
			left: calc(env(safe-area-inset-left, 0px) + 8px);
			right: calc(env(safe-area-inset-right, 0px) + 8px);
			height: 34px;
			padding: 0 8px;
		}
		/* 액션 버튼: 자원 바 바로 아래, 컴팩트하게 */
		.hud.defense-waiting:not(.defense-map) .defense-enter-actions {
			top: calc(env(safe-area-inset-top, 0px) + 148px);
			bottom: auto;
			gap: 8px;
			padding: 6px;
			border-radius: 14px;
		}
		.hud.defense-waiting:not(.defense-map) .defense-mode-btn,
		.hud.defense-waiting:not(.defense-map) .defense-start-btn {
			min-height: 44px;
			padding: 8px 14px;
			font-size: 0.88rem;
			border-radius: 11px;
		}
		.hud.defense:not(.defense-map) .defense-banner {
			top: calc(env(safe-area-inset-top, 0px) + 150px);
		}
		.hud.defense-waiting:not(.defense-map) .defense-banner {
			top: calc(env(safe-area-inset-top, 0px) + 210px);
		}
		.hud.defense:not(.defense-map) .defense-toast {
			top: calc(env(safe-area-inset-top, 0px) + 198px);
		}
		.hud.defense-waiting:not(.defense-map) .defense-toast {
			top: calc(env(safe-area-inset-top, 0px) + 258px);
		}
	}
	@media (orientation: landscape) and (max-height: 500px) and (pointer: coarse) {
		/* 가로 폰: 자원 바는 위젯 사이 상단, 액션 버튼은 그 바로 아래 중앙 */
		.hud.defense:not(.defense-map) .defense-top {
			top: calc(env(safe-area-inset-top, 0px) + 8px);
			height: 40px;
		}
		.hud.defense-waiting:not(.defense-map) .defense-enter-actions {
			top: calc(env(safe-area-inset-top, 0px) + 56px);
			bottom: auto;
			gap: 8px;
			padding: 6px;
			border-radius: 14px;
		}
		.hud.defense-waiting:not(.defense-map) .defense-mode-btn,
		.hud.defense-waiting:not(.defense-map) .defense-start-btn {
			min-height: 44px;
			padding: 8px 14px;
			font-size: 0.88rem;
			border-radius: 11px;
		}
		.hud.defense:not(.defense-map) .defense-banner {
			top: calc(env(safe-area-inset-top, 0px) + 56px);
		}
		.hud.defense-waiting:not(.defense-map) .defense-banner {
			top: calc(env(safe-area-inset-top, 0px) + 116px);
		}
		.hud.defense:not(.defense-map) .defense-toast {
			top: calc(env(safe-area-inset-top, 0px) + 104px);
		}
		.hud.defense-waiting:not(.defense-map) .defense-toast {
			top: calc(env(safe-area-inset-top, 0px) + 164px);
		}
	}
</style>
