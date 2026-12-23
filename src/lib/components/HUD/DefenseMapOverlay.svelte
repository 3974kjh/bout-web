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
	const paletteW = () => (viewW > 0 && viewW <= 640 ? 76 : 92);
	const TOP_H = 96;
	const BOTTOM_H = 92;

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
		const ly = Math.max(TOP_H + 16, s.sy - Math.max(34, 4 * scale));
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
					{#if defense.hasBoss}· {tr($locale, 'defense.prepBoss')}{/if}
					· {tr($locale, 'defense.incomingFrom', { dirs: dirNames(defense.spawnDirs) })}
				</span>
			</div>
			<div class="defense-map-stats">
				<span class="g-chip"><i class="g-coin-ic"></i><span class="g-num">{defense.coins}</span></span>
				<span class="g-chip">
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

	<!-- 오른쪽 가운데 세로 팔레트 (영역 내 스크롤) -->
	<div class="defense-palette" role="toolbar" aria-label={tr($locale, 'defense.mapInstall')}>
		{#each palette as item (item.tool)}
			<button
				type="button"
				class={['palette-btn', item.cls, { active: tool === item.tool, unaffordable: paletteUnaffordable(item.tool) }]}
				disabled={paletteDisabled(item.tool)}
				onclick={() => { cancelMove(); tool = item.tool; }}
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
		<button type="button" class="palette-btn rotate" onclick={rotate}>
			<span class="palette-glyph" aria-hidden="true">⟳</span>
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
			<span class="palette-glyph" aria-hidden="true">↩</span>
			<span class="palette-label">{tr($locale, 'defense.undoBuild')}</span>
		</button>
	</div>

	<!-- 줌 컨트롤 -->
	<div class="defense-zoom" role="group" aria-label="Zoom">
		<button type="button" class="g-icon-btn" aria-label="zoom in" onclick={() => setZoom(zoom + 0.4)}>+</button>
		<button type="button" class="g-icon-btn" aria-label="zoom out" onclick={() => setZoom(zoom - 0.4)}>−</button>
		{#if zoom > 1}
			<button type="button" class="g-icon-btn" aria-label="zoom reset" onclick={() => setZoom(1)}>⟲</button>
		{/if}
	</div>

	<!-- 벽 드래그 누적 비용 -->
	{#if dragWallCount > 0}
		<div class="defense-drag-cost">
			{tr($locale, 'defense.buildWall')} ×{dragWallCount} · <i class="g-coin-ic"></i>{dragWallCost}
		</div>
	{/if}

	<!-- 이동 모드 배너 -->
	{#if moving}
		<div class="defense-move-banner g-panel">
			<span>{tr($locale, 'defense.moveHint')}</span>
			{#if moving.type === 'wall'}
				<button type="button" class="g-btn g-btn--secondary" onclick={rotate}>{tr($locale, 'defense.rotateWall')}</button>
			{/if}
			<button type="button" class="g-btn g-btn--danger" onclick={cancelMove}>{tr($locale, 'defense.moveCancel')}</button>
		</div>
	{/if}

	<!-- 선택 패널: 하단 바 위 왼쪽 구역 (팔레트·하단 바와 겹치지 않음) -->
	{#if !moving && (selectedTurret || selectedWall || selected?.type === 'core')}
		<div class="defense-select-panel g-panel">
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
					onclick={() => (selected = null)}>✕</button
				>
			</div>
			<div class="select-actions">
				{#if selected?.type === 'core'}
					<button
						type="button"
						class="g-btn g-btn--primary select-main"
						disabled={defense.coins < DEFENSE.coreRepairCost ||
							defense.coreHp >= defense.coreMaxHp}
						onclick={() => EventBus.emit('defense-repair')}
					>
						{tr($locale, 'defense.repair')}
						<span class="g-cost"><i class="g-coin-ic"></i>{DEFENSE.coreRepairCost}</span>
					</button>
				{:else if selectedTurret}
					{#if selectedTurret.nextUpgradeCost !== null}
						<button
							type="button"
							class="g-btn g-btn--primary select-main"
							disabled={defense.coins < selectedTurret.nextUpgradeCost}
							onclick={() => EventBus.emit('defense-upgrade', { id: selectedTurret!.id })}
						>
							{tr($locale, 'defense.upgrade')}
							<span class="g-cost">
								<i class="g-coin-ic"></i>{selectedTurret.nextUpgradeCost}
							</span>
						</button>
					{:else if selectedTurret.canEvolve}
						<button
							type="button"
							class="g-btn g-btn--primary select-main"
							disabled={defense.coins < DEFENSE.evolution.cost}
							onclick={() =>
								EventBus.emit('defense-evolve', { id: selectedTurret!.id, mode: 'ground' })}
						>
							{tr($locale, 'defense.evolveGround')}
							<span class="g-cost"><i class="g-coin-ic"></i>{DEFENSE.evolution.cost}</span>
						</button>
						<button
							type="button"
							class="g-btn g-btn--primary select-main"
							disabled={defense.coins < DEFENSE.evolution.cost}
							onclick={() =>
								EventBus.emit('defense-evolve', { id: selectedTurret!.id, mode: 'air' })}
						>
							{tr($locale, 'defense.evolveAir')}
							<span class="g-cost"><i class="g-coin-ic"></i>{DEFENSE.evolution.cost}</span>
						</button>
					{/if}
					<button
						type="button"
						class="g-btn g-btn--secondary"
						onclick={() => beginMove('turret', selectedTurret!.id)}
					>
						{tr($locale, 'defense.move')}
					</button>
					<button
						type="button"
						class="g-btn g-btn--danger"
						onclick={() => EventBus.emit('defense-reclaim', { id: selectedTurret!.id })}
					>
						{tr($locale, 'defense.reclaim')}
						<span class="g-cost"><i class="g-coin-ic"></i>+{selectedTurret.refund}</span>
					</button>
				{:else if selectedWall}
					{#if selectedWall.nextUpgradeCost !== null}
						<button
							type="button"
							class="g-btn g-btn--primary select-main"
							disabled={defense.coins < selectedWall.nextUpgradeCost}
							onclick={() => EventBus.emit('defense-upgrade', { id: selectedWall!.id })}
						>
							{tr($locale, 'defense.upgrade')}
							<span class="g-cost">
								<i class="g-coin-ic"></i>{selectedWall.nextUpgradeCost}
							</span>
						</button>
					{/if}
					<button
						type="button"
						class="g-btn g-btn--secondary"
						onclick={() => beginMove('wall', selectedWall!.id)}
					>
						{tr($locale, 'defense.move')}
					</button>
					<button
						type="button"
						class="g-btn g-btn--danger"
						onclick={() => EventBus.emit('defense-reclaim', { id: selectedWall!.id })}
					>
						{tr($locale, 'defense.reclaim')}
						<span class="g-cost"><i class="g-coin-ic"></i>+{selectedWall.refund}</span>
					</button>
				{/if}
			</div>
		</div>
	{/if}

	<!-- 하단: 맵 진입 / 라운드 시작 -->
	<div class="defense-map-bottom">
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
		<button type="button" class="g-btn g-btn--primary defense-start-btn" onclick={startRound}>
			<span class="g-play-ic" aria-hidden="true"></span>
			{tr($locale, 'defense.startRound', { wave: defense.wave })}
		</button>
	</div>
</div>

<style>
	/*
	 * 설치 모드 구역 배치 (겹침 금지):
	 *  상단 바(라운드·자원·범례) / 우측 팔레트 / 좌상단 줌 / 좌하단 선택 패널 /
	 *  하단 액션 바(맵 진입·라운드 시작). 팔레트 폭 92px(좁은 화면 76px),
	 *  상단 구역 96px, 하단 구역 92px — JS transform()의 TOP_H/BOTTOM_H와 일치.
	 */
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
		font-family: var(--g-font);
	}
	.defense-map-canvas {
		position: absolute;
		inset: 0;
		display: block;
		touch-action: none;
		cursor: crosshair;
	}

	/* ── 상단 바 ── */
	.defense-map-top {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 8px);
		left: calc(env(safe-area-inset-left, 0px) + 8px);
		right: calc(env(safe-area-inset-right, 0px) + 8px);
		padding: 8px 12px 7px;
		display: flex;
		flex-direction: column;
		gap: 5px;
		pointer-events: none;
	}
	.defense-map-top-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px 14px;
		min-width: 0;
	}
	.defense-map-title {
		display: flex;
		flex-direction: column;
		gap: 1px;
		min-width: 0;
	}
	.defense-map-title strong {
		font-size: 1.02rem;
		font-weight: 900;
		letter-spacing: 0.03em;
		color: #8dffb0;
		text-shadow: 0 0 10px rgba(63, 224, 124, 0.35);
		white-space: nowrap;
	}
	.defense-map-next {
		font-size: 0.76rem;
		font-weight: 600;
		color: var(--g-ink-dim);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.defense-map-stats {
		pointer-events: auto;
		display: flex;
		align-items: center;
		gap: 7px;
		flex: 0 0 auto;
	}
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
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	/* ── 우측 팔레트: 상단 바와 하단 바 사이 구역, 넘치면 내부 스크롤 ── */
	.defense-palette {
		position: absolute;
		right: calc(env(safe-area-inset-right, 0px) + 8px);
		top: calc(env(safe-area-inset-top, 0px) + 104px);
		bottom: calc(env(safe-area-inset-bottom, 0px) + 100px);
		width: 84px;
		overflow-y: auto;
		overscroll-behavior: contain;
		touch-action: pan-y;
		display: flex;
		flex-direction: column;
		gap: 7px;
		padding: 2px;
		scrollbar-width: none;
	}
	.defense-palette::-webkit-scrollbar {
		display: none;
	}
	.palette-btn {
		position: relative;
		flex: 0 0 auto;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 2px;
		min-height: 74px;
		padding: 7px 4px 6px;
		border-radius: var(--g-radius);
		border: 1.5px solid var(--g-line-soft);
		background: linear-gradient(180deg, rgba(24, 48, 78, 0.92), rgba(10, 22, 40, 0.94));
		color: var(--g-ink);
		font-family: var(--g-font);
		font-size: 0.72rem;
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
		top: 10px;
		bottom: 10px;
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
	.palette-btn:disabled .palette-glyph {
		filter: grayscale(0.85);
	}
	.palette-btn.unaffordable .palette-price {
		color: var(--g-red);
	}
	.palette-icon {
		width: 38px;
		height: 38px;
		object-fit: contain;
		pointer-events: none;
		-webkit-user-drag: none;
		filter: drop-shadow(0 3px 5px rgba(0, 0, 0, 0.55));
	}
	.palette-cursor {
		width: 0;
		height: 0;
		margin: 8px 0 10px;
		border-left: 9px solid var(--g-ink);
		border-top: 6px solid transparent;
		border-bottom: 6px solid transparent;
		transform: rotate(38deg);
		filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.6));
	}
	.palette-glyph {
		font-size: 1.25rem;
		line-height: 1.15;
		color: var(--g-cyan);
		text-shadow: 0 0 8px rgba(25, 211, 255, 0.5);
	}
	.palette-label {
		line-height: 1.1;
		text-align: center;
		word-break: keep-all;
	}
	.palette-price {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		color: var(--g-gold);
		font-size: 0.74rem;
		font-weight: 900;
		font-variant-numeric: tabular-nums;
		background: rgba(4, 12, 22, 0.65);
		border: 1px solid rgba(255, 211, 77, 0.35);
		border-radius: 999px;
		padding: 1px 8px 1px 4px;
	}
	.palette-price .g-coin-ic {
		width: 13px;
		height: 13px;
	}
	.palette-count {
		position: absolute;
		top: 5px;
		right: 5px;
		font-size: 0.62rem;
		font-weight: 800;
		font-variant-numeric: tabular-nums;
		color: var(--g-ink-dim);
		background: rgba(4, 12, 22, 0.7);
		border-radius: 999px;
		padding: 1px 6px;
	}
	.rotate-glyph {
		font-size: 1.05rem;
		line-height: 1;
		color: var(--g-ink);
	}

	/* ── 줌: 상단 바 아래 좌측 구역 ── */
	.defense-zoom {
		position: absolute;
		left: calc(env(safe-area-inset-left, 0px) + 8px);
		top: calc(env(safe-area-inset-top, 0px) + 104px);
		display: flex;
		flex-direction: column;
		gap: 7px;
	}

	/* ── 벽 드래그 누적 비용: 하단 바 위 중앙 ── */
	.defense-drag-cost {
		position: absolute;
		top: calc(env(safe-area-inset-top, 0px) + 104px);
		left: calc(60px + (100vw - 160px) / 2);
		max-width: calc(100vw - 176px);
		transform: translateX(-50%);
		pointer-events: none;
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
		padding: 7px 16px;
		white-space: nowrap;
		box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
	}
	.defense-drag-cost .g-coin-ic {
		width: 14px;
		height: 14px;
	}

	/* ── 이동 배너: 하단 바 위 중앙 (선택 패널과 동시 표시 없음) ── */
	.defense-move-banner {
		position: absolute;
		left: calc((100% - 92px) / 2);
		transform: translateX(-50%);
		bottom: calc(env(safe-area-inset-bottom, 0px) + 100px);
		display: flex;
		align-items: center;
		gap: 8px;
		max-width: calc(100vw - 124px);
		padding: 8px 10px 8px 16px;
		border-color: rgba(63, 224, 124, 0.65);
		border-radius: 999px;
		font-size: 0.84rem;
		font-weight: 700;
		white-space: nowrap;
		animation: g-pop 0.16s ease-out;
	}
	.defense-move-banner .g-btn {
		min-height: 44px;
		border-radius: 999px;
		padding: 8px 16px;
	}

	/* ── 선택 패널: 하단 바 위 왼쪽, 팔레트 구역 침범 금지 ── */
	.defense-select-panel {
		position: absolute;
		left: calc(env(safe-area-inset-left, 0px) + 8px);
		bottom: calc(env(safe-area-inset-bottom, 0px) + 100px);
		width: min(440px, calc(100vw - 124px));
		padding: 10px 12px 12px;
		animation: g-slide-up 0.18s ease-out;
	}
	.select-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		margin-bottom: 9px;
	}
	.select-head strong {
		display: inline-flex;
		align-items: center;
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
	.select-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.select-actions .g-btn {
		flex: 1 1 auto;
	}
	.select-actions .select-main {
		flex: 1 1 100%;
		min-height: 50px;
		font-size: 0.98rem;
		border-radius: 12px;
		padding: 10px 18px;
	}

	/* ── 하단 액션 바: 팔레트 구역을 제외한 영역 중앙 ── */
	.defense-map-bottom {
		position: absolute;
		left: calc(env(safe-area-inset-left, 0px) + 8px);
		right: calc(env(safe-area-inset-right, 0px) + 100px);
		bottom: calc(env(safe-area-inset-bottom, 0px) + 14px);
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 12px;
		pointer-events: none;
	}
	.defense-map-bottom .g-btn {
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

	/* ── 좁은 화면(세로 폰 등): 팔레트 축소, 상단 바 압축 ── */
	@media (max-width: 640px) {
		.defense-palette {
			width: 68px;
		}
		.palette-btn {
			min-height: 66px;
			font-size: 0.68rem;
		}
		.palette-icon {
			width: 32px;
			height: 32px;
		}
		.defense-map-bottom {
			right: calc(env(safe-area-inset-right, 0px) + 84px);
			gap: 9px;
		}
		.defense-move-banner {
			left: calc((100% - 76px) / 2);
		}
		.defense-select-panel {
			width: calc(100vw - 108px);
		}
		.defense-map-hint {
			display: none;
		}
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
	/* 아주 좁은 세로 화면: 시간 칩을 숨겨 상단 바 겹침 방지 */
	@media (max-width: 430px) {
		.defense-map-stats .g-chip:nth-child(3) {
			display: none;
		}
	}
	/* 낮은 가로 화면: 상단 바·팔레트·패널 압축, 줌은 우하단 행으로 이동해
	   선택 패널(좌하단)과 겹치지 않게 한다 */
	@media (max-height: 500px) {
		.defense-zoom {
			left: auto;
			top: auto;
			right: calc(env(safe-area-inset-right, 0px) + 8px);
			bottom: calc(env(safe-area-inset-bottom, 0px) + 14px);
			flex-direction: row;
		}
		.defense-map-bottom {
			right: calc(env(safe-area-inset-right, 0px) + 168px);
		}
		.defense-map-top {
			padding: 6px 10px 5px;
			gap: 3px;
		}
		.defense-map-title strong {
			font-size: 0.92rem;
		}
		.palette-btn {
			min-height: 60px;
		}
		.palette-icon {
			width: 28px;
			height: 28px;
		}
		.defense-select-panel {
			padding: 8px 10px 10px;
		}
		.select-head {
			margin-bottom: 6px;
		}
		.select-actions .select-main {
			min-height: 44px;
		}
	}
</style>
