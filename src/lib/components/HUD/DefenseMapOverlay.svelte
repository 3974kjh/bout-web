<script lang="ts">
	import { onMount } from 'svelte';
	import { EventBus } from '$lib/game/bridge/EventBus';
	import { locale, translate as tr } from '$lib/i18n';
	import {
		DEFENSE,
		defenseBuildCost,
		defenseWallSegment,
		snapDefensePlacement,
		validateDefensePlacement,
		type DefenseBuildKind,
		type DefenseHudState,
		type DefenseWallOrientation
	} from '$lib/game/constants/DefenseConfig';
	import { turretSpriteUrl, wallSpriteUrl } from './defenseSprites';

	/**
	 * 라운드 대기 상태의 전체화면 2D 탑다운 맵 설치 모드.
	 * 오른쪽 가운데 세로 팔레트(영역 내 스크롤)에서 항목을 고르고 맵을 탭/드래그해
	 * 그 공간에 즉시 설치한다. 라운드 시작 버튼을 눌러야만 전투가 시작된다.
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

	// 인게임 메쉬 썸네일 스프라이트 (종류/레벨별 캐시, 로드되면 다시 그린다)
	const spriteImages = new Map<string, HTMLImageElement>();
	let spriteTick = $state(0);
	function spriteImage(url: string | null): HTMLImageElement | null {
		if (!url) return null;
		let img = spriteImages.get(url);
		if (!img) {
			img = new Image();
			img.onload = () => spriteTick++;
			img.src = url;
			spriteImages.set(url, img);
		}
		return img.complete && img.naturalWidth > 0 ? img : null;
	}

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

	// 선택한 구조물이 사라지면(회수/파괴) 선택 해제
	$effect(() => {
		if (selected?.type === 'turret' && !selectedTurret) selected = null;
		if (selected?.type === 'wall' && !selectedWall) selected = null;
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

	// ── 그리기 ─────────────────────────────────────────────────────────────────
	const TURRET_COLORS: Record<string, string> = {
		ground: '#ff8830',
		antiair: '#33ccff',
		hybrid: '#bb66ff'
	};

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
		const { scale } = transform();
		const P = (x: number, z: number) => toScreen(x, z);

		// 배경
		const grad = ctx.createRadialGradient(viewW / 2, viewH / 2, 40, viewW / 2, viewH / 2, viewW);
		grad.addColorStop(0, '#16283c');
		grad.addColorStop(1, '#0a1220');
		ctx.fillStyle = grad;
		ctx.fillRect(0, 0, viewW, viewH);

		// 맵 경계 + 격자
		const tl = P(-WORLD_HALF, -WORLD_HALF);
		const br = P(WORLD_HALF, WORLD_HALF);
		ctx.fillStyle = 'rgba(46, 74, 54, 0.35)';
		ctx.fillRect(tl.sx, tl.sy, br.sx - tl.sx, br.sy - tl.sy);
		ctx.strokeStyle = 'rgba(255,255,255,0.35)';
		ctx.lineWidth = 1.5;
		ctx.strokeRect(tl.sx, tl.sy, br.sx - tl.sx, br.sy - tl.sy);
		ctx.lineWidth = 1;
		for (let v = -WORLD_HALF; v <= WORLD_HALF; v += DEFENSE.gridCell * 2) {
			const major = v % 30 === 0;
			ctx.strokeStyle = major ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.05)';
			const a = P(v, -WORLD_HALF);
			const b = P(v, WORLD_HALF);
			ctx.beginPath();
			ctx.moveTo(a.sx, a.sy);
			ctx.lineTo(b.sx, b.sy);
			ctx.stroke();
			const c = P(-WORLD_HALF, v);
			const d = P(WORLD_HALF, v);
			ctx.beginPath();
			ctx.moveTo(c.sx, c.sy);
			ctx.lineTo(d.sx, d.sy);
			ctx.stroke();
		}

		// 건설 가능 반경 / 스폰 링
		const center = P(0, 0);
		ctx.setLineDash([6, 5]);
		ctx.strokeStyle = 'rgba(120, 220, 255, 0.4)';
		ctx.beginPath();
		ctx.arc(center.sx, center.sy, DEFENSE.maxBuildRadius * scale, 0, Math.PI * 2);
		ctx.stroke();
		ctx.strokeStyle = 'rgba(255, 90, 90, 0.35)';
		ctx.beginPath();
		ctx.arc(center.sx, center.sy, DEFENSE.spawnRingRadius * scale, 0, Math.PI * 2);
		ctx.stroke();
		ctx.setLineDash([]);
		// 건설 가능 영역 옅은 틴트 + 중앙 광장
		ctx.beginPath();
		ctx.arc(center.sx, center.sy, DEFENSE.maxBuildRadius * scale, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(120, 220, 255, 0.045)';
		ctx.fill();
		ctx.beginPath();
		ctx.arc(center.sx, center.sy, (DEFENSE.coreRadius + 4.5) * scale, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(90, 140, 180, 0.16)';
		ctx.fill();
		ctx.strokeStyle = 'rgba(140, 200, 240, 0.35)';
		ctx.lineWidth = 1.2;
		ctx.stroke();

		// 비행 적 경로: 벽 무시 직선 (보라 점선)
		if (defense.flyingCount > 0) {
			for (const dir of defense.spawnDirs) {
				const s = P(
					Math.cos(dir) * DEFENSE.spawnRingRadius,
					Math.sin(dir) * DEFENSE.spawnRingRadius
				);
				ctx.setLineDash([3, 7]);
				ctx.strokeStyle = 'rgba(204, 130, 255, 0.9)';
				ctx.lineWidth = 2.6;
				ctx.beginPath();
				ctx.moveTo(s.sx, s.sy);
				ctx.lineTo(center.sx, center.sy);
				ctx.stroke();
				ctx.setLineDash([]);
			}
		}

		// 지상 적 예상 진입 경로: 스폰 시작점 → (벽 우회) → 코어.
		// 어두운 외곽선 + 굵은 밝은 선 + 진행 방향 화살촉으로 명확히.
		for (const path of defense.paths) {
			if (path.points.length < 2) continue;
			const pts = path.points.map((pt) => P(pt.x, pt.z));
			const trace = () => {
				ctx.beginPath();
				pts.forEach((s, i) => {
					if (i === 0) ctx.moveTo(s.sx, s.sy);
					else ctx.lineTo(s.sx, s.sy);
				});
			};
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';
			ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
			ctx.lineWidth = 6.5;
			trace();
			ctx.stroke();
			ctx.strokeStyle = path.blocked ? '#ff4444' : '#ffd34d';
			ctx.lineWidth = 3.4;
			trace();
			ctx.stroke();
			ctx.lineCap = 'butt';
			ctx.lineJoin = 'miter';
			// 진행 방향 화살촉 (일정 간격)
			ctx.fillStyle = path.blocked ? '#ff6666' : '#ffe27a';
			let acc = 34;
			for (let i = 1; i < pts.length; i++) {
				const a = pts[i - 1];
				const b = pts[i];
				const segLen = Math.hypot(b.sx - a.sx, b.sy - a.sy);
				if (segLen < 1) continue;
				const ang = Math.atan2(b.sy - a.sy, b.sx - a.sx);
				for (let d = acc; d < segLen; d += 64) {
					const hx = a.sx + ((b.sx - a.sx) * d) / segLen;
					const hy = a.sy + ((b.sy - a.sy) * d) / segLen;
					ctx.save();
					ctx.translate(hx, hy);
					ctx.rotate(ang);
					ctx.beginPath();
					ctx.moveTo(7, 0);
					ctx.lineTo(-5, -5);
					ctx.lineTo(-5, 5);
					ctx.closePath();
					ctx.fill();
					ctx.restore();
				}
				acc = (acc + segLen) % 64;
			}
			// 봉쇄 시 돌파 지점 X 표시
			if (path.blocked) {
				const end = pts[pts.length - 1];
				ctx.strokeStyle = '#ff4444';
				ctx.lineWidth = 3;
				ctx.beginPath();
				ctx.moveTo(end.sx - 8, end.sy - 8);
				ctx.lineTo(end.sx + 8, end.sy + 8);
				ctx.moveTo(end.sx + 8, end.sy - 8);
				ctx.lineTo(end.sx - 8, end.sy + 8);
				ctx.stroke();
			}
		}

		// 스폰 시작점 마커: 빨간 링 + 코어 방향 화살표
		for (const dir of defense.spawnDirs) {
			const sx = Math.cos(dir) * DEFENSE.spawnRingRadius;
			const sz = Math.sin(dir) * DEFENSE.spawnRingRadius;
			const s = P(sx, sz);
			ctx.beginPath();
			ctx.arc(s.sx, s.sy, 13, 0, Math.PI * 2);
			ctx.fillStyle = 'rgba(255, 60, 60, 0.25)';
			ctx.fill();
			ctx.strokeStyle = '#ff5555';
			ctx.lineWidth = 2.4;
			ctx.stroke();
			const ang = Math.atan2(-Math.sin(dir), -Math.cos(dir));
			ctx.save();
			ctx.translate(s.sx, s.sy);
			ctx.rotate(ang);
			ctx.fillStyle = '#ff5555';
			ctx.beginPath();
			ctx.moveTo(10, 0);
			ctx.lineTo(-6, -6.5);
			ctx.lineTo(-6, 6.5);
			ctx.closePath();
			ctx.fill();
			ctx.restore();
		}

		// 건설 패드
		for (const pad of defense.pads) {
			const s = P(pad.x, pad.z);
			ctx.beginPath();
			ctx.arc(s.sx, s.sy, DEFENSE.padRadius * scale, 0, Math.PI * 2);
			ctx.fillStyle = pad.occupied ? 'rgba(255,170,51,0.08)' : 'rgba(255,170,51,0.2)';
			ctx.fill();
			ctx.strokeStyle = pad.occupied ? 'rgba(255,170,51,0.35)' : '#ffaa33';
			ctx.lineWidth = 1.6;
			ctx.stroke();
			if (!pad.occupied) {
				ctx.fillStyle = '#ffcf87';
				ctx.font = `700 ${Math.max(9, 3.2 * scale)}px sans-serif`;
				ctx.textAlign = 'center';
				ctx.fillText('+25%', s.sx, s.sy + 3);
			}
		}

		// 선택 타워 사거리
		if (selectedTurret) {
			const s = P(selectedTurret.x, selectedTurret.z);
			ctx.beginPath();
			ctx.arc(s.sx, s.sy, selectedTurret.range * scale, 0, Math.PI * 2);
			ctx.fillStyle = 'rgba(255, 211, 77, 0.07)';
			ctx.fill();
			ctx.strokeStyle = 'rgba(255, 211, 77, 0.65)';
			ctx.lineWidth = 1.4;
			ctx.stroke();
		}

		// 벽 — 인게임 벽 메쉬 스프라이트를 세그먼트 방향으로 회전해 그린다
		for (const w of defense.walls) {
			const a = P(w.ax, w.az);
			const b = P(w.bx, w.bz);
			const isSel = selected?.type === 'wall' && selected.id === w.id;
			const mid0 = P((w.ax + w.bx) / 2, (w.az + w.bz) / 2);
			const segLen = Math.hypot(b.sx - a.sx, b.sy - a.sy);
			if (isSel) {
				ctx.lineCap = 'round';
				ctx.strokeStyle = '#ffd34d';
				ctx.lineWidth = Math.max(10, 2.2 * scale);
				ctx.beginPath();
				ctx.moveTo(a.sx, a.sy);
				ctx.lineTo(b.sx, b.sy);
				ctx.stroke();
				ctx.lineCap = 'butt';
			}
			const wallImg = spriteImage(wallSpriteUrl(w.level));
			if (wallImg) {
				ctx.save();
				ctx.translate(mid0.sx, mid0.sy);
				ctx.rotate(Math.atan2(b.sy - a.sy, b.sx - a.sx));
				const h = Math.max(16, segLen * 0.62);
				if (w.hpRatio < 0.45) ctx.globalAlpha = 0.82;
				ctx.drawImage(wallImg, -segLen / 2, -h / 2, segLen, h);
				ctx.globalAlpha = 1;
				ctx.restore();
			} else {
				ctx.lineCap = 'round';
				ctx.strokeStyle = w.hpRatio < 0.45 ? '#c0503c' : '#7fa8c9';
				ctx.lineWidth = Math.max(4, (0.8 + w.level * 0.35) * scale);
				ctx.beginPath();
				ctx.moveTo(a.sx, a.sy);
				ctx.lineTo(b.sx, b.sy);
				ctx.stroke();
				ctx.lineCap = 'butt';
			}
			// 레벨 핍
			const mid = P((w.ax + w.bx) / 2, (w.az + w.bz) / 2);
			ctx.fillStyle = '#fff';
			for (let i = 0; i < w.level; i++) {
				ctx.beginPath();
				ctx.arc(mid.sx + (i - (w.level - 1) / 2) * 7, mid.sy - 8, 2.2, 0, Math.PI * 2);
				ctx.fill();
			}
			if (w.hpRatio < 0.999) {
				ctx.fillStyle = 'rgba(0,0,0,0.55)';
				ctx.fillRect(mid.sx - 14, mid.sy + 5, 28, 4);
				ctx.fillStyle = w.hpRatio < 0.45 ? '#ff6655' : '#7dd87d';
				ctx.fillRect(mid.sx - 14, mid.sy + 5, 28 * w.hpRatio, 4);
			}
		}
		ctx.lineCap = 'butt';

		// 완전 봉쇄 시 적이 부술 벽 강조 (빨간 글로우)
		for (const path of defense.paths) {
			if (!path.breakthrough) continue;
			const a = P(path.breakthrough.ax, path.breakthrough.az);
			const b = P(path.breakthrough.bx, path.breakthrough.bz);
			ctx.lineCap = 'round';
			ctx.strokeStyle = 'rgba(255, 60, 60, 0.45)';
			ctx.lineWidth = Math.max(11, 2.6 * scale);
			ctx.beginPath();
			ctx.moveTo(a.sx, a.sy);
			ctx.lineTo(b.sx, b.sy);
			ctx.stroke();
			ctx.strokeStyle = '#ff4444';
			ctx.lineWidth = 3;
			ctx.beginPath();
			ctx.moveTo(a.sx, a.sy);
			ctx.lineTo(b.sx, b.sy);
			ctx.stroke();
			ctx.lineCap = 'butt';
		}

		// 타워
		for (const t of defense.turrets) {
			const s = P(t.x, t.z);
			const r = Math.max(7, 1.7 * scale);
			const isSel = selected?.type === 'turret' && selected.id === t.id;
			if (t.onPad) {
				ctx.beginPath();
				ctx.arc(s.sx, s.sy, r + 4, 0, Math.PI * 2);
				ctx.strokeStyle = '#ffaa33';
				ctx.lineWidth = 2;
				ctx.stroke();
			}
			if (isSel) {
				ctx.beginPath();
				ctx.arc(s.sx, s.sy, r + 7, 0, Math.PI * 2);
				ctx.strokeStyle = '#ffd34d';
				ctx.lineWidth = 2.6;
				ctx.stroke();
			}
			// 인게임 타워 메쉬 스프라이트 (종류/레벨/진화 반영)
			const turretImg = spriteImage(turretSpriteUrl(t.kind, t.level, t.evolved));
			if (turretImg) {
				const size = Math.max(34, 5.6 * scale);
				ctx.drawImage(turretImg, s.sx - size / 2, s.sy - size / 2, size, size);
			} else {
				ctx.beginPath();
				ctx.arc(s.sx, s.sy, r, 0, Math.PI * 2);
				ctx.fillStyle = TURRET_COLORS[t.kind];
				ctx.fill();
				ctx.strokeStyle = 'rgba(0,0,0,0.6)';
				ctx.lineWidth = 1.6;
				ctx.stroke();
			}
			ctx.fillStyle = '#fff';
			for (let i = 0; i < t.level; i++) {
				ctx.beginPath();
				ctx.arc(s.sx + (i - (t.level - 1) / 2) * 7, s.sy - r - 5, 2.2, 0, Math.PI * 2);
				ctx.fill();
			}
		}

		// 코어
		{
			const s = center;
			const r = DEFENSE.coreRadius * scale;
			const isSel = selected?.type === 'core';
			ctx.beginPath();
			ctx.arc(s.sx, s.sy, r + 5, 0, Math.PI * 2);
			ctx.fillStyle = 'rgba(0, 213, 255, 0.16)';
			ctx.fill();
			ctx.beginPath();
			ctx.arc(s.sx, s.sy, r, 0, Math.PI * 2);
			ctx.fillStyle = '#0e5a73';
			ctx.fill();
			ctx.strokeStyle = isSel ? '#ffd34d' : '#00d5ff';
			ctx.lineWidth = isSel ? 3.4 : 2.4;
			ctx.stroke();
			ctx.beginPath();
			ctx.arc(s.sx, s.sy, r * 0.42, 0, Math.PI * 2);
			ctx.fillStyle = '#66eaff';
			ctx.fill();
			// HP 아크
			ctx.beginPath();
			ctx.arc(
				s.sx,
				s.sy,
				r + 9,
				-Math.PI / 2,
				-Math.PI / 2 + (defense.coreHp / defense.coreMaxHp) * Math.PI * 2
			);
			ctx.strokeStyle = defense.coreHp / defense.coreMaxHp < 0.3 ? '#ff6655' : '#7dd87d';
			ctx.lineWidth = 3.4;
			ctx.stroke();
			// 코어 라벨 + HP
			ctx.font = '800 12px sans-serif';
			ctx.textAlign = 'center';
			const coreLabel = `${tr($locale, 'defense.core')} ${defense.coreHp}/${defense.coreMaxHp}`;
			const cw = ctx.measureText(coreLabel).width + 14;
			ctx.fillStyle = 'rgba(4, 16, 28, 0.85)';
			ctx.beginPath();
			ctx.roundRect(s.sx - cw / 2, s.sy + r + 12, cw, 20, 6);
			ctx.fill();
			ctx.fillStyle = '#bff1ff';
			ctx.fillText(coreLabel, s.sx, s.sy + r + 26);
		}

		// 메카 위치
		{
			const s = P(defense.player.x, defense.player.z);
			ctx.beginPath();
			ctx.arc(s.sx, s.sy, 5, 0, Math.PI * 2);
			ctx.fillStyle = '#ffffff';
			ctx.fill();
			ctx.strokeStyle = '#223';
			ctx.lineWidth = 1.6;
			ctx.stroke();
		}

		// 설치 미리보기
		if (tool !== 'select' && hover) {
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
			const ok = reason === null;
			const color = ok ? '#5dff8f' : '#ff5544';
			const s = P(snapped.x, snapped.z);
			// 스냅 셀 하이라이트
			const cellPx = DEFENSE.gridCell * scale;
			ctx.fillStyle = ok ? 'rgba(93,255,143,0.16)' : 'rgba(255,85,68,0.16)';
			ctx.fillRect(s.sx - cellPx / 2, s.sy - cellPx / 2, cellPx, cellPx);
			ctx.strokeStyle = color;
			ctx.lineWidth = 1.6;
			ctx.strokeRect(s.sx - cellPx / 2, s.sy - cellPx / 2, cellPx, cellPx);
			if (tool === 'wall') {
				const seg = defenseWallSegment(snapped.x, snapped.z, orientation);
				const a = P(seg.ax, seg.az);
				const b = P(seg.bx, seg.bz);
				const wallImg = spriteImage(wallSpriteUrl(1));
				if (wallImg) {
					const segLen = Math.hypot(b.sx - a.sx, b.sy - a.sy);
					ctx.save();
					ctx.translate(s.sx, s.sy);
					ctx.rotate(Math.atan2(b.sy - a.sy, b.sx - a.sx));
					ctx.globalAlpha = 0.85;
					const h = Math.max(16, segLen * 0.62);
					ctx.drawImage(wallImg, -segLen / 2, -h / 2, segLen, h);
					ctx.globalAlpha = 1;
					ctx.restore();
				} else {
					ctx.lineCap = 'round';
					ctx.strokeStyle = color;
					ctx.globalAlpha = 0.75;
					ctx.lineWidth = Math.max(5, 1.15 * scale);
					ctx.beginPath();
					ctx.moveTo(a.sx, a.sy);
					ctx.lineTo(b.sx, b.sy);
					ctx.stroke();
					ctx.globalAlpha = 1;
					ctx.lineCap = 'butt';
				}
			} else {
				const range =
					DEFENSE.turrets[tool].range *
					(snapped.padIndex >= 0 ? DEFENSE.padRangeBonusMult : 1);
				ctx.beginPath();
				ctx.arc(s.sx, s.sy, range * scale, 0, Math.PI * 2);
				ctx.fillStyle = ok ? 'rgba(93,255,143,0.07)' : 'rgba(255,85,68,0.07)';
				ctx.fill();
				ctx.strokeStyle = color;
				ctx.lineWidth = 1.4;
				ctx.stroke();
				const ghostImg = spriteImage(turretSpriteUrl(tool, 1, null));
				if (ghostImg) {
					const size = Math.max(34, 5.6 * scale);
					ctx.globalAlpha = 0.9;
					ctx.drawImage(ghostImg, s.sx - size / 2, s.sy - size / 2, size, size);
					ctx.globalAlpha = 1;
				} else {
					ctx.beginPath();
					ctx.arc(s.sx, s.sy, Math.max(7, 1.7 * scale), 0, Math.PI * 2);
					ctx.fillStyle = TURRET_COLORS[tool];
					ctx.globalAlpha = 0.8;
					ctx.fill();
					ctx.globalAlpha = 1;
				}
				ctx.beginPath();
				ctx.arc(s.sx, s.sy, Math.max(9, 2 * scale), 0, Math.PI * 2);
				ctx.strokeStyle = color;
				ctx.lineWidth = 2;
				ctx.stroke();
			}
			// 손가락에 가려지지 않게 비용/불가 이유를 미리보기 위쪽에 표시
			const reasonKey = reason
				? 'defense.fb' +
					reason
						.split('-')
						.map((w) => w[0].toUpperCase() + w.slice(1))
						.join('')
				: '';
			const label = ok
				? `●${defenseBuildCost(tool)}${snapped.padIndex >= 0 ? ' · ' + tr($locale, 'defense.padBonus') : ''}`
				: tr($locale, reasonKey);
			ctx.font = '800 12px sans-serif';
			ctx.textAlign = 'center';
			const tw = ctx.measureText(label).width + 16;
			const lx = Math.max(tw / 2 + 4, Math.min(viewW - paletteW() - tw / 2 - 4, s.sx));
			const ly = Math.max(70, s.sy - Math.max(30, 3.4 * scale));
			ctx.fillStyle = 'rgba(4, 12, 22, 0.88)';
			ctx.beginPath();
			ctx.roundRect(lx - tw / 2, ly - 12, tw, 22, 7);
			ctx.fill();
			ctx.strokeStyle = color;
			ctx.lineWidth = 1.4;
			ctx.stroke();
			ctx.fillStyle = ok ? '#c9ffd8' : '#ffb3a8';
			ctx.fillText(label, lx, ly + 3);
		}
	}

	$effect(() => {
		// 상태/선택/호버/크기 변화 시 다시 그린다
		void defense;
		void tool;
		void orientation;
		void selected;
		void hover;
		void viewW;
		void viewH;
		void zoom;
		void panX;
		void panY;
		void spriteTick;
		draw();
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
			if (e.code === 'Digit1') tool = 'select';
			else if (e.code === 'Digit2') tool = 'ground';
			else if (e.code === 'Digit3') tool = 'antiair';
			else if (e.code === 'Digit4') tool = 'hybrid';
			else if (e.code === 'Digit5') tool = 'wall';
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

	function onPointerDown(e: PointerEvent): void {
		if (!canvas) return;
		canvas.setPointerCapture(e.pointerId);
		const w = toWorld(e);
		hover = w;
		const hit = hitTest(w.x, w.z);
		if (hit && tool === 'select') {
			selected = hit;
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

	function rotate(): void {
		orientation = orientation === 'horizontal' ? 'vertical' : 'horizontal';
	}

	function startRound(): void {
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
		onpointercancel={onPointerUp}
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
				onclick={() => (tool = item.tool)}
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
				{orientation === 'horizontal' ? '━' : '┃'}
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

	<!-- 선택 패널 -->
	{#if selectedTurret || selectedWall || selected?.type === 'core'}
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
			onclick={() => EventBus.emit('defense-view-mode', { view: 'enter' })}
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
		background: #0a1220;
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
