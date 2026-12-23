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
	let lastWallKey = '';
	// 줌/팬 (세로 화면에서 맵이 작아지는 문제 완화)
	let zoom = $state(1);
	let panX = $state(0);
	let panY = $state(0);
	let panStart: { px: number; py: number; panX: number; panY: number; moved: boolean } | null =
		null;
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
	let viewW = $state(0);
	let viewH = $state(0);

	const WORLD_HALF = 90;
	// 좁은 화면에서는 팔레트를 줄여 맵을 최대한 크게
	const paletteW = () => (viewW > 0 && viewW <= 640 ? 78 : 96);
	const TOP_H = 58;
	const BOTTOM_H = 74;

	const selectedTurret = $derived(
		selected?.type === 'turret' ? (defense.turrets.find((t) => t.id === selected!.id) ?? null) : null
	);
	const selectedWall = $derived(
		selected?.type === 'wall' ? (defense.walls.find((w) => w.id === selected!.id) ?? null) : null
	);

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
	function transform() {
		const availW = Math.max(120, viewW - paletteW());
		const availH = Math.max(120, viewH - TOP_H - BOTTOM_H);
		const scale = (Math.min(availW, availH) / (WORLD_HALF * 2)) * zoom;
		return {
			scale,
			cx: availW / 2 + panX,
			cy: TOP_H + availH / 2 + panY
		};
	}
	function setZoom(next: number): void {
		zoom = Math.max(1, Math.min(2.6, next));
		if (zoom === 1) {
			panX = 0;
			panY = 0;
		}
	}
	function toScreen(x: number, z: number): { sx: number; sy: number } {
		const t = transform();
		return { sx: t.cx + x * t.scale, sy: t.cy + z * t.scale };
	}
	function toWorld(e: PointerEvent): { x: number; z: number } {
		const rect = canvas!.getBoundingClientRect();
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
				{ ignoreId: moving.id, free: true }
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
			defense.coins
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
						(snapped.padIndex >= 0 ? DEFENSE.padRangeBonusMult : 1),
			reason,
			padIndex: snapped.padIndex
		};
	}

	function draw(): void {
		if (!canvas || viewW < 10 || viewH < 10) return;
		const ctx = canvas.getContext('2d');
		if (!ctx) return;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		if (canvas.width !== Math.round(viewW * dpr) || canvas.height !== Math.round(viewH * dpr)) {
			canvas.width = Math.round(viewW * dpr);
			canvas.height = Math.round(viewH * dpr);
		}
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, viewW, viewH);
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
		const lx = Math.max(tw / 2 + 4, Math.min(viewW - paletteW() - tw / 2 - 4, s.sx));
		const ly = Math.max(70, s.sy - Math.max(34, 4 * scale));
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
		void viewW;
		void viewH;
		void zoom;
		void panX;
		void panY;
		draw();
	});

	// 탑다운 카메라 동기화 (줌/팬/크기)
	$effect(() => {
		if (viewW < 10 || viewH < 10) return;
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
		const ro = new ResizeObserver(() => {
			if (wrap) {
				viewW = wrap.clientWidth;
				viewH = wrap.clientHeight;
			}
		});
		if (wrap) ro.observe(wrap);
		const onKey = (e: KeyboardEvent) => {
			if (e.code === 'Escape' && moving) cancelMove();
			else if (e.code === 'Digit1') { cancelMove(); tool = 'select'; }
			else if (e.code === 'Digit2') { cancelMove(); tool = 'ground'; }
			else if (e.code === 'Digit3') { cancelMove(); tool = 'antiair'; }
			else if (e.code === 'Digit4') { cancelMove(); tool = 'hybrid'; }
			else if (e.code === 'Digit5') { cancelMove(); tool = 'wall'; }
			else if (e.code === 'KeyR') rotate();
			else if (
				e.code === 'Enter' &&
				!e.repeat &&
				(e.target as HTMLElement | null)?.tagName !== 'BUTTON'
			)
				startRound();
		};
		window.addEventListener('keydown', onKey);
		return () => {
			ro.disconnect();
			window.removeEventListener('keydown', onKey);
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
			defense.coins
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

	function onPointerDown(e: PointerEvent): void {
		if (!canvas) return;
		canvas.setPointerCapture(e.pointerId);
		const w = toWorld(e);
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
			}
			return;
		}
		if (tool === 'select') {
			// 선택 도구 드래그 = 맵 팬. 탭이면 안내 피드백 (pointerup에서 판정)
			panStart = { px: e.clientX, py: e.clientY, panX, panY, moved: false };
			return;
		}
		if (hit) {
			selected = hit;
			return;
		}
		selected = null;
		dragWallCount = 0;
		dragWallCost = 0;
		tryBuildAt(w.x, w.z);
		if (tool === 'wall') {
			draggingWall = true;
			const snapped = snapDefensePlacement('wall', w.x, w.z, orientation);
			lastWallKey = `${snapped.x},${snapped.z}`;
		}
	}

	function onPointerMove(e: PointerEvent): void {
		const w = toWorld(e);
		hover = w;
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
			if (panStart.moved && zoom > 1) {
				panX = panStart.panX + dx;
				panY = panStart.panY + dy;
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

	function onPointerUp(): void {
		if (dragMove?.active) {
			// 드래그 드롭: 불가능한 자리면 원래 위치 유지 + 이유 피드백
			if (!tryDropMove()) cancelMove();
			dragMove = null;
			return;
		}
		dragMove = null;
		if (panStart && !panStart.moved) {
			selected = null;
			// 조용히 아무 일도 안 일어나는 경로 방지 — 항목 선택을 안내
			EventBus.emit('defense-feedback', { kind: 'pick-tool' });
		}
		panStart = null;
		draggingWall = false;
		lastWallKey = '';
		dragWallCount = 0;
		dragWallCost = 0;
	}

	function onPointerCancel(): void {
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

	const palette: { tool: Tool; label: string; cls: string }[] = [
		{ tool: 'select', label: 'defense.toolSelect', cls: 'select' },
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
	function paletteDisabled(t: Tool): boolean {
		if (t === 'select') return false;
		if (defense.coins < defenseBuildCost(t)) return true;
		return t === 'wall'
			? defense.wallCount >= defense.maxWalls
			: defense.turretCount >= defense.maxTurrets;
	}
</script>

<div class="defense-map" bind:this={wrap}>
	<canvas
		bind:this={canvas}
		class="defense-map-canvas"
		style="width:{viewW}px;height:{viewH}px"
		onpointerdown={onPointerDown}
		onpointermove={onPointerMove}
		onpointerup={onPointerUp}
		onpointercancel={onPointerCancel}
		onpointerleave={() => (hover = null)}
	></canvas>

	<!-- 상단 정보 -->
	<div class="defense-map-top">
		<div class="defense-map-title">
			<strong>
				{tr($locale, 'defense.roundWaiting', {
					wave: defense.wave,
					final: defense.finalWave
				})}
			</strong>
			<span>
				{tr($locale, 'defense.prepNext', {
					count: defense.enemyCount,
					flying: defense.flyingCount
				})}
				{#if defense.hasBoss}· {tr($locale, 'defense.prepBoss')}{/if}
				· {tr($locale, 'defense.incomingFrom', { dirs: dirNames(defense.spawnDirs) })}
			</span>
		</div>
		<div class="defense-map-stats">
			<span class="coins">● {defense.coins}</span>
			<span>{tr($locale, 'defense.core')} {defense.coreHp}/{defense.coreMaxHp}</span>
			<span class={['elapsed', { over: defense.elapsedSec > defense.targetRunSec }]}>
				{formatTime(defense.elapsedSec)} / {formatTime(defense.targetRunSec)}
			</span>
			<button type="button" class="pause-btn" onclick={onPause} aria-label="Pause">⏸</button>
		</div>
	</div>

	<div class="defense-map-hint">{tr($locale, 'defense.hintMap')}</div>

	<!-- 경로 범례 -->
	<div class="defense-legend">
		<span><i class="legend-line ground"></i>{tr($locale, 'defense.pathGround')}</span>
		{#if defense.flyingCount > 0}
			<span><i class="legend-line flying"></i>{tr($locale, 'defense.pathFlying')}</span>
		{/if}
		{#if defense.paths.some((p) => p.blocked)}
			<span><i class="legend-line blocked"></i>{tr($locale, 'defense.pathBlocked')}</span>
		{/if}
	</div>

	<!-- 오른쪽 가운데 세로 팔레트 (영역 내 스크롤) -->
	<div class="defense-palette" role="toolbar" aria-label={tr($locale, 'defense.mapInstall')}>
		{#each palette as item (item.tool)}
			<button
				type="button"
				class={['palette-btn', item.cls, { active: tool === item.tool }]}
				disabled={paletteDisabled(item.tool)}
				onclick={() => { cancelMove(); tool = item.tool; }}
			>
				{#if item.tool === 'wall' && wallSpriteUrl(1)}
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
					<span class="palette-price">{palettePrice(item.tool)}</span>
				{/if}
				{#if paletteCount(item.tool)}
					<span class="palette-count">{paletteCount(item.tool)}</span>
				{/if}
			</button>
		{/each}
		<button type="button" class="palette-btn rotate" onclick={rotate}>
			<span class="palette-label">{tr($locale, 'defense.rotateWall')}</span>
			<span class="palette-price rotate-glyph">
				{(moving?.type === 'wall' ? moveOrientation : orientation) === 'horizontal'
					? '━'
					: '┃'}
			</span>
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
			<span class="palette-label">{tr($locale, 'defense.undoBuild')}</span>
		</button>
	</div>

	<!-- 줌 컨트롤 -->
	<div class="defense-zoom">
		<button type="button" aria-label="zoom in" onclick={() => setZoom(zoom + 0.4)}>+</button>
		<button type="button" aria-label="zoom out" onclick={() => setZoom(zoom - 0.4)}>−</button>
		{#if zoom > 1}
			<button type="button" aria-label="zoom reset" onclick={() => setZoom(1)}>⌂</button>
		{/if}
	</div>

	<!-- 벽 드래그 누적 비용 -->
	{#if dragWallCount > 0}
		<div class="defense-drag-cost">
			{tr($locale, 'defense.buildWall')} ×{dragWallCount} · ●{dragWallCost}
		</div>
	{/if}

	<!-- 이동 모드 배너 -->
	{#if moving}
		<div class="defense-move-banner">
			<span>{tr($locale, 'defense.moveHint')}</span>
			{#if moving.type === 'wall'}
				<button type="button" onclick={rotate}>{tr($locale, 'defense.rotateWall')}</button>
			{/if}
			<button type="button" onclick={cancelMove}>{tr($locale, 'defense.moveCancel')}</button>
		</div>
	{/if}

	<!-- 선택 패널 -->
	{#if !moving && (selectedTurret || selectedWall || selected?.type === 'core')}
		<div class="defense-select-panel">
			{#if selected?.type === 'core'}
				<strong>{tr($locale, 'defense.core')} {defense.coreHp}/{defense.coreMaxHp}</strong>
				<button
					type="button"
					disabled={defense.coins < DEFENSE.coreRepairCost ||
						defense.coreHp >= defense.coreMaxHp}
					onclick={() => EventBus.emit('defense-repair')}
				>
					{tr($locale, 'defense.repair')} ●{DEFENSE.coreRepairCost}
				</button>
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
					{tr($locale, 'defense.level', { level: selectedTurret.level })}
					{#if selectedTurret.onPad}· {tr($locale, 'defense.padBonus')}{/if}
				</strong>
				{#if selectedTurret.nextUpgradeCost !== null}
					<button
						type="button"
						disabled={defense.coins < selectedTurret.nextUpgradeCost}
						onclick={() =>
							EventBus.emit('defense-upgrade', { id: selectedTurret!.id })}
					>
						{tr($locale, 'defense.upgrade')} ●{selectedTurret.nextUpgradeCost}
					</button>
				{:else if selectedTurret.canEvolve}
					<button
						type="button"
						disabled={defense.coins < DEFENSE.evolution.cost}
						onclick={() =>
							EventBus.emit('defense-evolve', {
								id: selectedTurret!.id,
								mode: 'ground'
							})}
					>
						{tr($locale, 'defense.evolveGround')} ●{DEFENSE.evolution.cost}
					</button>
					<button
						type="button"
						disabled={defense.coins < DEFENSE.evolution.cost}
						onclick={() =>
							EventBus.emit('defense-evolve', {
								id: selectedTurret!.id,
								mode: 'air'
							})}
					>
						{tr($locale, 'defense.evolveAir')} ●{DEFENSE.evolution.cost}
					</button>
				{/if}
				<button type="button" onclick={() => beginMove('turret', selectedTurret!.id)}>
					{tr($locale, 'defense.move')}
				</button>
				<button
					type="button"
					onclick={() => EventBus.emit('defense-reclaim', { id: selectedTurret!.id })}
				>
					{tr($locale, 'defense.reclaim')} +●{selectedTurret.refund}
				</button>
			{:else if selectedWall}
				<strong>
					{tr($locale, 'defense.buildWall')}
					{tr($locale, 'defense.level', { level: selectedWall.level })}
					· {Math.round(selectedWall.hpRatio * 100)}%
				</strong>
				{#if selectedWall.nextUpgradeCost !== null}
					<button
						type="button"
						disabled={defense.coins < selectedWall.nextUpgradeCost}
						onclick={() => EventBus.emit('defense-upgrade', { id: selectedWall!.id })}
					>
						{tr($locale, 'defense.upgrade')} ●{selectedWall.nextUpgradeCost}
					</button>
				{/if}
				<button type="button" onclick={() => beginMove('wall', selectedWall!.id)}>
					{tr($locale, 'defense.move')}
				</button>
				<button
					type="button"
					onclick={() => EventBus.emit('defense-reclaim', { id: selectedWall!.id })}
				>
					{tr($locale, 'defense.reclaim')} +●{selectedWall.refund}
				</button>
			{/if}
			<button type="button" class="close" onclick={() => (selected = null)}>✕</button>
		</div>
	{/if}

	<!-- 하단: 맵 진입 / 라운드 시작 -->
	<div class="defense-map-bottom">
		<button
			type="button"
			class="defense-mode-btn"
			onclick={() => {
				cancelMove();
				EventBus.emit('defense-view-mode', { view: 'enter' });
			}}
		>
			{tr($locale, 'defense.enterMap')}
		</button>
		<button type="button" class="defense-start-btn" onclick={startRound}>
			{tr($locale, 'defense.startRound', { wave: defense.wave })}
		</button>
	</div>
</div>

<style>
	.defense-map {
		position: absolute;
		inset: 0;
		z-index: 34;
		/* .hud 가 pointer-events:none 이라 명시하지 않으면 캔버스/팔레트 탭이 통과한다 */
		pointer-events: auto;
		overflow: hidden;
		/* 실제 3D 씬 탑다운 렌더가 비쳐 보이게 투명 */
		background: transparent;
		touch-action: none;
		user-select: none;
		-webkit-user-select: none;
	}
	.defense-map-canvas {
		position: absolute;
		inset: 0;
		display: block;
		touch-action: none;
		cursor: crosshair;
	}
	.defense-map-top {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 8px);
		left: 10px;
		right: 106px;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 6px 14px;
		pointer-events: none;
		color: #dff6ff;
		text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
	}
	.defense-map-title {
		display: flex;
		flex-direction: column;
		gap: 1px;
		font-size: 0.82rem;
	}
	.defense-map-title strong {
		font-size: 1rem;
		color: #8dffb0;
	}
	.defense-map-stats {
		pointer-events: auto;
		display: flex;
		gap: 12px;
		font-size: 0.84rem;
		font-weight: 700;
		background: rgba(6, 14, 24, 0.72);
		border: 1px solid rgba(0, 213, 255, 0.45);
		border-radius: 8px;
		padding: 5px 10px;
	}
	.defense-map-stats .coins {
		color: #ffd34d;
	}
	.defense-map-stats .elapsed.over {
		color: #ff9d7a;
	}
	.pause-btn {
		pointer-events: auto;
		border: 1px solid rgba(160, 210, 255, 0.55);
		background: rgba(20, 40, 64, 0.95);
		color: #e8f6ff;
		border-radius: 7px;
		padding: 2px 9px;
		font-size: 0.82rem;
		cursor: pointer;
		touch-action: manipulation;
	}
	.defense-map-hint {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 62px);
		left: 10px;
		max-width: min(70vw, 420px);
		color: rgba(207, 233, 255, 0.85);
		font-size: 0.72rem;
		font-weight: 600;
		text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
		pointer-events: none;
	}
	.defense-legend {
		position: absolute;
		left: 10px;
		top: calc(env(safe-area-inset-top, 0px) + 118px);
		display: flex;
		flex-direction: column;
		gap: 3px;
		pointer-events: none;
		color: #dff6ff;
		font-size: 0.7rem;
		font-weight: 700;
		text-shadow: 0 1px 3px rgba(0, 0, 0, 0.95);
	}
	.defense-legend span {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.legend-line {
		display: inline-block;
		width: 22px;
		height: 0;
		border-top: 3.4px solid #ffd34d;
		border-radius: 2px;
	}
	.legend-line.flying {
		border-top: 3px dotted #cc82ff;
	}
	.legend-line.blocked {
		border-top-color: #ff4444;
	}
	/* 오른쪽 가운데 세로 팔레트 — 넘치면 이 영역 안에서만 스크롤 */
	.defense-palette {
		position: absolute;
		right: calc(env(safe-area-inset-right, 0px) + 8px);
		top: 50%;
		transform: translateY(-50%);
		width: 84px;
		max-height: min(82dvh, 560px);
		overflow-y: auto;
		overscroll-behavior: contain;
		touch-action: pan-y;
		display: flex;
		flex-direction: column;
		gap: 7px;
		padding: 4px 2px;
		scrollbar-width: thin;
	}
	.palette-btn {
		flex: 0 0 auto;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 1px;
		min-height: 58px;
		padding: 8px 4px;
		border-radius: 10px;
		border: 1.5px solid rgba(160, 210, 255, 0.45);
		background: rgba(8, 18, 30, 0.9);
		color: #e8f6ff;
		font-size: 0.72rem;
		font-weight: 700;
		cursor: pointer;
		touch-action: pan-y;
	}
	.palette-btn.active {
		border-color: #ffd34d;
		border-width: 2.5px;
		background: rgba(84, 62, 8, 0.96);
		box-shadow:
			0 0 0 2px rgba(255, 211, 77, 0.75),
			0 0 14px rgba(255, 211, 77, 0.45);
	}
	.palette-icon {
		width: 42px;
		height: 42px;
		object-fit: contain;
		pointer-events: none;
		-webkit-user-drag: none;
	}
	.rotate-glyph {
		font-size: 1.15rem;
		line-height: 1;
	}
	.defense-zoom {
		position: absolute;
		left: 10px;
		top: 50%;
		transform: translateY(-50%);
		display: flex;
		flex-direction: column;
		gap: 7px;
	}
	.defense-zoom button {
		width: 42px;
		height: 42px;
		border-radius: 10px;
		border: 1.5px solid rgba(160, 210, 255, 0.55);
		background: rgba(8, 18, 30, 0.92);
		color: #e8f6ff;
		font-size: 1.15rem;
		font-weight: 800;
		cursor: pointer;
		touch-action: manipulation;
	}
	.defense-drag-cost {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 58px);
		left: 50%;
		transform: translateX(-50%);
		pointer-events: none;
		background: rgba(4, 12, 22, 0.9);
		border: 1.5px solid #ffd34d;
		border-radius: 999px;
		color: #ffe9a8;
		font-size: 0.85rem;
		font-weight: 800;
		padding: 6px 14px;
		white-space: nowrap;
	}
	.palette-btn:disabled {
		opacity: 0.42;
		cursor: default;
	}
	.palette-btn.ground {
		border-left: 4px solid #ff8830;
	}
	.palette-btn.antiair {
		border-left: 4px solid #33ccff;
	}
	.palette-btn.hybrid {
		border-left: 4px solid #bb66ff;
	}
	.palette-btn.wall {
		border-left: 4px solid #7fa8c9;
	}
	.palette-price {
		color: #ffd34d;
		font-size: 0.7rem;
	}
	.palette-count {
		color: rgba(207, 233, 255, 0.75);
		font-size: 0.66rem;
	}
	.defense-move-banner {
		position: absolute;
		left: 50%;
		transform: translateX(-50%);
		bottom: calc(env(safe-area-inset-bottom, 0px) + 84px);
		display: flex;
		align-items: center;
		gap: 8px;
		max-width: min(86vw, 480px);
		background: rgba(6, 14, 24, 0.92);
		border: 1.5px solid #5dff8f;
		border-radius: 999px;
		padding: 8px 14px;
		color: #eafff0;
		font-size: 0.82rem;
		font-weight: 700;
		white-space: nowrap;
	}
	.defense-move-banner button {
		border: 1px solid rgba(160, 255, 190, 0.6);
		background: rgba(16, 48, 28, 0.95);
		color: #eafff0;
		border-radius: 999px;
		padding: 6px 12px;
		font-size: 0.78rem;
		font-weight: 800;
		cursor: pointer;
		touch-action: manipulation;
	}
	.defense-select-panel {
		position: absolute;
		left: 10px;
		bottom: calc(env(safe-area-inset-bottom, 0px) + 84px);
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 7px;
		max-width: min(78vw, 460px);
		background: rgba(6, 14, 24, 0.9);
		border: 1px solid rgba(255, 211, 77, 0.6);
		border-radius: 10px;
		padding: 9px 11px;
		color: #e8f6ff;
		font-size: 0.8rem;
	}
	.defense-select-panel button {
		border: 1px solid rgba(160, 210, 255, 0.55);
		background: rgba(20, 40, 64, 0.95);
		color: #e8f6ff;
		border-radius: 8px;
		padding: 7px 10px;
		font-size: 0.76rem;
		font-weight: 700;
		cursor: pointer;
		touch-action: manipulation;
	}
	.defense-select-panel button:disabled {
		opacity: 0.42;
		cursor: default;
	}
	.defense-select-panel button.close {
		padding: 7px 9px;
	}
	.defense-map-bottom {
		position: absolute;
		left: 0;
		right: 96px;
		bottom: calc(env(safe-area-inset-bottom, 0px) + 12px);
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 12px;
		pointer-events: none;
	}
	.defense-mode-btn,
	.defense-start-btn {
		pointer-events: auto;
		border-radius: 12px;
		font-weight: 800;
		cursor: pointer;
		touch-action: manipulation;
	}
	.defense-mode-btn {
		border: 1.5px solid rgba(160, 210, 255, 0.6);
		background: rgba(8, 18, 30, 0.92);
		color: #e8f6ff;
		padding: 13px 16px;
		font-size: 0.88rem;
	}
	.defense-start-btn {
		border: 2px solid #8dffb0;
		background: linear-gradient(180deg, #1d6b38, #124d27);
		color: #eafff0;
		padding: 15px 30px;
		font-size: 1.05rem;
		box-shadow: 0 6px 22px rgba(40, 220, 110, 0.35);
	}
	@media (max-width: 640px) {
		.defense-palette {
			width: 68px;
		}
		.defense-map-bottom {
			right: 78px;
		}
		.defense-map-hint {
			display: none;
		}
		.defense-legend {
			top: calc(env(safe-area-inset-top, 0px) + 92px);
		}
		.defense-map-top {
			right: 100px;
		}
		.defense-map-title {
			font-size: 0.74rem;
		}
		.defense-map-stats {
			font-size: 0.76rem;
			gap: 8px;
			padding: 4px 8px;
		}
		.defense-start-btn {
			padding: 14px 20px;
			font-size: 0.98rem;
		}
		.defense-mode-btn {
			padding: 12px 12px;
			font-size: 0.82rem;
		}
	}
</style>
