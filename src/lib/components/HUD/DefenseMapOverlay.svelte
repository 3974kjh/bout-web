<script lang="ts">
	import { onMount } from 'svelte';
	import { EventBus } from '$lib/game/bridge/EventBus';
	import { locale, translate as tr } from '$lib/i18n';
	import {
		DEFENSE,
		defenseBuildCost,
		snapDefensePlacement,
		validateDefensePlacement,
		type DefenseBuildKind,
		type DefenseHudState,
		type DefenseWallOrientation
	} from '$lib/game/constants/DefenseConfig';
	import { turretSpriteUrl, wallSpriteUrl } from './defenseSprites';

	/**
	 * 라운드 대기 상태의 설치 모드.
	 * 실제 3D 인게임 씬을 직교 탑다운 카메라로 렌더한 화면 위에 UI만 얹는다.
	 * 오른쪽 가운데 세로 팔레트(영역 내 스크롤)에서 항목을 고르고 맵을 탭/드래그해
	 * 그 공간에 즉시 설치하고, 설치된 벽/타워는 선택해 이동하거나 직접 드래그해 옮긴다.
	 * 라운드 시작 버튼을 눌러야만 전투가 시작된다.
	 */
	let { defense, onPause }: { defense: DefenseHudState; onPause: () => void } = $props();

	type Tool = 'select' | DefenseBuildKind;
	let tool = $state<Tool>('select');
	let orientation = $state<DefenseWallOrientation>('horizontal');
	let selected = $state<{ type: 'turret' | 'wall' | 'core'; id: number } | null>(null);
	let hover = $state<{ x: number; z: number } | null>(null);
	let draggingWall = false;
	let emptyClickStart: { px: number; py: number } | null = null;
	let lastWallKey = '';
	// 줌/팬 (세로 화면에서 맵이 작아지는 문제 완화)
	let zoom = $state(1);
	let panX = $state(0);
	let panY = $state(0);
	let panStart: { px: number; py: number; panX: number; panY: number; moved: boolean; keep?: boolean } | null =
		null;
	// 그림판식 제스처: 두 손가락 핀치 줌/팬, 타워 도구 드래그 팬(탭=배치)
	let trayCollapsed = $state(false);
	const activePointers = new Map<number, { x: number; y: number }>();
	let pinch: {
		dist: number;
		zoom: number;
		anchorX: number;
		anchorZ: number;
	} | null = null;
	let pendingTap: { px: number; py: number; x: number; z: number } | null = null;
	// 벽 드래그 누적 표시 / 마지막 설치 되돌리기
	let dragWallCount = $state(0);
	let dragWallCost = $state(0);
	let lastBuiltId = $state<number | null>(null);
	let pendingBuildPrevMaxId: number | null = null;
	// 구조물 이동 (선택 패널 "이동" 버튼 → 목적지 탭, 또는 구조물 직접 드래그)
	let moving = $state<{ type: 'turret' | 'wall'; id: number } | null>(null);
	let moveOrientation = $state<DefenseWallOrientation>('horizontal');
	let dragMove: {
		type: 'turret' | 'wall';
		id: number;
		px: number;
		py: number;
		active: boolean;
	} | null = null;

	let canvas: HTMLCanvasElement | undefined = $state(undefined);
	let wrap: HTMLDivElement | undefined = $state(undefined);
	let mapViewport: HTMLDivElement | undefined = $state(undefined);
	let viewW = $state(0);
	let viewH = $state(0);
	// RTS 프레임의 맵 뷰포트 영역 (wrap 기준 좌표). 상단 바·커맨드 패널과
	// 완전히 분리된 영역이라 맵이 패널 아래로 잘리거나 가려지지 않는다.
	let mapRect = $state({ x: 0, y: 0, w: 0, h: 0 });
	// 패널 상태 영역에 표시하는 피드백 (토스트를 맵 위에 띄우지 않는다)
	let feedback = $state('');
	let paused = $state(false);
	let cardOpen = $state(false);
	let feedbackTimer = 0;
	// 즉각 피드백: 코인 획득 시 칩 팝, 설치 성공 시 건설 섹션 글로우 팝
	let coinPop = $state(false);
	let buildPop = $state(false);
	let prevCoins: number | null = null;
	let coinPopTimer = 0;
	let buildPopTimer = 0;
	$effect(() => {
		const coins = defense.coins;
		if (prevCoins !== null && coins > prevCoins) {
			coinPop = true;
			clearTimeout(coinPopTimer);
			coinPopTimer = window.setTimeout(() => (coinPop = false), 380);
		}
		prevCoins = coins;
	});
	const hasStructures = $derived(defense.turrets.length + defense.walls.length > 0);
	const coreDanger = $derived(defense.coreMaxHp > 0 && defense.coreHp / defense.coreMaxHp < 0.3);

	const WORLD_HALF = 90;

	const selectedTurret = $derived(
		selected?.type === 'turret' ? (defense.turrets.find((t) => t.id === selected!.id) ?? null) : null
	);
	const selectedWall = $derived(
		selected?.type === 'wall' ? (defense.walls.find((w) => w.id === selected!.id) ?? null) : null
	);

	// ── 선택 구조물 위치 액션 아이콘 바 ──────────────────────────────────────
	// 패널까지 시선을 옮기지 않게 구조물 바로 위에 강화/진화/이동/회수 아이콘을 띄운다.
	const ACTION_BTN_W = 54;
	const ACTION_BAR_H = 62;
	const actionCount = $derived(
		selected?.type === 'core'
			? 1
			: selectedTurret?.canEvolve
				? 4
				: selectedTurret || selectedWall
					? 3
					: 0
	);
	const actionBar = $derived.by(() => {
		if (moving || actionCount === 0 || mapRect.w < 10 || mapRect.h < 10) return null;
		let wx = 0;
		let wz = 0;
		let radiusWorld: number = DEFENSE.coreRadius;
		if (selectedTurret) {
			wx = selectedTurret.x;
			wz = selectedTurret.z;
			radiusWorld = 2.4;
		} else if (selectedWall) {
			wx = (selectedWall.ax + selectedWall.bx) / 2;
			wz = (selectedWall.az + selectedWall.bz) / 2;
			radiusWorld = 1.6;
		} else if (selected?.type !== 'core') return null;
		const { scale } = transform();
		const a = toScreen(wx, wz);
		if (a.sx < -16 || a.sx > mapRect.w + 16 || a.sy < -16 || a.sy > mapRect.h + 16) return null;
		const barW = actionCount * ACTION_BTN_W + (actionCount - 1) * 6 + 12 + (actionCount > 1 ? 6 : 0);
		const offset = Math.max(30, Math.min(72, radiusWorld * scale + 16));
		// 위쪽 공간이 부족하면 구조물 아래로 뒤집는다
		const below = a.sy - offset - ACTION_BAR_H < 6;
		const left = Math.max(6, Math.min(mapRect.w - barW - 6, a.sx - barW / 2));
		const top = below
			? Math.min(mapRect.h - ACTION_BAR_H - 6, a.sy + offset)
			: a.sy - offset - ACTION_BAR_H;
		return { left, top, below, stemX: Math.max(14, Math.min(barW - 14, a.sx - left)) };
	});

	const selStructure = $derived(selectedTurret ?? selectedWall);

	const movingTurret = $derived(
		moving?.type === 'turret' ? (defense.turrets.find((t) => t.id === moving!.id) ?? null) : null
	);
	const movingWall = $derived(
		moving?.type === 'wall' ? (defense.walls.find((w) => w.id === moving!.id) ?? null) : null
	);

	// 선택/이동 중인 구조물이 사라지면(회수/파괴) 해제
	$effect(() => {
		if (selected?.type === 'turret' && !selectedTurret) selected = null;
		if (selected?.type === 'wall' && !selectedWall) selected = null;
		if (moving?.type === 'turret' && !movingTurret) moving = null;
		if (moving?.type === 'wall' && !movingWall) moving = null;
	});

	// 설치 직후 새로 생긴 구조물 id를 잡아 되돌리기 대상으로 삼는다
	$effect(() => {
		const ids = [...defense.turrets.map((t) => t.id), ...defense.walls.map((w) => w.id)];
		if (pendingBuildPrevMaxId !== null) {
			const fresh = ids.filter((id) => id > pendingBuildPrevMaxId!);
			if (fresh.length > 0) {
				lastBuiltId = Math.max(...fresh);
				pendingBuildPrevMaxId = null;
				buildPop = true;
				clearTimeout(buildPopTimer);
				buildPopTimer = window.setTimeout(() => (buildPop = false), 420);
			}
		}
		if (lastBuiltId !== null && !ids.includes(lastBuiltId)) lastBuiltId = null;
	});

	function formatTime(sec: number): string {
		const m = Math.floor(sec / 60);
		const s = sec % 60;
		return `${m}:${String(s).padStart(2, '0')}`;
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

	// ── 좌표 변환 ──────────────────────────────────────────────────────────────
	// 맵 뷰포트 영역(mapRect) 안에 전체 맵이 온전히 들어가게 프레이밍한다.
	// cx/cy는 wrap(=전체 화면) 기준 좌표라 탑다운 카메라 동기화에 그대로 쓴다.
	function transform() {
		const availW = Math.max(80, mapRect.w);
		const availH = Math.max(80, mapRect.h);
		const scale = (Math.min(availW, availH) / (WORLD_HALF * 2)) * zoom;
		return {
			scale,
			cx: mapRect.x + availW / 2 + panX,
			cy: mapRect.y + availH / 2 + panY
		};
	}
	function clampPan(): void {
		// 그림판처럼 자유롭게 이동하되 맵을 화면 밖으로 완전히 잃지 않을 만큼만 제한.
		// 플로팅 UI가 가린 가장자리 지점도 화면 중앙까지 끌어올 수 있는 범위다.
		const mx = mapRect.w / 2 + 60;
		const my = mapRect.h / 2 + 60;
		panX = Math.max(-mx, Math.min(mx, panX));
		panY = Math.max(-my, Math.min(my, panY));
	}
	const ZOOM_MIN = 0.5;
	const ZOOM_MAX = 3;
	function setZoom(next: number): void {
		// 축소(줌 아웃)로 전체 맵을 플로팅 UI 사이 가시 영역에 넣을 수 있게 1 미만 허용
		zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
		clampPan();
	}
	function resetView(): void {
		zoom = 1;
		panX = 0;
		panY = 0;
	}
	/** 화면 좌표(맵 뷰포트 기준) 지점을 고정점으로 확대/축소 (휠·핀치 공용) */
	function zoomAt(sx: number, sy: number, nextZoom: number): void {
		const t = transform();
		const wx = (mapRect.x + sx - t.cx) / t.scale;
		const wz = (mapRect.y + sy - t.cy) / t.scale;
		zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, nextZoom));
		const scale = (Math.min(Math.max(80, mapRect.w), Math.max(80, mapRect.h)) / (WORLD_HALF * 2)) * zoom;
		panX = mapRect.x + sx - wx * scale - (mapRect.x + mapRect.w / 2);
		panY = mapRect.y + sy - wz * scale - (mapRect.y + mapRect.h / 2);
		clampPan();
	}
	function onWheel(e: WheelEvent): void {
		e.preventDefault();
		const rect = canvas!.getBoundingClientRect();
		zoomAt(e.clientX - rect.left, e.clientY - rect.top, zoom * Math.exp(-e.deltaY * 0.0012));
	}
	/** 캔버스(맵 뷰포트) 기준 화면 좌표 */
	function toScreen(x: number, z: number): { sx: number; sy: number } {
		const t = transform();
		return { sx: t.cx - mapRect.x + x * t.scale, sy: t.cy - mapRect.y + z * t.scale };
	}
	function toWorld(e: PointerEvent): { x: number; z: number } {
		const rect = wrap!.getBoundingClientRect();
		const t = transform();
		return {
			x: (e.clientX - rect.left - t.cx) / t.scale,
			z: (e.clientY - rect.top - t.cy) / t.scale
		};
	}

	// ── 고스트/라벨 ────────────────────────────────────────────────────────────
	// 맵 자체는 실제 3D 씬 탑다운 렌더가 보여주고, 여기 캔버스는 투명하게 두고
	// 비용/불가 이유 라벨만 그린다. 고스트 메쉬·경로선·격자는 엔진(3D)이 그린다.
	interface GhostInfo {
		kind: DefenseBuildKind;
		level: number;
		evolved: 'ground' | 'air' | null;
		x: number;
		z: number;
		orientation: DefenseWallOrientation;
		valid: boolean;
		range: number;
		reason: string | null;
		padIndex: number;
	}

	function ghostInfo(): GhostInfo | null {
		if (!hover) return null;
		// 맵 바깥(배치 가능 반경 밖)에서는 항목 미리보기를 표시하지 않는다.
		// 맵 안으로 다시 들어오면 자동으로 다시 나타난다.
		if (Math.hypot(hover.x, hover.z) > DEFENSE.maxBuildRadius) return null;
		if (moving) {
			const kind: DefenseBuildKind = moving.type === 'wall' ? 'wall' : (movingTurret?.kind ?? 'ground');
			if (moving.type === 'turret' && !movingTurret) return null;
			if (moving.type === 'wall' && !movingWall) return null;
			const orient = moving.type === 'wall' ? moveOrientation : orientation;
			const snapped = snapDefensePlacement(kind, hover.x, hover.z, orient);
			const reason = validateDefensePlacement(
				kind,
				snapped.x,
				snapped.z,
				orient,
				defense.turrets,
				defense.walls,
				defense.coins,
				{ ignoreId: moving.id, free: true, blockers: defense.blockers }
			);
			let range = 0;
			if (movingTurret) {
				const base = movingTurret.range / (movingTurret.onPad ? DEFENSE.padRangeBonusMult : 1);
				range = base * (snapped.padIndex >= 0 ? DEFENSE.padRangeBonusMult : 1);
			}
			return {
				kind,
				level: moving.type === 'wall' ? movingWall!.level : movingTurret!.level,
				evolved: movingTurret?.evolved ?? null,
				x: snapped.x,
				z: snapped.z,
				orientation: orient,
				valid: reason === null,
				range,
				reason,
				padIndex: snapped.padIndex
			};
		}
		if (tool === 'select') return null;
		const snapped = snapDefensePlacement(tool, hover.x, hover.z, orientation);
		const reason = validateDefensePlacement(
			tool,
			snapped.x,
			snapped.z,
			orientation,
			defense.turrets,
			defense.walls,
			defense.coins,
			{ blockers: defense.blockers }
		);
		return {
			kind: tool,
			level: 1,
			evolved: null,
			x: snapped.x,
			z: snapped.z,
			orientation,
			valid: reason === null,
			range:
				tool === 'wall'
					? 0
					: DEFENSE.turrets[tool].range *
						(snapped.padIndex >= 0 ? DEFENSE.padRangeBonusMult : 1) * defense.turretRangeMult,
			reason,
			padIndex: snapped.padIndex
		};
	}

	function draw(): void {
		if (!canvas || mapRect.w < 10 || mapRect.h < 10) return;
		const ctx = canvas.getContext('2d');
		if (!ctx) return;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		if (
			canvas.width !== Math.round(mapRect.w * dpr) ||
			canvas.height !== Math.round(mapRect.h * dpr)
		) {
			canvas.width = Math.round(mapRect.w * dpr);
			canvas.height = Math.round(mapRect.h * dpr);
		}
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, mapRect.w, mapRect.h);
		const g = ghostInfo();
		if (!g) return;
		const { scale } = transform();
		const s = toScreen(g.x, g.z);
		const color = g.valid ? '#5dff8f' : '#ff5544';
		// 손가락에 가려지지 않게 비용/이동/불가 이유를 고스트 위쪽에 표시
		const reasonKey = g.reason
			? 'defense.fb' +
				g.reason
					.split('-')
					.map((w) => w[0].toUpperCase() + w.slice(1))
					.join('')
			: '';
		const label = !g.valid
			? tr($locale, reasonKey)
			: moving
				? `${tr($locale, 'defense.moveFree')}${g.padIndex >= 0 ? ' · ' + tr($locale, 'defense.padBonus') : ''}`
				: `●${defenseBuildCost(g.kind)}${g.padIndex >= 0 ? ' · ' + tr($locale, 'defense.padBonus') : ''}`;
		ctx.font = '800 12px sans-serif';
		ctx.textAlign = 'center';
		const tw = ctx.measureText(label).width + 16;
		const lx = Math.max(tw / 2 + 4, Math.min(mapRect.w - tw / 2 - 4, s.sx));
		const ly = Math.max(16, s.sy - Math.max(34, 4 * scale));
		ctx.fillStyle = 'rgba(4, 12, 22, 0.88)';
		ctx.beginPath();
		ctx.roundRect(lx - tw / 2, ly - 12, tw, 22, 7);
		ctx.fill();
		ctx.strokeStyle = color;
		ctx.lineWidth = 1.4;
		ctx.stroke();
		ctx.fillStyle = g.valid ? '#c9ffd8' : '#ffb3a8';
		ctx.fillText(label, lx, ly + 3);
	}

	$effect(() => {
		void defense;
		void tool;
		void orientation;
		void moveOrientation;
		void moving;
		void hover;
		void mapRect;
		void zoom;
		void panX;
		void panY;
		draw();
	});

	// 탑다운 카메라 동기화 (줌/팬/크기)
	$effect(() => {
		if (viewW < 10 || viewH < 10 || mapRect.w < 10 || mapRect.h < 10) return;
		const t = transform();
		EventBus.emit('defense-map-view', {
			scale: t.scale,
			cx: t.cx,
			cy: t.cy,
			viewW,
			viewH
		});
	});

	// 고스트 메쉬 (엔진 3D) 동기화
	$effect(() => {
		void defense;
		void tool;
		void orientation;
		void moveOrientation;
		void moving;
		void hover;
		const g = ghostInfo();
		EventBus.emit(
			'defense-map-hover',
			g
				? {
						kind: g.kind,
						level: g.level,
						evolved: g.evolved,
						x: g.x,
						z: g.z,
						orientation: g.orientation,
						valid: g.valid,
						range: g.range
					}
				: null
		);
	});

	// 선택 하이라이트 (엔진 3D) 동기화
	$effect(() => {
		EventBus.emit('defense-map-select', selected);
	});

	onMount(() => {
		const measure = () => {
			if (!wrap) return;
			viewW = wrap.clientWidth;
			viewH = wrap.clientHeight;
			if (mapViewport) {
				const wr = wrap.getBoundingClientRect();
				const mr = mapViewport.getBoundingClientRect();
				mapRect = { x: mr.left - wr.left, y: mr.top - wr.top, w: mr.width, h: mr.height };
			}
		};
		const ro = new ResizeObserver(measure);
		if (wrap) ro.observe(wrap);
		if (mapViewport) ro.observe(mapViewport);
		measure();
		if (viewW > 10 && viewW <= 900 && viewH > viewW) zoom = 1.2;
		// 피드백은 맵 위 토스트가 아니라 커맨드 패널 상태 영역에 표시
		const onFeedback = (...args: unknown[]) => {
			const kind = (args[0] as { kind: string }).kind;
			feedback = tr(
				$locale,
				'defense.fb' +
					kind
						.split('-')
						.map((w) => w[0].toUpperCase() + w.slice(1))
						.join('')
			);
			clearTimeout(feedbackTimer);
			feedbackTimer = window.setTimeout(() => (feedback = ''), 2600);
		};
		EventBus.on('defense-feedback', onFeedback);
		const onPauseSet = (...args: unknown[]) => {
			paused = !!(args[0] as { paused: boolean }).paused;
		};
		EventBus.on('game-pause-set', onPauseSet);
		const onCardOpen = () => (cardOpen = true);
		const onCardChosen = () => (cardOpen = false);
		EventBus.on('level-up', onCardOpen);
		EventBus.on('field-card-offer', onCardOpen);
		EventBus.on('upgrade-chosen', onCardChosen);
		const onKey = (e: KeyboardEvent) => {
			if (paused || cardOpen) return;
			if (e.code === 'Escape') {
				// 설치 모드 Esc 우선순위: 이동 취소 → 구조물 선택 해제(액션 아이콘 닫기)
				// → 건설 도구 취소(연속 설치 종료, 고스트/범위 링 제거).
				// 취소할 게 없을 때만 이벤트를 흘려보내 일시정지 메뉴가 열린다.
				if (moving) { cancelMove(); }
				else if (selected) { selected = null; }
				else if (tool !== 'select') {
					tool = 'select';
					hover = null;
					draggingWall = false;
					dragWallCount = 0;
					dragWallCost = 0;
				} else return;
				e.preventDefault();
				e.stopPropagation();
			}
			else if (e.code === 'Digit1') { cancelMove(); tool = 'select'; hover = null; }
			else if (e.code === 'Digit2') { cancelMove(); selected = null; tool = 'ground'; hover = null; }
			else if (e.code === 'Digit3') { cancelMove(); selected = null; tool = 'antiair'; hover = null; }
			else if (e.code === 'Digit4') { cancelMove(); selected = null; tool = 'hybrid'; hover = null; }
			else if (e.code === 'Digit5') { cancelMove(); selected = null; tool = 'wall'; hover = null; }
			else if (e.code === 'KeyR') rotate();
			else if (
				e.code === 'Enter' &&
				!e.repeat &&
				(e.target as HTMLElement | null)?.tagName !== 'BUTTON'
			)
				startRound();
		};
		window.addEventListener('keydown', onKey, true);
		return () => {
			ro.disconnect();
			clearTimeout(feedbackTimer);
			clearTimeout(coinPopTimer);
			clearTimeout(buildPopTimer);
			EventBus.off('defense-feedback', onFeedback);
			EventBus.off('game-pause-set', onPauseSet);
			EventBus.off('level-up', onCardOpen);
			EventBus.off('field-card-offer', onCardOpen);
			EventBus.off('upgrade-chosen', onCardChosen);
			window.removeEventListener('keydown', onKey, true);
		};
	});

	// ── 입력 ───────────────────────────────────────────────────────────────────
	function hitTest(x: number, z: number): { type: 'turret' | 'wall' | 'core'; id: number } | null {
		// 터치 타깃을 실제 크기보다 넉넉하게 (화면 기준 약 18px)
		const touchWorld = 18 / Math.max(0.5, transform().scale);
		if (Math.hypot(x, z) <= DEFENSE.coreRadius + Math.max(1.6, touchWorld * 0.7))
			return { type: 'core', id: 0 };
		let best: { type: 'turret' | 'wall'; id: number } | null = null;
		let bestD = Math.max(2.4, touchWorld);
		for (const t of defense.turrets) {
			const d = Math.hypot(t.x - x, t.z - z);
			if (d < bestD) {
				bestD = d;
				best = { type: 'turret', id: t.id };
			}
		}
		for (const w of defense.walls) {
			const abx = w.bx - w.ax;
			const abz = w.bz - w.az;
			const lenSq = abx * abx + abz * abz;
			const tt =
				lenSq < 1e-9
					? 0
					: Math.max(0, Math.min(1, ((x - w.ax) * abx + (z - w.az) * abz) / lenSq));
			const d = Math.hypot(x - (w.ax + abx * tt), z - (w.az + abz * tt));
			if (d < bestD && d < Math.max(1.8, touchWorld * 0.8)) {
				bestD = d;
				best = { type: 'wall', id: w.id };
			}
		}
		return best;
	}

	function tryBuildAt(x: number, z: number, quiet = false): void {
		if (tool === 'select') return;
		const snapped = snapDefensePlacement(tool, x, z, orientation);
		const reason = validateDefensePlacement(
			tool,
			snapped.x,
			snapped.z,
			orientation,
			defense.turrets,
			defense.walls,
			defense.coins,
			{ blockers: defense.blockers }
		);
		// 드래그 연속 설치 중에는 불가능한 셀을 조용히 건너뛴다 (토스트 스팸 방지)
		if (quiet && reason) return;
		if (!reason) {
			pendingBuildPrevMaxId = Math.max(
				0,
				...defense.turrets.map((t) => t.id),
				...defense.walls.map((w) => w.id)
			);
			if (tool === 'wall') {
				dragWallCount += 1;
				dragWallCost += defenseBuildCost('wall');
			}
		}
		EventBus.emit('defense-build-at', {
			kind: tool,
			x: snapped.x,
			z: snapped.z,
			orientation
		});
	}

	function beginMove(type: 'turret' | 'wall', id: number): void {
		tool = 'select';
		selected = { type, id };
		moving = { type, id };
		if (type === 'wall') {
			const w = defense.walls.find((x) => x.id === id);
			if (w) {
				moveOrientation =
					Math.abs(w.bx - w.ax) >= Math.abs(w.bz - w.az) ? 'horizontal' : 'vertical';
				hover = { x: (w.ax + w.bx) / 2, z: (w.az + w.bz) / 2 };
			}
		} else {
			const t = defense.turrets.find((x) => x.id === id);
			if (t) hover = { x: t.x, z: t.z };
		}
	}

	function cancelMove(): void {
		moving = null;
		dragMove = null;
	}

	/** 이동 확정 시도. 성공하면 true. 실패 시 이유 피드백 후 이동 모드 유지(버튼 방식) */
	function tryDropMove(): boolean {
		if (!moving || !hover) return false;
		const g = ghostInfo();
		if (!g) return false;
		if (!g.valid) {
			if (g.reason) EventBus.emit('defense-feedback', { kind: g.reason });
			return false;
		}
		EventBus.emit('defense-move', {
			id: moving.id,
			x: g.x,
			z: g.z,
			orientation: g.orientation
		});
		moving = null;
		dragMove = null;
		return true;
	}

	function startPinch(): void {
		// 두 손가락이 닿으면 진행 중이던 탭/벽 드래그/팬/구조물 드래그를 취소하고
		// 그림판처럼 핀치 확대·축소 + 이동으로 전환한다 (건설 도구 선택 중에도 가능)
		pendingTap = null;
		draggingWall = false;
		dragWallCount = 0;
		dragWallCost = 0;
		panStart = null;
		if (dragMove?.active) cancelMove();
		dragMove = null;
		hover = null;
		const pts = [...activePointers.values()];
		const rect = canvas!.getBoundingClientRect();
		const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
		const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
		const t = transform();
		pinch = {
			dist: Math.max(10, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)),
			zoom,
			anchorX: (mapRect.x + midX - t.cx) / t.scale,
			anchorZ: (mapRect.y + midY - t.cy) / t.scale
		};
	}

	function onPointerDown(e: PointerEvent): void {
		if (!canvas) return;
		canvas.setPointerCapture(e.pointerId);
		activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (activePointers.size === 2) {
			startPinch();
			return;
		}
		if (pinch) return;
		const w = toWorld(e);
		// 맵 바깥 클릭: 건설 도구 해제, 이동 중이면 이동 취소+선택 해제
		if (Math.hypot(w.x, w.z) > DEFENSE.maxBuildRadius && !hitTest(w.x, w.z)) {
			if (moving) {
				cancelMove();
				selected = null;
			} else if (tool !== 'select') {
				tool = 'select';
				hover = null;
			} else {
				// 선택 도구: 맵 바깥 빈 곳에서도 드래그 팬은 가능하게
				panStart = { px: e.clientX, py: e.clientY, panX, panY, moved: false };
			}
			return;
		}
		// 이동 모드(버튼 방식): 목적지 탭으로 확정. 실패하면 이유를 알리고 유지
		if (moving && !dragMove?.active) {
			hover = w;
			tryDropMove();
			return;
		}
		hover = w;
		const hit = hitTest(w.x, w.z);
		if (hit && tool === 'select') {
			selected = hit;
			// 구조물을 끌면 이동, 그냥 탭하면 선택 (팬은 빈 곳 드래그와 구분)
			if (hit.type === 'turret' || hit.type === 'wall') {
				dragMove = { type: hit.type, id: hit.id, px: e.clientX, py: e.clientY, active: false };
			} else {
				// 코어 위에서도 드래그 팬 가능 (탭 선택은 유지)
				panStart = { px: e.clientX, py: e.clientY, panX, panY, moved: false, keep: true };
			}
			return;
		}
		if (tool === 'select') {
			// 선택 도구 드래그 = 맵 팬 (줌 배율과 무관). 탭이면 안내 (pointerup 판정)
			panStart = { px: e.clientX, py: e.clientY, panX, panY, moved: false };
			return;
		}
		if (hit) {
			selected = hit;
			panStart = { px: e.clientX, py: e.clientY, panX, panY, moved: false, keep: true };
			return;
		}
		selected = null;
		if (tool === 'wall') {
			// 벽은 기존 규칙대로 드래그 연속 설치
			dragWallCount = 0;
			dragWallCost = 0;
			tryBuildAt(w.x, w.z);
			draggingWall = true;
			const snapped = snapDefensePlacement('wall', w.x, w.z, orientation);
			lastWallKey = `${snapped.x},${snapped.z}`;
		} else {
			// 타워는 짧은 탭에서만 배치하고, 드래그하면 맵 팬으로 전환한다
			pendingTap = { px: e.clientX, py: e.clientY, x: w.x, z: w.z };
		}
	}

	function onPointerMove(e: PointerEvent): void {
		if (activePointers.has(e.pointerId)) {
			activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		}
		if (pinch && activePointers.size >= 2) {
			const pts = [...activePointers.values()];
			const rect = canvas!.getBoundingClientRect();
			const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
			const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
			const dist = Math.max(10, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
			zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, pinch.zoom * (dist / pinch.dist)));
			const scale =
				(Math.min(Math.max(80, mapRect.w), Math.max(80, mapRect.h)) / (WORLD_HALF * 2)) * zoom;
			// 두 손가락 중심 아래 지점이 손가락을 따라오게 (줌+팬 동시)
			panX = mapRect.x + midX - pinch.anchorX * scale - (mapRect.x + mapRect.w / 2);
			panY = mapRect.y + midY - pinch.anchorZ * scale - (mapRect.y + mapRect.h / 2);
			clampPan();
			return;
		}
		const w = toWorld(e);
		hover = w;
		if (pendingTap) {
			if (Math.hypot(e.clientX - pendingTap.px, e.clientY - pendingTap.py) > 12) {
				// 드래그로 판정: 배치하지 않고 맵 팬 시작
				panStart = { px: pendingTap.px, py: pendingTap.py, panX, panY, moved: true };
				pendingTap = null;
				hover = null;
			} else return;
		}
		if (dragMove && !dragMove.active) {
			if (Math.hypot(e.clientX - dragMove.px, e.clientY - dragMove.py) > 10) {
				dragMove.active = true;
				beginMove(dragMove.type, dragMove.id);
				hover = w;
			}
			return;
		}
		if (dragMove?.active) return; // 고스트가 손가락을 따라간다
		if (panStart) {
			const dx = e.clientX - panStart.px;
			const dy = e.clientY - panStart.py;
			if (Math.hypot(dx, dy) > 7) panStart.moved = true;
			if (panStart.moved) {
				panX = panStart.panX + dx;
				panY = panStart.panY + dy;
				clampPan();
				hover = null;
			}
			return;
		}
		if (draggingWall && tool === 'wall') {
			const snapped = snapDefensePlacement('wall', w.x, w.z, orientation);
			const key = `${snapped.x},${snapped.z}`;
			if (key !== lastWallKey) {
				lastWallKey = key;
				tryBuildAt(w.x, w.z, true);
			}
		}
	}

	function endPointer(e: PointerEvent): boolean {
		activePointers.delete(e.pointerId);
		if (pinch) {
			// 핀치 중 손가락을 떼도 배치/선택이 발동하지 않게 전부 뗄 때까지 유지
			if (activePointers.size === 0) pinch = null;
			return true;
		}
		return false;
	}

	function onPointerUp(e: PointerEvent): void {
		if (endPointer(e)) return;
		// 터치는 hover가 없어 탭이 끝나면 고스트·범위 링을 비운다.
		// 배치/선택 뒤 마지막 탭 위치에 원형 링 잔상이 남지 않게 한다.
		const clearTouchHover = () => {
			if (e.pointerType === 'touch') hover = null;
		};
		if (pendingTap) {
			// 짧은 탭 = 배치
			const w = toWorld(e);
			dragWallCount = 0;
			dragWallCost = 0;
			tryBuildAt(w.x, w.z);
			pendingTap = null;
			clearTouchHover();
			return;
		}
		if (dragMove?.active) {
			// 드래그 드롭: 불가능한 자리면 원래 위치 유지 + 이유 피드백
			if (!tryDropMove()) cancelMove();
			dragMove = null;
			clearTouchHover();
			return;
		}
		dragMove = null;
		if (panStart && !panStart.moved && !panStart.keep) {
			selected = null;
			// 조용히 아무 일도 안 일어나는 경로 방지 — 항목 선택을 안내
			EventBus.emit('defense-feedback', { kind: 'pick-tool' });
		}
		panStart = null;
		draggingWall = false;
		lastWallKey = '';
		dragWallCount = 0;
		dragWallCost = 0;
		clearTouchHover();
	}

	function onPointerCancel(e: PointerEvent): void {
		if (endPointer(e)) return;
		if (e.pointerType === 'touch') hover = null;
		pendingTap = null;
		if (dragMove?.active) cancelMove();
		dragMove = null;
		panStart = null;
		draggingWall = false;
		lastWallKey = '';
		dragWallCount = 0;
		dragWallCost = 0;
	}

	function rotate(): void {
		if (moving?.type === 'wall') {
			moveOrientation = moveOrientation === 'horizontal' ? 'vertical' : 'horizontal';
		} else {
			orientation = orientation === 'horizontal' ? 'vertical' : 'horizontal';
		}
	}

	function startRound(): void {
		cancelMove();
		EventBus.emit('defense-start-round');
	}

	// 건설 그룹 항목 (선택·회전·되돌리기는 도구 그룹으로 분리)
	const palette: { tool: Tool; label: string; cls: string }[] = [
		{ tool: 'ground', label: 'defense.buildGround', cls: 'ground' },
		{ tool: 'antiair', label: 'defense.buildAntiair', cls: 'antiair' },
		{ tool: 'hybrid', label: 'defense.buildHybrid', cls: 'hybrid' },
		{ tool: 'wall', label: 'defense.buildWall', cls: 'wall' }
	];

	function palettePrice(t: Tool): string {
		if (t === 'select') return '';
		return `●${defenseBuildCost(t)}`;
	}
	function paletteCount(t: Tool): string {
		if (t === 'wall') return `${defense.wallCount}/${defense.maxWalls}`;
		if (t === 'select') return '';
		return `${defense.turretCount}/${defense.maxTurrets}`;
	}
	function paletteUnaffordable(t: Tool): boolean {
		return t !== 'select' && defense.coins < defenseBuildCost(t);
	}
	function paletteDisabled(t: Tool): boolean {
		if (t === 'select') return false;
		if (defense.coins < defenseBuildCost(t)) return true;
		return t === 'wall'
			? defense.wallCount >= defense.maxWalls
			: defense.turretCount >= defense.maxTurrets;
	}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class={['defense-map', { 'tray-collapsed': trayCollapsed }]}
	bind:this={wrap}
	onpointermove={(e) => {
		// 포인터가 맵 뷰포트 밖(패널·상단 바 위)으로 나가면 고스트를 숨긴다
		if (e.target !== canvas && !draggingWall && !dragMove?.active) hover = null;
	}}
	onpointerdown={(e) => {
		emptyClickStart =
			e.target === canvas || (e.target as HTMLElement).closest('button, a, input')
				? null
				: { px: e.clientX, py: e.clientY };
	}}
	onpointerup={(e) => {
		// 버튼이 아닌 빈 영역을 클릭하면 선택 항목 해제 (스크롤 드래그는 제외)
		if (
			emptyClickStart &&
			Math.hypot(e.clientX - emptyClickStart.px, e.clientY - emptyClickStart.py) < 7
		) {
			if (moving) {
				cancelMove();
				selected = null;
			} else if (tool !== 'select') {
				tool = 'select';
				hover = null;
			}
		}
		emptyClickStart = null;
	}}
>
	<!-- 상단 바: 라운드 정보 + 자원 칩 + 경로 범례 (한 구역) -->
	<div class="defense-map-top g-panel">
		<div class="defense-map-top-row">
			<div class="defense-map-title">
				<strong>
					{tr($locale, 'defense.roundWaiting', {
						wave: defense.wave,
						final: defense.finalWave
					})}
				</strong>
				<span class="defense-map-next">
					{tr($locale, 'defense.prepNext', {
						count: defense.enemyCount,
						flying: defense.flyingCount
					})}
					{#if defense.flyingCount > 0}<span class="threat-badge flying"><i class="threat-dia" aria-hidden="true"></i>{defense.flyingCount}</span>{/if}
					{#if defense.hasBoss}<span class="threat-badge boss">{tr($locale, 'defense.prepBoss')}</span>{/if}
					· {tr($locale, 'defense.incomingFrom', { dirs: dirNames(defense.spawnDirs) })}
				</span>
			</div>
			<div class="defense-map-stats">
				<span class={['g-chip', 'diff-chip', `diff-chip--${defense.difficulty}`]}>
					{tr(
						$locale,
						'defense.diff' +
							defense.difficulty.charAt(0).toUpperCase() +
							defense.difficulty.slice(1)
					)}
				</span>
				<span class={['g-chip', { pop: coinPop }]}><i class="g-coin-ic"></i><span class="g-num">{defense.coins}</span></span>
				<span class={['g-chip', { danger: coreDanger }]}>
					<i class="g-core-ic"></i><span class="g-num">{defense.coreHp}/{defense.coreMaxHp}</span>
				</span>
				<span class={['g-chip', { over: defense.elapsedSec > defense.targetRunSec }]}>
					<i class="g-clock-ic"></i><span class="g-num">
						{formatTime(defense.elapsedSec)} / {formatTime(defense.targetRunSec)}
					</span>
				</span>
				<button type="button" class="g-icon-btn" onclick={onPause} aria-label="Pause">
					<span class="g-pause-ic" aria-hidden="true"></span>
				</button>
			</div>
		</div>
		<div class="defense-map-top-row sub">
			<div class="defense-legend">
				<span><i class="legend-line ground"></i>{tr($locale, 'defense.pathGround')}</span>
				{#if defense.flyingCount > 0}
					<span><i class="legend-line flying"></i>{tr($locale, 'defense.pathFlying')}</span>
				{/if}
				{#if defense.paths.some((p) => p.blocked)}
					<span><i class="legend-line blocked"></i>{tr($locale, 'defense.pathBlocked')}</span>
				{/if}
			</div>
			<div class="defense-map-hint">{tr($locale, 'defense.hintMap')}</div>
		</div>
	</div>
	<!-- 맵 뷰포트: 탑다운 씬이 이 영역 안에만 프레이밍된다 -->
	<div class="defense-map-viewport" bind:this={mapViewport}>
		<canvas
			bind:this={canvas}
			class="defense-map-canvas"
			style="width:{mapRect.w}px;height:{mapRect.h}px"
			onpointerdown={onPointerDown}
			onpointermove={onPointerMove}
			onpointerup={onPointerUp}
			onpointercancel={onPointerCancel}
			onwheel={onWheel}
			onpointerleave={() => (hover = null)}
		></canvas>
		{#if actionBar && !moving}
			<!-- 선택한 구조물 바로 위 액션 아이콘: 강화/진화/이동/회수 (코어는 수리) -->
			<div
				class={['defense-action-bar', { below: actionBar.below }]}
				style="left:{actionBar.left}px;top:{actionBar.top}px;--stem-x:{actionBar.stemX}px"
				role="group"
				aria-label={tr($locale, 'defense.sectionSelect')}
				onpointerdown={(e) => e.stopPropagation()}
			>
				{#if selected?.type === 'core'}
					<button
						type="button"
						class="action-btn repair"
						disabled={defense.coins < DEFENSE.coreRepairCost ||
							defense.coreHp >= defense.coreMaxHp}
						title={defense.coreHp >= defense.coreMaxHp
							? tr($locale, 'defense.fbCoreFull')
							: defense.coins < DEFENSE.coreRepairCost
								? tr($locale, 'defense.fbInsufficient')
								: tr($locale, 'defense.repair')}
						onclick={() => EventBus.emit('defense-repair')}
					>
						<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 8v8M8 12h8" /></svg>
						<span class="action-label">{tr($locale, 'defense.repairShort')}</span>
						<span class={['action-cost', { poor: defense.coins < DEFENSE.coreRepairCost }]}>
							{#if defense.coreHp >= defense.coreMaxHp}{tr($locale, 'defense.maxLevel')}{:else}<i class="g-coin-ic"></i>{DEFENSE.coreRepairCost}{/if}
						</span>
					</button>
				{:else if selStructure}
										{#if selectedTurret?.canEvolve}
						<button
							type="button"
							class="action-btn evolve"
							disabled={defense.coins < DEFENSE.evolution.cost}
							title={defense.coins < DEFENSE.evolution.cost
								? tr($locale, 'defense.fbInsufficient')
								: tr($locale, 'defense.evolveGround')}
							onclick={() =>
								EventBus.emit('defense-evolve', { id: selectedTurret!.id, mode: 'ground' })}
						>
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l7 11H5z" /><path d="M4 20h16" /></svg>
							<span class="action-label">{tr($locale, 'defense.evolveGroundShort')}</span>
							<span class={['action-cost', { poor: defense.coins < DEFENSE.evolution.cost }]}><i class="g-coin-ic"></i>{DEFENSE.evolution.cost}</span>
						</button>
						<button
							type="button"
							class="action-btn evolve air"
							disabled={defense.coins < DEFENSE.evolution.cost}
							title={defense.coins < DEFENSE.evolution.cost
								? tr($locale, 'defense.fbInsufficient')
								: tr($locale, 'defense.evolveAir')}
							onclick={() =>
								EventBus.emit('defense-evolve', { id: selectedTurret!.id, mode: 'air' })}
						>
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 16c5-7 11-10 18-10-1.5 6-6 10-12 11l-6-1z" /><path d="M3 21h10" /></svg>
							<span class="action-label">{tr($locale, 'defense.evolveAirShort')}</span>
							<span class={['action-cost', { poor: defense.coins < DEFENSE.evolution.cost }]}><i class="g-coin-ic"></i>{DEFENSE.evolution.cost}</span>
						</button>
					{:else if selStructure.nextUpgradeCost !== null}
						<button
							type="button"
							class="action-btn upgrade"
							disabled={defense.coins < selStructure.nextUpgradeCost}
							title={defense.coins < selStructure.nextUpgradeCost
								? tr($locale, 'defense.fbInsufficient')
								: tr($locale, 'defense.upgrade')}
							onclick={() => EventBus.emit('defense-upgrade', { id: selStructure.id })}
						>
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" /><path d="M6 20l6-6 6 6" /></svg>
							<span class="action-label">{tr($locale, 'defense.upgrade')}</span>
							<span class={['action-cost', { poor: defense.coins < selStructure.nextUpgradeCost }]}><i class="g-coin-ic"></i>{selStructure.nextUpgradeCost}</span>
						</button>
					{:else}
						<button type="button" class="action-btn upgrade" disabled title={tr($locale, 'defense.fbMaxLevel')}>
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" /><path d="M6 20l6-6 6 6" /></svg>
							<span class="action-label">{tr($locale, 'defense.upgrade')}</span>
							<span class="action-cost max">{tr($locale, 'defense.maxLevel')}</span>
						</button>
					{/if}
					<button
						type="button"
						class="action-btn move"
						title={tr($locale, 'defense.move')}
						onclick={() => beginMove(selectedTurret ? 'turret' : 'wall', selStructure.id)}
					>
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M3 12h18M12 3L9 6m3-3 3 3M12 21l-3-3m3 3 3-3M3 12l3-3M3 12l3 3M21 12l-3-3m3 3-3 3" /></svg>
						<span class="action-label">{tr($locale, 'defense.move')}</span>
						<span class="action-cost free">{tr($locale, 'defense.moveFreeShort')}</span>
					</button>
					<button
						type="button"
						class="action-btn reclaim"
						title={tr($locale, 'defense.reclaim')}
						onclick={() => EventBus.emit('defense-reclaim', { id: selStructure.id })}
					>
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5" /><path d="M4 9h9a7 7 0 0 1 0 14h-3" /></svg>
						<span class="action-label">{tr($locale, 'defense.reclaim')}</span>
						<span class="action-cost refund"><i class="g-coin-ic"></i>+{selStructure.refund}</span>
					</button>
				{/if}
			</div>
		{/if}
	</div>

	<!-- 커맨드 패널: 데스크톱 RTS 프레임 / 모바일 맵 위 플로팅 트레이 -->
	<div class="defense-command-panel">
		<button
			type="button"
			class="tray-toggle"
			aria-expanded={!trayCollapsed}
			onclick={() => (trayCollapsed = !trayCollapsed)}
		>
			<span class="tray-toggle-bar" aria-hidden="true"></span>
			{tr($locale, trayCollapsed ? 'defense.trayExpand' : 'defense.trayCollapse')}
		</button>
		<div class="defense-panel-status">
			{#if feedback}
				<div class="defense-feedback">{feedback}</div>
			{/if}
			{#if dragWallCount > 0}
				<div class="defense-drag-cost">
					{tr($locale, 'defense.buildWall')} ×{dragWallCount} · <i class="g-coin-ic"></i>{dragWallCost}
				</div>
			{/if}
			{#if moving}
				<div class="defense-move-banner">
					<span>{tr($locale, 'defense.moveHint')}</span>
					{#if moving.type === 'wall'}
						<button type="button" class="g-btn g-btn--secondary" onclick={rotate}>{tr($locale, 'defense.rotateWall')}</button>
					{/if}
					<button type="button" class="g-btn g-btn--danger" onclick={cancelMove}>{tr($locale, 'defense.moveCancel')}</button>
				</div>
			{/if}
	<!-- 선택 정보 그룹 -->
	{#if !moving && (selectedTurret || selectedWall || selected?.type === 'core')}
		<div class="defense-section defense-section--select">
			<div class="defense-section-title">
				{tr($locale, 'defense.sectionSelect')}
				<span class="esc-hint">ESC {tr($locale, 'defense.escCancel')}</span>
			</div>
		<div class="defense-select-panel">
			<div class="select-head">
				{#if selected?.type === 'core'}
					<strong>
						<i class="g-core-ic"></i>
						{tr($locale, 'defense.core')} {defense.coreHp}/{defense.coreMaxHp}
					</strong>
				{:else if selectedTurret}
					<strong>
						{tr(
							$locale,
							selectedTurret.kind === 'ground'
								? 'defense.buildGround'
								: selectedTurret.kind === 'antiair'
									? 'defense.buildAntiair'
									: 'defense.buildHybrid'
						)}
						<span class="select-lv">
							{tr($locale, 'defense.level', { level: selectedTurret.level })}
						</span>
						{#if selectedTurret.onPad}
							<span class="select-pad">{tr($locale, 'defense.padBonus')}</span>
						{/if}
					</strong>
				{:else if selectedWall}
					<strong>
						{tr($locale, 'defense.buildWall')}
						<span class="select-lv">
							{tr($locale, 'defense.level', { level: selectedWall.level })}
						</span>
						<span class="select-hp">{Math.round(selectedWall.hpRatio * 100)}%</span>
					</strong>
				{/if}
				<button
					type="button"
					class="g-icon-btn select-close"
					aria-label="Close"
					onclick={() => (selected = null)}><svg class="ui-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button
				>
			</div>
			<p class="select-action-hint">{tr($locale, 'defense.selectActionHint')}</p>
		</div>
		</div>
	{:else if !moving}
		<div class="defense-section defense-section--select defense-select-none">
			<div class="defense-section-title">{tr($locale, 'defense.sectionSelect')}</div>
			<p>{tr($locale, 'defense.selectNone')}</p>
		</div>
	{/if}
		</div>
		<div class="defense-panel-main">
			<div class="defense-panel-col">
	<!-- 건설 그룹: 기물 커맨드 그리드 3열 (넘치면 영역 내 스크롤) -->
	<div class={['defense-section', 'defense-section--build', { 'guide-glow': !hasStructures, 'build-pop': buildPop }]}>
		<div class="defense-section-title">
			{tr($locale, 'defense.sectionBuild')}
			{#if tool !== 'select'}<span class="esc-hint">ESC {tr($locale, 'defense.escCancel')}</span>{/if}
		</div>
		{#if !hasStructures}
			<p class="defense-guide-hint">{tr($locale, 'defense.guideBuild')}</p>
		{/if}
	<div class="defense-palette" role="toolbar" aria-label={tr($locale, 'defense.sectionBuild')}>
		{#each palette as item (item.tool)}
			<button
				type="button"
				class={['palette-btn', item.cls, { active: tool === item.tool, unaffordable: paletteUnaffordable(item.tool) }]}
				disabled={paletteDisabled(item.tool)}
				onclick={() => { cancelMove(); selected = null; hover = null; tool = item.tool; }}
			>
				{#if item.tool === 'select'}
					<span class="palette-cursor" aria-hidden="true"></span>
				{:else if item.tool === 'wall' && wallSpriteUrl(1)}
					<img class="palette-icon" src={wallSpriteUrl(1)} alt="" draggable="false" />
				{:else if (item.tool === 'ground' || item.tool === 'antiair' || item.tool === 'hybrid') && turretSpriteUrl(item.tool, 1, null)}
					<img
						class="palette-icon"
						src={turretSpriteUrl(item.tool, 1, null)}
						alt=""
						draggable="false"
					/>
				{/if}
				<span class="palette-label">{tr($locale, item.label)}</span>
				{#if palettePrice(item.tool)}
					<span class="palette-price">
						<i class="g-coin-ic"></i>{defenseBuildCost(item.tool as DefenseBuildKind)}
					</span>
				{/if}
				{#if paletteCount(item.tool)}
					<span class="palette-count">{paletteCount(item.tool)}</span>
				{/if}
			</button>
		{/each}
	</div>
	</div>
	<!-- 도구 그룹 -->
	<div class="defense-section defense-section--tools">
		<div class="defense-section-title">{tr($locale, 'defense.sectionTools')}</div>
	<div class="defense-palette defense-tools" role="toolbar" aria-label={tr($locale, 'defense.sectionTools')}>
		<button
			type="button"
			class={['palette-btn', 'select', { active: tool === 'select' }]}
			onclick={() => { cancelMove(); tool = 'select'; hover = null; }}
		>
			<span class="palette-cursor" aria-hidden="true"></span>
			<span class="palette-label">{tr($locale, 'defense.toolSelect')}</span>
		</button>
		<button type="button" class="palette-btn rotate" onclick={rotate}>
			<svg class="palette-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.6M20 3v5h-5" /></svg>
			<span class="palette-label">{tr($locale, 'defense.rotateWall')}</span>
			<span class={['palette-price', 'orient-bar', { vertical: (moving?.type === 'wall' ? moveOrientation : orientation) === 'vertical' }]} aria-hidden="true"><i></i></span>
		</button>
		<button
			type="button"
			class="palette-btn undo"
			disabled={lastBuiltId === null}
			onclick={() => {
				if (lastBuiltId !== null) {
					EventBus.emit('defense-reclaim', { id: lastBuiltId });
					lastBuiltId = null;
				}
			}}
		>
			<svg class="palette-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5M4 9h9a7 7 0 0 1 0 14h-3" /></svg>
			<span class="palette-label">{tr($locale, 'defense.undoBuild')}</span>
		</button>
	</div>
	</div>
			</div>
			<div class="defense-panel-col defense-panel-col--side">
			<!-- 보기 그룹 -->
			<div class="defense-section defense-section--view">
				<div class="defense-section-title">{tr($locale, 'defense.sectionView')}</div>
				<div class="defense-zoom" role="group" aria-label={tr($locale, 'defense.sectionView')}>
					<!-- 전체 터렛 공격범위 토글: 텍스트 없는 아이콘 버튼 (꺼짐=흐린 레이더+사선, 켜짐=밝은 레이더+활성 링) -->
					<button
						type="button"
						class={['g-icon-btn', 'range-toggle', { active: defense.showRanges }]}
						aria-pressed={defense.showRanges}
						aria-label={tr($locale, defense.showRanges ? 'defense.hideRanges' : 'defense.showRanges')}
						title={tr($locale, defense.showRanges ? 'defense.hideRanges' : 'defense.showRanges')}
						onclick={() => EventBus.emit('defense-show-ranges', { show: !defense.showRanges })}
					>
						<svg class="ui-svg range-svg" viewBox="0 0 24 24" aria-hidden="true">
							<circle cx="12" cy="12" r="8.5" />
							<circle cx="12" cy="12" r="4.5" />
							<path d="M12 12 18 6" />
							<circle class="range-dot" cx="12" cy="12" r="1.4" />
							{#if !defense.showRanges}
								<path class="range-slash" d="M4.5 19.5 19.5 4.5" />
							{/if}
						</svg>
					</button>
					<button type="button" class="g-icon-btn" aria-label="zoom in" onclick={() => setZoom(zoom + 0.4)}>+</button>
					<button type="button" class="g-icon-btn" aria-label="zoom out" onclick={() => setZoom(zoom - 0.4)}>−</button>
					{#if zoom !== 1 || panX !== 0 || panY !== 0}
						<button type="button" class="g-icon-btn" aria-label="zoom reset" onclick={resetView}><svg class="ui-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.6M4 3v5h5" /></svg></button>
					{/if}
				</div>
			</div>
			<!-- 진행 그룹: 가장 아래, 라운드 시작이 가장 눈에 띄게 -->
			<div class="defense-section defense-section--progress">
				<div class="defense-section-title">{tr($locale, 'defense.sectionProgress')}</div>
		<button
			type="button"
			class="g-btn g-btn--secondary defense-mode-btn"
			onclick={() => {
				cancelMove();
				EventBus.emit('defense-view-mode', { view: 'enter' });
			}}
		>
			{tr($locale, 'defense.enterMap')}
		</button>
		<button type="button" class={['g-btn', 'g-btn--primary', 'defense-start-btn', { 'guide-dim': !hasStructures }]} onclick={startRound}>
			<span class="g-play-ic" aria-hidden="true"></span>
			{tr($locale, 'defense.startRound', { wave: defense.wave })}
		</button>
			</div>
			</div>
		</div>
	</div>
</div>

<style>
	/*
	 * 스타크래프트식 RTS 프레임: 상단 정보 바 / 맵 뷰포트 / 커맨드 패널이
	 * 고정된 영역으로 완전히 분리된다. 어떤 요소도 다른 영역 위에 떠서
	 * 가리거나 잘리지 않는다. 세로 화면은 하단 패널, 가로 화면은 우측 패널.
	 * 맵 뷰포트 영역은 JS가 실측해 탑다운 카메라 프레이밍에 쓴다.
	 */
	.defense-map {
		position: absolute;
		inset: 0;
		z-index: 34;
		/* .hud 가 pointer-events:none 이라 명시하지 않으면 탭이 통과한다 */
		pointer-events: auto;
		overflow: hidden;
		display: grid;
		grid-template-rows: auto minmax(0, 1fr) auto;
		grid-template-columns: minmax(0, 1fr);
		grid-template-areas:
			'top'
			'map'
			'panel';
		/* 루트는 투명해야 한다: 뒤의 3D 캔버스(탑다운 씬)가 맵 뷰포트
		   영역으로 비쳐 보이는 구조라, 불투명 배경을 깔면 맵이 사라진다.
		   상단 바·커맨드 패널만 각자 불투명 배경을 가진다. */
		background: transparent;
		touch-action: none;
		user-select: none;
		-webkit-user-select: none;
		font-family: var(--g-font);
	}

	/* ── 상단 정보 바 ── */
	.defense-map-top {
		grid-area: top;
		background: linear-gradient(165deg, #102036, #070f1c);
		padding: calc(env(safe-area-inset-top, 0px) + 6px)
			calc(env(safe-area-inset-right, 0px) + 12px) 8px
			calc(env(safe-area-inset-left, 0px) + 12px);
		display: flex;
		flex-direction: column;
		gap: 3px;
		border: none;
		border-bottom: 2px solid var(--g-line);
		border-radius: 0;
		box-shadow:
			0 6px 18px rgba(0, 0, 0, 0.5),
			inset 0 -1px 0 rgba(255, 255, 255, 0.06);
	}
	.defense-map-top-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 6px 14px;
		min-width: 0;
	}
	.defense-map-title {
		display: flex;
		flex-direction: column;
		gap: 1px;
		min-width: 0;
		flex: 1 1 180px;
	}
	.defense-map-title strong {
		font-size: 1.02rem;
		font-weight: 900;
		letter-spacing: 0.03em;
		color: #8dffb0;
		text-shadow: 0 0 10px rgba(63, 224, 124, 0.35);
	}
	.defense-map-next {
		font-size: 0.76rem;
		font-weight: 600;
		color: var(--g-ink-dim);
		line-height: 1.35;
	}
	.defense-map-stats {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 7px;
		flex: 0 1 auto;
	}
	.diff-chip { font-weight: 900; letter-spacing: 0.08em; }
	.diff-chip--easy { color: #3fe07c; }
	.diff-chip--normal { color: #33ccff; }
	.diff-chip--hard { color: #ff9a3c; }
	.diff-chip--hell { color: #ff5566; }
	.defense-map-stats .g-icon-btn {
		width: 40px;
		height: 40px;
		min-width: 40px;
	}
	.defense-legend {
		display: flex;
		flex-wrap: wrap;
		gap: 3px 14px;
		color: var(--g-ink-dim);
		font-size: 0.72rem;
		font-weight: 700;
	}
	.defense-legend span {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		white-space: nowrap;
	}
	.legend-line {
		display: inline-block;
		width: 24px;
		height: 0;
		border-top: 3.5px solid #ffd34d;
		border-radius: 2px;
		box-shadow: 0 0 6px rgba(255, 211, 77, 0.7);
	}
	.legend-line.flying {
		border-top: 3.5px dotted #cc82ff;
		box-shadow: 0 0 6px rgba(204, 130, 255, 0.7);
	}
	.legend-line.blocked {
		border-top-color: #ff4444;
		box-shadow: 0 0 6px rgba(255, 68, 68, 0.7);
	}
	.defense-map-hint {
		font-size: 0.72rem;
		font-weight: 600;
		color: rgba(196, 224, 245, 0.6);
		line-height: 1.35;
	}

	/* ── 맵 뷰포트: 탑다운 씬 전용 영역 (투명하게 비쳐 보임) ── */
	.defense-map-viewport {
		grid-area: map;
		position: relative;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		background: transparent;
		box-shadow:
			inset 0 0 0 1px rgba(0, 213, 255, 0.16),
			inset 0 10px 18px rgba(0, 0, 0, 0.45),
			inset 0 -10px 18px rgba(0, 0, 0, 0.45);
	}
	.defense-map-canvas {
		position: absolute;
		inset: 0;
		display: block;
		touch-action: none;
		cursor: crosshair;
	}

	/* ── 커맨드 패널 ── */
	.defense-command-panel {
		grid-area: panel;
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 9px calc(env(safe-area-inset-right, 0px) + 12px)
			calc(env(safe-area-inset-bottom, 0px) + 10px)
			calc(env(safe-area-inset-left, 0px) + 12px);
		background: linear-gradient(165deg, #102036, #070f1c);
		border-top: 2px solid var(--g-line);
		box-shadow:
			0 -6px 18px rgba(0, 0, 0, 0.5),
			inset 0 1px 0 rgba(255, 255, 255, 0.07);
		color: var(--g-ink);
	}
	.defense-panel-status:empty {
		display: none;
	}
	.defense-panel-status {
		display: flex;
		flex-direction: column;
		gap: 7px;
	}
	.defense-feedback {
		align-self: center;
		background: rgba(24, 18, 4, 0.92);
		border: 1.5px solid rgba(255, 211, 77, 0.7);
		color: #ffe9a8;
		border-radius: 999px;
		padding: 7px 16px;
		font-size: 0.84rem;
		font-weight: 800;
		text-align: center;
		animation: g-pop 0.16s ease-out;
	}
	.defense-drag-cost {
		align-self: center;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		background: rgba(4, 12, 22, 0.9);
		border: 1.5px solid var(--g-gold);
		border-radius: 999px;
		color: #ffe9a8;
		font-size: 0.86rem;
		font-weight: 800;
		font-variant-numeric: tabular-nums;
		padding: 6px 16px;
		white-space: nowrap;
	}
	.defense-drag-cost .g-coin-ic {
		width: 14px;
		height: 14px;
	}
	.defense-move-banner {
		display: flex;
		align-items: center;
		justify-content: center;
		flex-wrap: wrap;
		gap: 8px;
		font-size: 0.86rem;
		font-weight: 700;
		color: #c9ffd8;
		animation: g-pop 0.16s ease-out;
	}
	.defense-move-banner .g-btn {
		min-height: 44px;
		border-radius: 999px;
		padding: 8px 16px;
	}

	/* 선택 정보 구역 */
	.defense-select-panel {
		background: rgba(4, 12, 22, 0.55);
		border: 1px solid var(--g-line-soft);
		border-radius: var(--g-radius-sm);
		padding: 9px 12px 11px;
		animation: g-slide-up 0.18s ease-out;
	}
	.select-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		margin-bottom: 8px;
	}
	.select-head strong {
		display: inline-flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px;
		font-size: 0.98rem;
		font-weight: 900;
		letter-spacing: 0.02em;
		min-width: 0;
	}
	.select-lv {
		font-size: 0.72rem;
		font-weight: 900;
		color: #0a1626;
		background: linear-gradient(180deg, #ffe9a8, var(--g-gold));
		border-radius: 6px;
		padding: 2px 7px;
	}
	.select-pad {
		font-size: 0.72rem;
		font-weight: 800;
		color: #8dffb0;
		border: 1px solid rgba(63, 224, 124, 0.55);
		border-radius: 999px;
		padding: 2px 8px;
		white-space: nowrap;
	}
	.select-hp {
		font-size: 0.8rem;
		font-weight: 800;
		color: var(--g-ink-dim);
		font-variant-numeric: tabular-nums;
	}
	.select-close {
		width: 36px;
		height: 36px;
		min-width: 36px;
		border-radius: 50%;
		font-size: 0.85rem;
		flex: 0 0 auto;
	}

	.defense-panel-main {
		display: flex;
		align-items: stretch;
		justify-content: center;
		gap: 14px;
		min-width: 0;
	}

	/* ── 기물 커맨드 그리드: 3열 고정, 넘치면 영역 내 스크롤 ── */
	.defense-palette {
		display: grid;
		grid-template-columns: repeat(3, 58px);
		gap: 7px;
		align-content: start;
		overflow-y: auto;
		overscroll-behavior: contain;
		touch-action: pan-y;
		padding: 2px;
		scrollbar-width: none;
	}
	.defense-palette::-webkit-scrollbar {
		display: none;
	}
	.palette-btn {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 2px;
		min-height: 68px;
		padding: 6px 2px 5px;
		border-radius: var(--g-radius-sm);
		border: 1.5px solid var(--g-line-soft);
		background: linear-gradient(180deg, rgba(24, 48, 78, 0.92), rgba(10, 22, 40, 0.94));
		color: var(--g-ink);
		font-family: var(--g-font);
		font-size: 0.68rem;
		font-weight: 800;
		cursor: pointer;
		touch-action: pan-y;
		-webkit-tap-highlight-color: transparent;
		box-shadow:
			0 4px 14px rgba(0, 0, 0, 0.4),
			inset 0 1px 0 rgba(255, 255, 255, 0.14);
		transition:
			transform 0.08s ease,
			border-color 0.12s ease,
			box-shadow 0.12s ease;
	}
	.palette-btn::before {
		content: '';
		position: absolute;
		left: 0;
		top: 8px;
		bottom: 8px;
		width: 4px;
		border-radius: 0 3px 3px 0;
		background: var(--g-line);
	}
	.palette-btn.ground::before { background: #ff8830; box-shadow: 0 0 8px rgba(255, 136, 48, 0.8); }
	.palette-btn.antiair::before { background: #33ccff; box-shadow: 0 0 8px rgba(51, 204, 255, 0.8); }
	.palette-btn.hybrid::before { background: #bb66ff; box-shadow: 0 0 8px rgba(187, 102, 255, 0.8); }
	.palette-btn.wall::before { background: #9fc4e4; box-shadow: 0 0 8px rgba(159, 196, 228, 0.8); }
	.palette-btn:active:not(:disabled) {
		transform: scale(0.95);
	}
	.palette-btn.active {
		border-color: var(--g-gold);
		background: linear-gradient(180deg, rgba(96, 72, 14, 0.95), rgba(58, 42, 6, 0.95));
		box-shadow:
			0 0 0 2px rgba(255, 211, 77, 0.8),
			0 0 18px rgba(255, 211, 77, 0.45),
			inset 0 1px 0 rgba(255, 255, 255, 0.2);
	}
	.palette-btn:disabled {
		opacity: 0.45;
		cursor: default;
	}
	.palette-btn:disabled .palette-icon,
	.palette-btn:disabled .palette-cursor,
	.palette-btn:disabled .palette-svg {
		filter: grayscale(0.85);
	}
	.palette-btn.unaffordable .palette-price {
		color: var(--g-red);
	}
	.palette-icon {
		width: 30px;
		height: 30px;
		object-fit: contain;
		pointer-events: none;
		-webkit-user-drag: none;
		filter: drop-shadow(0 3px 5px rgba(0, 0, 0, 0.55));
	}
	.palette-cursor {
		width: 0;
		height: 0;
		margin: 7px 0 9px;
		border-left: 9px solid var(--g-ink);
		border-top: 6px solid transparent;
		border-bottom: 6px solid transparent;
		transform: rotate(38deg);
		filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.6));
	}
	.palette-label {
		line-height: 1.1;
		text-align: center;
		word-break: keep-all;
	}
	.palette-price {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		color: var(--g-gold);
		font-size: 0.7rem;
		font-weight: 900;
		font-variant-numeric: tabular-nums;
		background: rgba(4, 12, 22, 0.65);
		border: 1px solid rgba(255, 211, 77, 0.35);
		border-radius: 999px;
		padding: 1px 7px 1px 3px;
	}
	.palette-price .g-coin-ic {
		width: 12px;
		height: 12px;
	}
	.palette-count {
		position: absolute;
		top: 4px;
		right: 4px;
		font-size: 0.6rem;
		font-weight: 800;
		font-variant-numeric: tabular-nums;
		color: var(--g-ink-dim);
		background: rgba(4, 12, 22, 0.7);
		border-radius: 999px;
		padding: 1px 5px;
	}

	/* ── 보기 그룹: 줌 ── */
	.defense-zoom {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		justify-content: center;
	}
	.defense-zoom .g-icon-btn {
		width: 44px;
		height: 44px;
		min-width: 44px;
	}
	/* 전체 공격범위 토글: 꺼짐은 흐린 아이콘+사선, 켜짐은 밝은 아이콘+활성 링 */
	.defense-zoom .range-toggle {
		color: rgba(196, 224, 245, 0.55);
	}
	.defense-zoom .range-toggle .range-svg {
		width: 24px;
		height: 24px;
		stroke: currentColor;
		opacity: 0.55;
		filter: none;
	}
	.defense-zoom .range-toggle .range-dot {
		fill: currentColor;
		stroke: none;
	}
	.defense-zoom .range-toggle .range-slash {
		stroke-width: 2.8;
	}
	.defense-zoom .range-toggle.active {
		color: #7df3ff;
		border-color: rgba(255, 211, 77, 0.9);
		box-shadow:
			0 0 0 2px rgba(255, 211, 77, 0.45),
			0 0 14px rgba(25, 211, 255, 0.55),
			inset 0 1px 0 rgba(255, 255, 255, 0.16);
	}
	.defense-zoom .range-toggle.active .range-svg {
		opacity: 1;
		filter: drop-shadow(0 0 5px rgba(25, 211, 255, 0.8));
	}
	.defense-mode-btn {
		min-height: 48px;
		border-radius: 14px;
		padding: 11px 16px;
		font-size: 0.9rem;
		white-space: nowrap;
	}
	.defense-start-btn {
		white-space: nowrap;
	}

	/* ── 가로 화면: 우측 커맨드 패널 ── */
	@media (orientation: landscape) and (min-width: 640px) {
		.defense-map {
			grid-template-rows: auto minmax(0, 1fr);
			grid-template-columns: minmax(0, 1fr) auto;
			grid-template-areas:
				'top top'
				'map panel';
		}
		.defense-command-panel {
			border-top: none;
			border-left: 2px solid var(--g-line);
			box-shadow:
				-6px 0 18px rgba(0, 0, 0, 0.5),
				inset 1px 0 0 rgba(255, 255, 255, 0.07);
			padding-top: 12px;
			overflow-y: auto;
			overscroll-behavior: contain;
			touch-action: pan-y;
		}
		.defense-panel-main {
			flex-direction: column;
			align-items: center;
		}
	}

	/* ── 좁은 세로 화면: 카드 축소로 3열 유지, 상단 바 압축 ── */
	@media (max-width: 640px) {
		.defense-map-title strong {
			font-size: 0.92rem;
		}
		.defense-map-next {
			font-size: 0.7rem;
		}
		.defense-map-stats {
			gap: 5px;
		}
		.g-chip {
			font-size: 0.76rem;
			padding: 4px 8px 4px 5px;
		}
		.defense-palette {
			grid-template-columns: repeat(3, 52px);
			gap: 6px;
		}
		.palette-btn {
			min-height: 62px;
			font-size: 0.64rem;
		}
		.palette-icon {
			width: 27px;
			height: 27px;
		}
		.defense-panel-main {
			gap: 10px;
		}
		.defense-start-btn {
			padding: 13px 18px;
			font-size: 1rem;
			min-height: 52px;
		}
		.defense-mode-btn {
			padding: 11px 12px;
			font-size: 0.84rem;
			min-height: 46px;
		}
	}
	/* 낮은 가로 화면: 상단 바·카드 압축 */
	@media (max-height: 500px) {
		.defense-map-top {
			padding-top: calc(env(safe-area-inset-top, 0px) + 6px);
			padding-bottom: 6px;
			gap: 3px;
		}
		.defense-map-title strong {
			font-size: 0.92rem;
		}
		.palette-btn {
			min-height: 58px;
		}
		.palette-icon {
			width: 25px;
			height: 25px;
		}
	}

	/* ── 기능 그룹 섹션: 건설/도구/선택 정보/보기/진행 ── */
	.defense-section {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px 10px 10px;
		background: rgba(4, 12, 22, 0.45);
		border: 1px solid var(--g-line-soft);
		border-radius: var(--g-radius-sm);
	}
	.defense-section-title {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.68rem;
		font-weight: 900;
		letter-spacing: 0.18em;
		color: rgba(140, 220, 255, 0.85);
		text-transform: uppercase;
		white-space: nowrap;
	}
	.defense-section-title::after {
		content: '';
		flex: 1 1 auto;
		height: 1px;
		background: linear-gradient(90deg, var(--g-line-soft), transparent);
	}
	.defense-panel-col {
		display: flex;
		flex-direction: column;
		gap: 8px;
		min-width: 0;
	}
	.defense-panel-col--side {
		justify-content: flex-start;
	}
	.defense-tools .palette-btn {
		min-height: 56px;
	}
	.defense-select-none p {
		margin: 0;
		font-size: 0.74rem;
		font-weight: 600;
		line-height: 1.4;
		color: rgba(196, 224, 245, 0.55);
	}
	.defense-section--progress {
		gap: 8px;
	}
	.defense-section--progress .defense-mode-btn,
	.defense-section--progress .defense-start-btn {
		width: 100%;
	}
	.defense-section--progress .defense-start-btn {
		min-height: 56px;
		font-size: 1.05rem;
	}
	/* 가로(우측 패널): 섹션을 세로로 쌓고 패널 안에서 스크롤 */
	@media (orientation: landscape) and (min-width: 640px) {
		.defense-panel-main {
			flex-direction: column;
			align-items: stretch;
			justify-content: flex-start;
			gap: 8px;
		}
		.defense-palette {
			justify-content: center;
		}
		.defense-zoom {
			justify-content: center;
		}
	}
	/* 세로(하단 패널): 왼쪽 건설·도구 / 오른쪽 보기·진행 두 열, 선택 안내는 숨김 */
	@media (orientation: portrait), (max-width: 639px) {
		.defense-select-none {
			display: none;
		}
		.defense-panel-col--side {
			flex: 1 1 auto;
			min-width: 132px;
		}
		.defense-section {
			padding: 7px 8px 8px;
		}
	}

	/* ── 아케이드 표현: 네온 라인·컷 코너·종류별 색상 코딩 ─────────────── */
	.defense-map-top,
	.defense-command-panel {
		background:
			repeating-linear-gradient(0deg, rgba(255, 255, 255, 0.018) 0 1px, transparent 1px 4px),
			linear-gradient(165deg, #12263f, #070f1c);
	}
	.defense-map-top {
		border-bottom: 2px solid rgba(25, 211, 255, 0.65);
		box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5), 0 1px 0 rgba(25, 211, 255, 0.35);
	}
	.defense-command-panel {
		border-top: 2px solid rgba(25, 211, 255, 0.65);
		box-shadow: 0 -6px 18px rgba(0, 0, 0, 0.5), 0 -1px 0 rgba(25, 211, 255, 0.35);
	}
	@media (orientation: landscape) and (min-width: 640px) {
		.defense-command-panel {
			border-top: none;
			border-left: 2px solid rgba(25, 211, 255, 0.65);
			box-shadow: -6px 0 18px rgba(0, 0, 0, 0.5), -1px 0 0 rgba(25, 211, 255, 0.35);
		}
	}
	.defense-map-title strong {
		font-style: italic;
		letter-spacing: 0.06em;
		background: linear-gradient(180deg, #d8ffe2, #3fe07c 70%);
		-webkit-background-clip: text;
		background-clip: text;
		color: transparent;
		filter: drop-shadow(0 0 8px rgba(63, 224, 124, 0.35));
	}
	.threat-badge {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		margin-left: 6px;
		padding: 1px 8px;
		border-radius: 999px;
		font-size: 0.7rem;
		font-weight: 900;
		vertical-align: 1px;
	}
	.threat-badge.flying {
		color: #e3c2ff;
		background: rgba(90, 40, 150, 0.55);
		border: 1px solid rgba(187, 102, 255, 0.75);
		box-shadow: 0 0 10px rgba(187, 102, 255, 0.4);
	}
	.threat-badge.boss {
		color: #ffd9d4;
		background: rgba(140, 30, 22, 0.6);
		border: 1px solid rgba(255, 90, 77, 0.8);
		animation: g-danger-pulse 0.9s ease-in-out infinite alternate;
	}
	.threat-dia {
		width: 8px;
		height: 8px;
		transform: rotate(45deg);
		background: #cc82ff;
		border-radius: 2px;
		box-shadow: 0 0 6px rgba(204, 130, 255, 0.9);
	}
	.defense-section {
		background:
			linear-gradient(135deg, rgba(25, 211, 255, 0.3) 0 10px, transparent 10px),
			linear-gradient(180deg, rgba(16, 36, 60, 0.72), rgba(4, 12, 22, 0.6));
		border: 1px solid rgba(140, 200, 240, 0.28);
		border-radius: 12px;
		box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1), 0 4px 14px rgba(0, 0, 0, 0.3);
	}
	.defense-section-title {
		letter-spacing: 0.24em;
		color: #9fe8ff;
		text-shadow: 0 0 8px rgba(25, 211, 255, 0.45);
	}
	.defense-section-title::before {
		content: '';
		width: 7px;
		height: 7px;
		transform: rotate(45deg);
		background: var(--g-cyan);
		border-radius: 1.5px;
		box-shadow: 0 0 7px rgba(25, 211, 255, 0.85);
		flex: 0 0 auto;
	}
	.defense-section-title::after {
		background: linear-gradient(90deg, rgba(25, 211, 255, 0.55), transparent);
		box-shadow: 0 0 6px rgba(25, 211, 255, 0.35);
	}
	.defense-section--build.guide-glow {
		animation: guide-glow 1.6s ease-in-out infinite alternate;
	}
	@keyframes guide-glow {
		from { border-color: rgba(255, 211, 77, 0.35); box-shadow: 0 0 4px rgba(255, 211, 77, 0.15); }
		to { border-color: rgba(255, 211, 77, 0.85); box-shadow: 0 0 18px rgba(255, 211, 77, 0.5); }
	}
	.defense-section--build.build-pop {
		animation: build-pop 0.42s ease-out;
	}
	@keyframes build-pop {
		0% { transform: scale(1); }
		35% { transform: scale(1.025); box-shadow: 0 0 22px rgba(63, 224, 124, 0.55); }
		100% { transform: scale(1); }
	}
	.palette-btn {
		--kind: var(--g-cyan);
		border-radius: 12px;
		background:
			radial-gradient(120% 90% at 50% 0%, color-mix(in srgb, var(--kind) 22%, transparent), transparent 60%),
			linear-gradient(180deg, rgba(28, 54, 88, 0.95), rgba(9, 20, 38, 0.96));
		box-shadow: 0 4px 0 rgba(3, 10, 20, 0.85), 0 8px 16px rgba(0, 0, 0, 0.4),
			inset 0 1px 0 rgba(255, 255, 255, 0.18);
	}
	.palette-btn.ground { --kind: #ff8830; }
	.palette-btn.antiair { --kind: #33ccff; }
	.palette-btn.hybrid { --kind: #bb66ff; }
	.palette-btn.wall { --kind: #9fc4e4; }
	.palette-btn::after {
		content: '';
		position: absolute;
		left: 8px;
		right: 8px;
		top: 0;
		height: 3px;
		border-radius: 0 0 3px 3px;
		background: var(--kind);
		box-shadow: 0 0 8px var(--kind);
		opacity: 0.9;
	}
	.palette-btn:active:not(:disabled) {
		transform: translateY(3px) scale(0.97);
		box-shadow: 0 1px 0 rgba(3, 10, 20, 0.85), 0 4px 10px rgba(0, 0, 0, 0.4);
	}
	.palette-btn.active {
		transform: translateY(-1px);
		border-color: var(--g-gold);
		box-shadow: 0 4px 0 rgba(60, 42, 0, 0.9), 0 0 0 2px rgba(255, 211, 77, 0.9),
			0 0 22px rgba(255, 211, 77, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.25);
	}
	.palette-btn.unaffordable { opacity: 0.58; }
	.palette-btn.unaffordable .palette-icon {
		filter: grayscale(0.65) drop-shadow(0 3px 5px rgba(0, 0, 0, 0.55));
	}
	.palette-icon {
		padding: 3px;
		border-radius: 9px;
		background: radial-gradient(circle at 50% 35%, rgba(190, 240, 255, 0.22), rgba(4, 12, 22, 0.55));
		border: 1px solid color-mix(in srgb, var(--kind) 55%, transparent);
		box-sizing: content-box;
	}
	.palette-price {
		border: 1px solid rgba(255, 211, 77, 0.55);
		box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 0 8px rgba(255, 211, 77, 0.18);
	}
	.palette-count {
		color: #bdf3ff;
		border: 1px solid rgba(25, 211, 255, 0.5);
	}
	.palette-svg, .ui-svg {
		width: 22px;
		height: 22px;
		fill: none;
		stroke: var(--g-cyan);
		stroke-width: 2.4;
		stroke-linecap: round;
		stroke-linejoin: round;
		filter: drop-shadow(0 0 5px rgba(25, 211, 255, 0.55));
	}
	.ui-svg { width: 18px; height: 18px; stroke: var(--g-ink); }
	.orient-bar { min-height: 20px; justify-content: center; }
	.orient-bar i {
		display: block;
		width: 16px;
		height: 4px;
		border-radius: 2px;
		background: var(--g-ink);
		box-shadow: 0 0 6px rgba(140, 230, 255, 0.7);
	}
	.orient-bar.vertical i { width: 4px; height: 16px; }
	.defense-select-panel {
		background:
			linear-gradient(135deg, rgba(255, 211, 77, 0.3) 0 10px, transparent 10px),
			rgba(4, 12, 22, 0.6);
		border: 1px solid rgba(255, 211, 77, 0.35);
	}
	.defense-start-btn { position: relative; }
	.defense-start-btn::after {
		content: '';
		position: absolute;
		inset: -4px;
		border-radius: 20px;
		border: 2px solid rgba(63, 224, 124, 0.75);
		opacity: 0;
		pointer-events: none;
		animation: start-pulse 1.8s ease-out infinite;
	}
	@keyframes start-pulse {
		0% { opacity: 0.75; transform: scale(0.99); }
		70% { opacity: 0; transform: scale(1.045); }
		100% { opacity: 0; transform: scale(1.045); }
	}
	.defense-start-btn.guide-dim { filter: saturate(0.55) brightness(0.88); }
	.defense-start-btn.guide-dim::after { display: none; }
	@media (prefers-reduced-motion: reduce) {
		.defense-section--build.guide-glow,
		.defense-start-btn::after,
		.threat-badge.boss { animation: none; }
	}

	/* 리뷰 루프1: 가로 패널에서 진행(라운드 시작)은 스크롤과 무관하게 하단 고정 */
	@media (orientation: landscape) and (min-width: 640px) {
		.defense-section--progress {
			position: sticky;
			bottom: 0;
			z-index: 2;
			background:
				linear-gradient(135deg, rgba(63, 224, 124, 0.3) 0 10px, transparent 10px),
				linear-gradient(180deg, #12263f, #0a1828);
			box-shadow: 0 -8px 20px rgba(0, 0, 0, 0.55);
		}
	}

	/* 리뷰 루프2: 살 수 있는 건설 카드는 종류 색 테두리로 먼저 눈에 띄게 */
	.palette-btn:not(.unaffordable):not(.active):not(:disabled) {
		border-color: color-mix(in srgb, var(--kind) 55%, transparent);
	}
	.palette-btn:not(.unaffordable):not(.active):not(:disabled):hover {
		filter: brightness(1.12);
	}

	/* 리뷰 루프3: 일시정지 터치 타깃 44px, 선택 섹션 상단 고정, 첫 건설 안내 */
	.defense-map-stats .g-icon-btn {
		width: 44px;
		height: 44px;
		min-width: 44px;
	}
	.defense-guide-hint {
		margin: 0;
		font-size: 0.72rem;
		font-weight: 800;
		line-height: 1.35;
		color: #ffe9a8;
		text-shadow: 0 0 8px rgba(255, 211, 77, 0.35);
	}
	@media (orientation: landscape) and (min-width: 640px) {
		.defense-section--select {
			position: sticky;
			top: 0;
			z-index: 2;
			background:
				linear-gradient(135deg, rgba(255, 211, 77, 0.3) 0 10px, transparent 10px),
				linear-gradient(180deg, #12263f, #0a1828);
			box-shadow: 0 8px 20px rgba(0, 0, 0, 0.55);
		}
	}

	/* 리뷰 루프4: 선택한 게 없을 때는 안내 섹션을 고정하지 않아 스크롤 공간 확보 */
	@media (orientation: landscape) and (min-width: 640px) {
		.defense-section--select.defense-select-none {
			position: static;
			box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1), 0 4px 14px rgba(0, 0, 0, 0.3);
		}
	}

	/* ── 선택 구조물 위치 액션 아이콘 바 ── */
	.defense-action-bar {
		position: absolute;
		z-index: 6;
		display: flex;
		gap: 6px;
		padding: 6px;
		border-radius: 16px;
		background:
			linear-gradient(135deg, rgba(255, 211, 77, 0.35) 0 10px, transparent 10px),
			linear-gradient(180deg, rgba(18, 38, 63, 0.96), rgba(6, 14, 26, 0.96));
		border: 1.5px solid rgba(255, 211, 77, 0.65);
		box-shadow: 0 10px 26px rgba(0, 0, 0, 0.6), 0 0 16px rgba(255, 211, 77, 0.25),
			inset 0 1px 0 rgba(255, 255, 255, 0.16);
		animation: g-pop 0.16s ease-out;
		pointer-events: auto;
	}
	/* 구조물을 가리키는 스템 (클램프돼도 구조물 x 위치를 따라간다) */
	.defense-action-bar::after {
		content: '';
		position: absolute;
		left: var(--stem-x, 50%);
		bottom: -8px;
		width: 14px;
		height: 14px;
		transform: translateX(-50%) rotate(45deg);
		background: rgba(8, 18, 32, 0.96);
		border-right: 1.5px solid rgba(255, 211, 77, 0.65);
		border-bottom: 1.5px solid rgba(255, 211, 77, 0.65);
		border-bottom-right-radius: 4px;
	}
	.defense-action-bar.below::after {
		bottom: auto;
		top: -8px;
		border: none;
		border-left: 1.5px solid rgba(255, 211, 77, 0.65);
		border-top: 1.5px solid rgba(255, 211, 77, 0.65);
		border-radius: 4px 0 0 0;
	}
	.action-btn {
		--act: var(--g-cyan);
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 1px;
		width: 54px;
		height: 50px;
		min-width: 54px;
		padding: 3px 2px;
		border-radius: 12px;
		border: 1.5px solid color-mix(in srgb, var(--act) 65%, transparent);
		background:
			radial-gradient(120% 90% at 50% 0%, color-mix(in srgb, var(--act) 26%, transparent), transparent 62%),
			linear-gradient(180deg, rgba(28, 54, 88, 0.95), rgba(9, 20, 38, 0.96));
		color: var(--g-ink);
		font-family: var(--g-font);
		cursor: pointer;
		-webkit-tap-highlight-color: transparent;
		box-shadow: 0 3px 0 rgba(3, 10, 20, 0.85), inset 0 1px 0 rgba(255, 255, 255, 0.18);
		transition: transform 0.08s ease, filter 0.12s ease;
	}
	.action-btn.upgrade, .action-btn.repair { --act: #3fe07c; }
	.action-btn.evolve { --act: #ff8830; }
	.action-btn.evolve.air { --act: #33ccff; }
	.action-btn.move { --act: #9fc4e4; }
	.action-btn.reclaim { --act: #ff5544; margin-left: 6px; }
	.action-btn svg {
		width: 19px;
		height: 19px;
		fill: none;
		stroke: var(--act);
		stroke-width: 2.4;
		stroke-linecap: round;
		stroke-linejoin: round;
		filter: drop-shadow(0 0 5px color-mix(in srgb, var(--act) 70%, transparent));
	}
	.action-btn:active:not(:disabled) {
		transform: translateY(2px) scale(0.96);
		box-shadow: 0 1px 0 rgba(3, 10, 20, 0.85);
	}
	.action-btn:disabled { opacity: 0.62; cursor: default; }
	.action-btn:disabled svg { filter: grayscale(0.8); }
	.action-label {
		font-size: 0.62rem;
		font-weight: 900;
		line-height: 1.1;
		white-space: nowrap;
	}
	.action-cost {
		display: inline-flex;
		align-items: center;
		gap: 2px;
		font-size: 0.64rem;
		font-weight: 900;
		font-variant-numeric: tabular-nums;
		color: var(--g-gold);
		line-height: 1.1;
		white-space: nowrap;
	}
	.action-cost .g-coin-ic { width: 10px; height: 10px; }
	.action-cost.poor { color: var(--g-red); }
	.action-cost.max { color: var(--g-ink-dim); letter-spacing: 0.08em; }
	.action-cost.free { color: #8dffb0; }
	.action-cost.refund { color: #ffb3a8; }
	.select-action-hint {
		margin: 0;
		font-size: 0.72rem;
		font-weight: 700;
		color: rgba(255, 233, 168, 0.85);
	}
	.esc-hint {
		margin-left: auto;
		font-size: 0.62rem;
		font-weight: 900;
		letter-spacing: 0.06em;
		color: #ffe9a8;
		border: 1px solid rgba(255, 211, 77, 0.6);
		border-radius: 6px;
		padding: 1px 6px;
		white-space: nowrap;
	}
	@media (prefers-reduced-motion: reduce) {
		.defense-action-bar { animation: none; }
	}

	/* ── 패널 고정 크기: 선택 상태와 무관하게 너비/높이·맵 뷰포트가 흔들리지 않는다 ── */
	@media (orientation: landscape) and (min-width: 640px) {
		.defense-map {
			grid-template-columns: minmax(0, 1fr) calc(244px + env(safe-area-inset-right, 0px));
		}
		.defense-command-panel {
			width: calc(244px + env(safe-area-inset-right, 0px));
			min-width: calc(244px + env(safe-area-inset-right, 0px));
			max-width: calc(244px + env(safe-area-inset-right, 0px));
			box-sizing: border-box;
		}
	}
	@media (orientation: landscape) and (min-width: 640px) and (max-width: 860px) {
		.defense-map {
			grid-template-columns: minmax(0, 1fr) calc(220px + env(safe-area-inset-right, 0px));
		}
		.defense-command-panel {
			width: calc(220px + env(safe-area-inset-right, 0px));
			min-width: calc(220px + env(safe-area-inset-right, 0px));
			max-width: calc(220px + env(safe-area-inset-right, 0px));
		}
		.defense-palette {
			grid-template-columns: repeat(3, 52px);
		}
	}
	.defense-command-panel .defense-section,
	.defense-panel-col,
	.defense-select-panel {
		min-width: 0;
		max-width: 100%;
		box-sizing: border-box;
	}
	.select-head strong {
		overflow-wrap: anywhere;
	}
	/* 세로: 하단 패널 높이 고정 + 내부 스크롤, 진행 섹션은 하단 고정 */
	@media (orientation: portrait), (max-width: 639px) {
		.defense-command-panel {
			height: min(47dvh, 352px);
			box-sizing: border-box;
			overflow-y: auto;
			overscroll-behavior: contain;
			touch-action: pan-y;
		}
		.defense-section--progress {
			position: sticky;
			bottom: 0;
			z-index: 2;
			background:
				linear-gradient(135deg, rgba(63, 224, 124, 0.3) 0 10px, transparent 10px),
				linear-gradient(180deg, #12263f, #0a1828);
			box-shadow: 0 -8px 20px rgba(0, 0, 0, 0.55);
		}
		/* 고정 높이 패널의 빈 공간은 열 간격으로 흡수해 진행 버튼이 바닥에 붙는다 */
		.defense-panel-main { flex: 1 1 auto; min-height: 0; }
		.defense-panel-col { justify-content: space-between; }
	}

	/* ── 모바일(≤900px): 맵 전체 화면 + 플로팅 UI ─────────────────────────────
	   RTS 프레임으로 맵이 작아지던 문제를 없앤다. 배치 영역은 화면 전체를
	   차지하고, 정보 칩·건설 트레이는 반투명 패널로 맵 위에 띄운다.
	   UI가 가린 지점은 핀치 축소/드래그 팬으로 드러내 배치한다. */
	.tray-toggle { display: none; }
	@media (max-width: 900px) {
		.defense-map { display: block; }
		.defense-map-viewport {
			position: absolute;
			inset: 0;
			z-index: 1;
			box-shadow: none;
		}
		.defense-map-top {
			position: absolute;
			z-index: 3;
			top: calc(env(safe-area-inset-top, 0px) + 6px);
			left: calc(env(safe-area-inset-left, 0px) + 6px);
			right: calc(env(safe-area-inset-right, 0px) + 6px);
			border: 1.5px solid rgba(25, 211, 255, 0.55);
			border-radius: 16px;
			padding: 7px 10px 8px;
			background:
				repeating-linear-gradient(0deg, rgba(255,255,255,0.018) 0 1px, transparent 1px 4px),
				linear-gradient(165deg, rgba(18,38,63,0.88), rgba(7,15,28,0.88));
			backdrop-filter: blur(6px);
			-webkit-backdrop-filter: blur(6px);
		}
		.defense-map-hint { display: none; }
		.defense-command-panel {
			position: absolute;
			z-index: 3;
			left: calc(env(safe-area-inset-left, 0px) + 6px);
			right: calc(env(safe-area-inset-right, 0px) + 6px);
			bottom: calc(env(safe-area-inset-bottom, 0px) + 6px);
			height: auto;
			max-height: 62dvh;
			overflow-y: auto;
			border: 1.5px solid rgba(25, 211, 255, 0.55);
			border-radius: 18px;
			padding: 4px 8px 8px;
			gap: 5px;
			background:
				repeating-linear-gradient(0deg, rgba(255,255,255,0.018) 0 1px, transparent 1px 4px),
				linear-gradient(165deg, rgba(18,38,63,0.9), rgba(7,15,28,0.9));
			backdrop-filter: blur(6px);
			-webkit-backdrop-filter: blur(6px);
		}
		.tray-toggle {
			display: flex;
			align-items: center;
			justify-content: center;
			gap: 8px;
			width: 100%;
			min-height: 28px;
			border: none;
			background: transparent;
			color: rgba(159, 232, 255, 0.9);
			font-family: var(--g-font);
			font-size: 0.7rem;
			font-weight: 900;
			letter-spacing: 0.14em;
			cursor: pointer;
			-webkit-tap-highlight-color: transparent;
		}
		.tray-toggle-bar {
			width: 44px;
			height: 5px;
			border-radius: 999px;
			background: rgba(25, 211, 255, 0.75);
			box-shadow: 0 0 8px rgba(25, 211, 255, 0.6);
		}
		/* 피드백은 트레이 높이를 밀거나 패널 스크롤에 잘리지 않게 상단 아래 토스트로 */
		.defense-feedback, .defense-drag-cost {
			position: fixed;
			top: calc(env(safe-area-inset-top, 0px) + 112px);
			left: 50%;
			transform: translateX(-50%);
			white-space: nowrap;
			z-index: 5;
		}
		.defense-section-title { display: none; }
		.defense-section { padding: 6px; }
		.select-action-hint { display: none; }
		.defense-select-panel { padding: 5px 10px 7px; }
		.select-head { margin-bottom: 0; }
		/* 접으면 건설/도구/보기만 숨기고 진행(라운드 시작)은 남긴다 */
		.defense-map.tray-collapsed .defense-section--build,
		.defense-map.tray-collapsed .defense-section--tools {
			display: none;
		}
	}
	/* 폰 세로: 하단 건설 트레이 (건설 1줄 + 도구/보기/진행 1줄) */
	@media (max-width: 900px) and (orientation: portrait) {
		.defense-command-panel { overflow: visible; max-height: none; }
		.defense-map-stats .g-chip:nth-child(4) { display: none; }
		.defense-panel-main {
			flex-wrap: wrap;
			justify-content: stretch;
			gap: 6px;
		}
		.defense-panel-col { display: contents; }
		.defense-section--build { flex: 1 1 100%; order: 1; }
		.defense-section--tools { order: 2; }
		.defense-section--progress { flex: 1 1 150px; order: 4; position: static; }
		/* 줌 버튼은 트레이 위 우측에 세로로 띄워 트레이 높이를 줄인다 */
		.defense-section--view {
			position: absolute;
			right: 0;
			bottom: calc(100% + 10px);
			order: 3;
			padding: 6px;
			border-radius: 16px;
			background: linear-gradient(165deg, rgba(18,38,63,0.9), rgba(7,15,28,0.9));
			border: 1.5px solid rgba(25, 211, 255, 0.55);
		}
		.defense-section--view .defense-zoom { flex-direction: row; }
		.defense-section--progress {
			flex-direction: row;
			align-items: stretch;
		}
		.defense-section--progress .defense-mode-btn { width: auto; flex: 0 1 auto; }
		.defense-section--progress .defense-start-btn { width: auto; flex: 1 1 auto; min-height: 48px; }
		.defense-palette {
			display: flex;
			overflow: visible;
			gap: 6px;
		}
		.defense-palette .palette-btn { flex: 1 1 0; min-height: 58px; }
		.defense-tools .palette-btn { flex: 0 0 54px; min-height: 48px; }
		.defense-guide-hint { text-align: center; }
	}
	/* 폰 가로: 우측 플로팅 패널, 맵은 전체 화면 뒤에 깔린다 */
	@media (max-width: 900px) and (orientation: landscape) {
		.defense-map-top {
			right: calc(env(safe-area-inset-right, 0px) + 238px);
		}
		.defense-map-top-row.sub { display: none; }
		.defense-map-top { padding: 5px 10px 6px; }
		.defense-map-title { flex-direction: row; align-items: baseline; flex-wrap: wrap; gap: 2px 10px; }
		.defense-command-panel {
			left: auto;
			top: calc(env(safe-area-inset-top, 0px) + 6px);
			width: 224px;
			min-width: 224px;
			max-width: 224px;
			max-height: none;
		}
		.defense-panel-main { flex-direction: column; gap: 6px; }
		.defense-palette { grid-template-columns: repeat(3, 58px); justify-content: center; }
		.defense-section--progress { position: sticky; bottom: 0; }
		.tray-toggle {
			position: sticky;
			top: 0;
			z-index: 2;
			background: linear-gradient(180deg, rgba(18,38,63,0.97), rgba(10,22,40,0.97));
			border-radius: 12px;
		}
		.defense-feedback, .defense-drag-cost {
			top: calc(env(safe-area-inset-top, 0px) + 66px);
			left: calc((100% - 238px) / 2);
		}
	}
</style>
