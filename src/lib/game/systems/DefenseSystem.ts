import * as THREE from 'three';
import {
	DEFENSE,
	defenseBuildCost,
	snapDefensePlacement,
	turretCanTarget,
	validateDefensePlacement,
	type DefenseBuildKind,
	type DefensePlacementBlocker,
	type DefenseSnapshot,
	type DefenseTurretDesc,
	type DefenseTurretKind,
	type DefenseWallDesc,
	type DefenseWallOrientation
} from '../constants/DefenseConfig';
import { DefenseTurret, DefenseWall, ReactorCore } from '../entities/DefenseStructures';
import { CoinDropManager } from '../entities/CoinDropManager';
import type { Monster } from '../entities/Monster';
import type { PlayerUpgrades } from '$lib/domain/types';
import { EventBus } from '../bridge/EventBus';

export type DefenseFeedback =
	| 'built'
	| 'repaired'
	| 'reclaimed'
	| 'insufficient'
	| 'cap'
	| 'spacing'
	| 'core-full'
	| 'too-close-core'
	| 'too-far'
	| 'waiting-only'
	| 'pad-occupied'
	| 'blocked'
	| 'upgraded'
	| 'moved'
	| 'max-level'
	| 'no-target';

type TurretFireFn = (
	origin: THREE.Vector3,
	target: Monster,
	damage: number,
	speed: number,
	kind: DefenseTurretKind,
	level: number,
	evolved: 'ground' | 'air' | null
) => void;

/**
 * 코어 디펜스 구조물·경제 시스템.
 * 설치/회수/강화/수리는 라운드 대기 상태의 2D 맵에서 좌표로 즉시 수행한다.
 * 라운드 진행(단계·스폰)은 GameEngine이 맡고, 여기는 구조물과 코인만 관리한다.
 */
export class DefenseSystem {
	readonly core: ReactorCore;
	readonly corePos = new THREE.Vector3(0, 0, 0);
	coreHp: number = DEFENSE.coreMaxHp;
	coins: number = DEFENSE.startCoins;

	private scene: THREE.Scene;
	private onTurretFire: TurretFireFn;
	private blockers: DefensePlacementBlocker[];
	private turrets: DefenseTurret[] = [];
	private walls: DefenseWall[] = [];
	private coinDrops: CoinDropManager;
	private nextStructureId = 1;
	private lastCardRangeMult = 1;
	private padMeshes: { ring: THREE.Mesh; mat: THREE.MeshBasicMaterial }[] = [];
	/** 라운드 시작 직후 잠깐 보이는 스폰 방향 가이드 (바닥 띠) */
	private spawnGuides: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial }[] = [];
	private spawnGuideT = 0;
	private _origin = new THREE.Vector3();

	constructor(scene: THREE.Scene, onTurretFire: TurretFireFn, blockers: DefensePlacementBlocker[] = []) {
		this.scene = scene;
		this.onTurretFire = onTurretFire;
		this.blockers = blockers;
		this.core = new ReactorCore(scene, this.corePos.x, this.corePos.z);
		this.coinDrops = new CoinDropManager(scene);
		// 건설 패드 표시 (바닥 링 + 옅은 원판)
		for (const pad of DEFENSE.pads) {
			const mat = new THREE.MeshBasicMaterial({
				color: 0xffaa33,
				transparent: true,
				opacity: 0.5,
				side: THREE.DoubleSide,
				depthWrite: false,
				// 정적 오버레이 링 — 지형에 가려 구간이 끊겨 보이지 않게
				depthTest: false
			});
			const ring = new THREE.Mesh(
				new THREE.RingGeometry(DEFENSE.padRadius - 0.36, DEFENSE.padRadius, 36),
				mat
			);
			ring.rotation.x = -Math.PI / 2;
			ring.position.set(pad.x, 0.07, pad.z);
			ring.renderOrder = 3;
			scene.add(ring);
			this.padMeshes.push({ ring, mat });
		}
	}

	private refreshPadVisuals(): void {
		for (let i = 0; i < DEFENSE.pads.length; i++) {
			const pad = DEFENSE.pads[i];
			const occupied = this.turrets.some(
				(t) => t.onPad && Math.hypot(t.position.x - pad.x, t.position.z - pad.z) < 0.5
			);
			this.padMeshes[i].mat.opacity = occupied ? 0.14 : 0.5;
		}
	}

	/** 타워 유효 사거리 — 타입 기본 × 강화 단계 × 진화 × 카드 */
	effectiveRange(t: DefenseTurret): number {
		return (
			DEFENSE.turrets[t.kind].range *
			DEFENSE.turretLevels[t.level - 1].rangeMult *
			(t.evolved ? DEFENSE.evolution.rangeMult : 1) *
			(t.onPad ? DEFENSE.padRangeBonusMult : 1) *
			this.lastCardRangeMult
		);
	}

	get coreDestroyed(): boolean {
		return this.coreHp <= 0;
	}

	private turretDesc(t: DefenseTurret): DefenseTurretDesc {
		return {
			id: t.id,
			kind: t.kind,
			level: t.level,
			evolved: t.evolved,
			onPad: t.onPad,
			x: t.position.x,
			z: t.position.z,
			range: this.effectiveRange(t),
			nextUpgradeCost: t.nextUpgradeCost,
			canEvolve: t.level >= DEFENSE.turretLevels.length && !t.evolved,
			refund: this.refundFor(t)
		};
	}

	private wallDesc(w: DefenseWall): DefenseWallDesc {
		return {
			id: w.id,
			level: w.level,
			hpRatio: w.hpRatio,
			ax: w.ax,
			az: w.az,
			bx: w.bx,
			bz: w.bz,
			nextUpgradeCost: w.nextUpgradeCost,
			refund: this.refundFor(w)
		};
	}

	/**
	 * HUD/2D 맵 상태. spawnDirs가 주어지면(대기 상태) 예상 경로까지 계산한다.
	 */
	snapshot(spawnDirs: readonly number[] | null): DefenseSnapshot {
		return {
			coins: this.coins,
			coreHp: Math.ceil(this.coreHp),
			coreMaxHp: DEFENSE.coreMaxHp,
			turretCount: this.turrets.length,
			maxTurrets: DEFENSE.maxTurrets,
			wallCount: this.walls.length,
			maxWalls: DEFENSE.maxWalls,
			turrets: this.turrets.map((t) => this.turretDesc(t)),
			walls: this.walls.map((w) => this.wallDesc(w)),
			blockers: this.blockers,
			turretRangeMult: this.lastCardRangeMult,
			pads: DEFENSE.pads.map((pad) => ({
				x: pad.x,
				z: pad.z,
				occupied: this.turrets.some(
					(t) => t.onPad && Math.hypot(t.position.x - pad.x, t.position.z - pad.z) < 0.5
				)
			})),
			paths: spawnDirs ? this.expectedPaths(spawnDirs) : []
		};
	}

	/** 미니맵용 구조물 위치 */
	structurePositions(): {
		turrets: { x: number; z: number; kind: string }[];
		walls: { ax: number; az: number; bx: number; bz: number }[];
		pads: { x: number; z: number }[];
	} {
		return {
			turrets: this.turrets.map((t) => ({ x: t.position.x, z: t.position.z, kind: t.kind })),
			walls: this.walls.map((w) => ({ ax: w.ax, az: w.az, bx: w.bx, bz: w.bz })),
			pads: DEFENSE.pads.map((p) => ({ x: p.x, z: p.z }))
		};
	}

	/**
	 * 스폰 방향별 예상 진입 경로 — 코어 거리장 기울기를 따라간다.
	 * 완전히 봉쇄됐으면 blocked=true이고 경로는 최단 돌파 벽 앞까지만 그린다.
	 */
	private expectedPaths(spawnDirs: readonly number[]): DefenseSnapshot['paths'] {
		const field = this.ensureFields(this.corePos, true);
		const n = this.gridN;
		return spawnDirs.map((dir) => {
			let x = Math.cos(dir) * DEFENSE.spawnRingRadius;
			let z = Math.sin(dir) * DEFENSE.spawnRingRadius;
			const points = [{ x, z }];
			let ix = this.cellOf(x);
			let iz = this.cellOf(z);
			let cur = this.fieldDistAt(field, x, z);
			if (cur < 0) {
				// 완전 봉쇄: 실제 적과 같은 기준(스폰→벽 + 벽→코어 최소)으로
				// 돌파 대상 벽을 골라 그 벽까지 선을 잇는다.
				let bestWall: DefenseWall | null = null;
				let bestScore = Infinity;
				let bcx = 0;
				let bcz = 0;
				for (const w of this.walls) {
					const r = w.segmentDistSq(x, z);
					const toWall = Math.sqrt(r.distSq);
					let wallToCore = Infinity;
					for (let t = 0; t <= 4; t++) {
						const sx = w.ax + ((w.bx - w.ax) * t) / 4;
						const sz = w.az + ((w.bz - w.az) * t) / 4;
						for (const [ox, oz] of [
							[0, 0],
							[DEFENSE.pathGrid.cellSize, 0],
							[-DEFENSE.pathGrid.cellSize, 0],
							[0, DEFENSE.pathGrid.cellSize],
							[0, -DEFENSE.pathGrid.cellSize]
						]) {
							const d = this.fieldDistAt(field, sx + ox, sz + oz);
							if (d >= 0) {
								wallToCore = Math.min(wallToCore, d * DEFENSE.pathGrid.cellSize);
							}
						}
					}
					if (!Number.isFinite(wallToCore)) {
						wallToCore =
							Math.hypot(w.position.x, w.position.z) + DEFENSE.pathGrid.halfExtent;
					}
					const score = toWall + wallToCore;
					if (score < bestScore) {
						bestScore = score;
						bestWall = w;
						bcx = r.cx;
						bcz = r.cz;
					}
				}
				if (bestWall) {
					points.push({ x: bcx, z: bcz });
					return {
						points,
						blocked: true,
						breakthrough: {
							ax: bestWall.ax,
							az: bestWall.az,
							bx: bestWall.bx,
							bz: bestWall.bz
						}
					};
				}
				points.push({ x: 0, z: 0 });
				return { points, blocked: true, breakthrough: null };
			}
			let guard = 0;
			while (cur > 0 && guard++ < 4000) {
				let bestIx = ix;
				let bestIz = iz;
				let bestD = cur;
				for (let dz = -1; dz <= 1; dz++) {
					for (let dx = -1; dx <= 1; dx++) {
						if (dx === 0 && dz === 0) continue;
						const nx = ix + dx;
						const nz = iz + dz;
						if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
						const nd = field[nz * n + nx];
						if (nd >= 0 && nd < bestD) {
							bestD = nd;
							bestIx = nx;
							bestIz = nz;
						}
					}
				}
				if (bestIx === ix && bestIz === iz) break;
				ix = bestIx;
				iz = bestIz;
				cur = bestD;
				// 방향이 꺾이는 지점만 남겨 폴리라인을 가볍게
				const cx = this.cellCenter(ix);
				const cz = this.cellCenter(iz);
				const last = points[points.length - 1];
				if (Math.hypot(cx - last.x, cz - last.z) >= DEFENSE.pathGrid.cellSize * 3) {
					points.push({ x: cx, z: cz });
				}
			}
			points.push({ x: 0, z: 0 });
			return { points, blocked: false, breakthrough: null };
		});
	}

	private feedback(kind: DefenseFeedback): void {
		EventBus.emit('defense-feedback', { kind });
	}

	// ── 경제 ──────────────────────────────────────────────────────────────────

	/** 난이도 코인 보상 배율 (엔진이 설정) */
	coinMult = 1;

	/** 처치 코인 드롭. 풀이 가득 차면 즉시 지급. */
	dropCoinsForKill(m: Monster): void {
		const baseValue = m.config.isBoss
			? DEFENSE.coinPerBossKill
			: DEFENSE.coinPerKill + (m.config.scale >= 1.7 ? DEFENSE.coinPerKillScaleBonus : 0);
		// 소액 코인은 확률적 반올림으로 배율을 왜곡 없이 적용한다 (2코인 x 0.85 등)
		const scaled = baseValue * this.coinMult;
		const value = Math.max(
			1,
			Math.floor(scaled) + (Math.random() < scaled - Math.floor(scaled) ? 1 : 0)
		);
		const drops = m.config.isBoss ? 6 : 1;
		const base = Math.floor(value / drops);
		const remainder = value - base * drops;
		for (let i = 0; i < drops; i++) {
			const per = base + (i < remainder ? 1 : 0);
			const ox = (Math.random() - 0.5) * 3;
			const oz = (Math.random() - 0.5) * 3;
			if (!this.coinDrops.spawn(m.group.position.x + ox, m.group.position.z + oz, per)) {
				this.coins += per;
			}
		}
	}

	addCoins(amount: number): void {
		this.coins += amount;
	}

	updateCoinDrops(
		dt: number,
		playerPos: THREE.Vector3,
		collectRange: number,
		magnetRange: number
	): boolean {
		let changed = false;
		this.coinDrops.update(dt, playerPos, collectRange, magnetRange, (v) => {
			this.coins += v;
			changed = true;
		});
		return changed;
	}

	// ── 건설 / 수리 / 회수 (대기 상태 2D 맵 전용 — 호출 측에서 단계 보장) ──────

	/**
	 * 2D 맵에서 탭한 공간에 즉시 설치한다. 좌표는 격자/패드로 스냅된다.
	 * @returns 성공 여부
	 */
	tryBuildAt(
		kind: DefenseBuildKind,
		x: number,
		z: number,
		orientation: DefenseWallOrientation,
		groundYAt: (x: number, z: number) => number
	): boolean {
		const snapped = snapDefensePlacement(kind, x, z, orientation);
		const reason = validateDefensePlacement(
			kind,
			snapped.x,
			snapped.z,
			orientation,
			this.turrets.map((t) => this.turretDesc(t)),
			this.walls.map((w) => this.wallDesc(w)),
			this.coins,
			{ blockers: this.blockers }
		);
		if (reason) {
			this.feedback(reason);
			return false;
		}
		if (kind === 'wall') {
			const wall = new DefenseWall(
				this.scene,
				snapped.x,
				groundYAt(snapped.x, snapped.z),
				snapped.z,
				orientation
			);
			wall.id = this.nextStructureId++;
			this.walls.push(wall);
			this.invalidatePaths();
		} else {
			const turret = new DefenseTurret(
				this.scene,
				kind,
				snapped.x,
				groundYAt(snapped.x, snapped.z),
				snapped.z
			);
			turret.id = this.nextStructureId++;
			if (snapped.padIndex >= 0) {
				turret.onPad = true;
				turret.buildVisual();
				this.refreshPadVisuals();
			}
			this.turrets.push(turret);
		}
		this.coins -= defenseBuildCost(kind);
		this.feedback('built');
		return true;
	}

	/** 코어 수리 — 대기 상태 2D 맵에서 코어 선택 후 */
	tryRepair(): boolean {
		if (this.coreHp >= DEFENSE.coreMaxHp) {
			this.feedback('core-full');
			return false;
		}
		if (this.coins < DEFENSE.coreRepairCost) {
			this.feedback('insufficient');
			return false;
		}
		this.coins -= DEFENSE.coreRepairCost;
		this.coreHp = Math.min(DEFENSE.coreMaxHp, this.coreHp + DEFENSE.coreRepairAmount);
		this.feedback('repaired');
		return true;
	}

	private refundFor(target: DefenseTurret | DefenseWall): number {
		const hpRatio = target instanceof DefenseWall ? target.hpRatio : 1;
		return Math.floor(target.investedCoins * DEFENSE.reclaimRefundRatio * hpRatio);
	}

	private findById(id: number): DefenseTurret | DefenseWall | null {
		return (
			this.turrets.find((t) => t.id === id) ?? this.walls.find((w) => w.id === id) ?? null
		);
	}

	/** 2D 맵에서 선택한 구조물 회수 */
	tryReclaimById(id: number): boolean {
		const target = this.findById(id);
		if (!target) {
			this.feedback('no-target');
			return false;
		}
		this.coins += this.refundFor(target);
		if (target instanceof DefenseWall) {
			this.walls = this.walls.filter((w) => w !== target);
			this.invalidatePaths();
		} else {
			this.turrets = this.turrets.filter((t) => t !== target);
			this.refreshPadVisuals();
		}
		target.dispose(this.scene);
		this.feedback('reclaimed');
		return true;
	}

	/** 2D 맵에서 선택한 벽/타워 강화 */
	tryUpgradeById(id: number): boolean {
		const target = this.findById(id);
		if (!target) {
			this.feedback('no-target');
			return false;
		}
		const cost = target.nextUpgradeCost;
		if (cost === null) {
			this.feedback('max-level');
			return false;
		}
		if (this.coins < cost) {
			this.feedback('insufficient');
			return false;
		}
		this.coins -= cost;
		target.upgrade();
		this.feedback('upgraded');
		return true;
	}

	/** Lv3 타워 진화 — 지상/공중 모드 선택으로 타입 전환 */
	tryEvolveById(id: number, mode: 'ground' | 'air'): boolean {
		const target = this.findById(id);
		if (!(target instanceof DefenseTurret) || target.evolved) {
			this.feedback('no-target');
			return false;
		}
		if (target.level < DEFENSE.turretLevels.length) {
			this.feedback('max-level');
			return false;
		}
		if (this.coins < DEFENSE.evolution.cost) {
			this.feedback('insufficient');
			return false;
		}
		this.coins -= DEFENSE.evolution.cost;
		target.evolve(mode);
		this.feedback('upgraded');
		return true;
	}


	/**
	 * 설치된 벽/타워 이동 — 대기 상태 재배치는 무료.
	 * 레벨·체력·진화·투자액은 유지되고, 패드 보너스는 새 위치 기준으로 재계산된다.
	 */
	tryMoveById(
		id: number,
		x: number,
		z: number,
		orientation: DefenseWallOrientation,
		groundYAt: (x: number, z: number) => number
	): boolean {
		const target = this.findById(id);
		if (!target) {
			this.feedback('no-target');
			return false;
		}
		const kind: DefenseBuildKind =
			target instanceof DefenseWall ? 'wall' : target.kind;
		const snapped = snapDefensePlacement(kind, x, z, orientation);
		const reason = validateDefensePlacement(
			kind,
			snapped.x,
			snapped.z,
			orientation,
			this.turrets.map((t) => this.turretDesc(t)),
			this.walls.map((w) => this.wallDesc(w)),
			this.coins,
			{ ignoreId: id, free: true, blockers: this.blockers }
		);
		if (reason) {
			this.feedback(reason);
			return false;
		}
		if (target instanceof DefenseWall) {
			target.moveTo(snapped.x, groundYAt(snapped.x, snapped.z), snapped.z, orientation);
			this.invalidatePaths();
		} else {
			target.moveTo(
				snapped.x,
				groundYAt(snapped.x, snapped.z),
				snapped.z,
				snapped.padIndex >= 0
			);
			this.refreshPadVisuals();
		}
		this.feedback('moved');
		return true;
	}


	// ── 탑다운 설치 모드 가이드 (실제 3D 씬 위에 표시) ─────────────────────────
	// 경로선/스폰 마커/격자/선택 하이라이트를 바닥보다 살짝 띄운 리본·링으로 그린다.
	private guideGroup = new THREE.Group();
	private guideSignature = '';
	private guideSelection: { type: 'turret' | 'wall' | 'core'; id: number } | null = null;
	private ghostGroup = new THREE.Group();
	private ghost: DefenseTurret | DefenseWall | null = null;
	private ghostKey = '';
	private ghostMats: THREE.MeshStandardMaterial[] = [];
	private ghostRing: THREE.Mesh | null = null;
	private ghostCell: THREE.Mesh | null = null;
	/**
	 * 선택 타워 공격범위 원 — 가이드 그룹과 분리된 영구 정적 링 하나만 쓴다.
	 * 가이드 재구성(250ms 상태 emit 등)에 휘말려 링이 재생성/토글되지 않게 하고,
	 * 애니메이션 없이 선택·위치·사거리가 바뀔 때만 한 번 갱신한다.
	 */
	private selectedRangeRing: THREE.Mesh | null = null;
	private selectedRangeKey = '';
	private ghostRingKey = '';
	/**
	 * 전체 터렛 공격범위 표시 토글 (설치 모드 전용, 기본 꺼짐).
	 * 터렛별 정적 링 풀을 재사용하고, 터렛 구성/위치/사거리/선택이 바뀔 때만
	 * 한 번 동기화한다. 애니메이션·펄스 없음.
	 */
	private showAllRanges = false;
	private allRangeRings = new Map<number, THREE.Mesh>();
	private allRangeKey = '';
	/** 경로를 따라 스폰→코어로 반복해 흐르는 레이저 펄스 */
	private guidePulses: {
		group: THREE.Group;
		points: { x: number; z: number }[];
		cum: number[];
		total: number;
		speed: number;
		phase: number;
	}[] = [];
	private guideTime = 0;
	private spawnPulses: typeof this.guidePulses = [];

	private flatMat(color: number, opacity: number, additive = false): THREE.MeshBasicMaterial {
		return new THREE.MeshBasicMaterial({
			color,
			transparent: true,
			opacity,
			side: THREE.DoubleSide,
			depthWrite: false,
			blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending
		});
	}

	/** 폴리라인을 바닥에 눕힌 리본(굵은 선)으로 */
	private ribbon(
		points: { x: number; z: number }[],
		width: number,
		y: number,
		color: number,
		opacity: number,
		additive = false
	): THREE.Mesh | null {
		if (points.length < 2) return null;
		const pos: number[] = [];
		const idx: number[] = [];
		for (let i = 0; i < points.length; i++) {
			const p = points[i];
			const prev = points[Math.max(0, i - 1)];
			const next = points[Math.min(points.length - 1, i + 1)];
			let dx = next.x - prev.x;
			let dz = next.z - prev.z;
			const len = Math.hypot(dx, dz) || 1;
			dx /= len;
			dz /= len;
			const nx = -dz * (width / 2);
			const nz = dx * (width / 2);
			pos.push(p.x + nx, y, p.z + nz, p.x - nx, y, p.z - nz);
			if (i > 0) {
				const a = (i - 1) * 2;
				idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
			}
		}
		const geo = new THREE.BufferGeometry();
		geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
		geo.setIndex(idx);
		const mesh = new THREE.Mesh(geo, this.flatMat(color, opacity, additive));
		mesh.renderOrder = 6;
		return mesh;
	}

	private flatRing(
		x: number,
		z: number,
		inner: number,
		outer: number,
		y: number,
		color: number,
		opacity: number
	): THREE.Mesh {
		const mesh = new THREE.Mesh(
			new THREE.RingGeometry(inner, outer, 48),
			this.flatMat(color, opacity)
		);
		// 가이드 링은 오버레이라 지형/건물에 가려 구간이 끊겨 보이지 않게
		// 깊이 검사를 끈다 (끊긴 구간이 깜빡임처럼 보이는 것 방지).
		(mesh.material as THREE.MeshBasicMaterial).depthTest = false;
		mesh.rotation.x = -Math.PI / 2;
		mesh.position.set(x, y, z);
		mesh.renderOrder = 6;
		return mesh;
	}

	private flatTriangle(
		x: number,
		z: number,
		angle: number,
		size: number,
		y: number,
		color: number,
		opacity: number
	): THREE.Mesh {
		const geo = new THREE.BufferGeometry();
		geo.setAttribute(
			'position',
			new THREE.Float32BufferAttribute(
				[size, 0, 0, -size * 0.7, 0, -size * 0.7, -size * 0.7, 0, size * 0.7],
				3
			)
		);
		geo.setIndex([0, 1, 2]);
		const mesh = new THREE.Mesh(geo, this.flatMat(color, opacity));
		mesh.position.set(x, y, z);
		mesh.rotation.y = -angle;
		mesh.renderOrder = 7;
		return mesh;
	}

	/** 애니메이션 없는 정적 사거리 원 하나를 만든다 (깊이 검사 없음) */
	private makeStaticRangeRing(color: number, opacity = 1): THREE.Mesh {
		const mesh = new THREE.Mesh(
			new THREE.RingGeometry(0.985, 1, 96),
			new THREE.MeshBasicMaterial({
				color,
				transparent: opacity < 1,
				opacity,
				side: THREE.DoubleSide,
				depthTest: false,
				depthWrite: false
			})
		);
		mesh.rotation.x = -Math.PI / 2;
		mesh.renderOrder = 9;
		mesh.visible = false;
		return mesh;
	}

	/** 선택 타워 사거리 원을 정적으로 표시/숨긴다. 값이 같으면 아무것도 건드리지 않는다. */
	private syncSelectedRangeRing(): void {
		if (!this.selectedRangeRing) {
			this.selectedRangeRing = this.makeStaticRangeRing(0xffd34d);
			this.scene.add(this.selectedRangeRing);
		}
		const sel = this.guideSelection;
		const t = sel?.type === 'turret' ? this.turrets.find((x) => x.id === sel.id) : undefined;
		if (!t) {
			if (this.selectedRangeKey !== '') {
				this.selectedRangeKey = '';
				this.selectedRangeRing.visible = false;
			}
			return;
		}
		const range = this.effectiveRange(t);
		const key = `${t.id}/${t.position.x}/${t.position.z}/${range}`;
		if (key === this.selectedRangeKey) return;
		this.selectedRangeKey = key;
		this.selectedRangeRing.scale.setScalar(range);
		this.selectedRangeRing.position.set(t.position.x, 0.12, t.position.z);
		this.selectedRangeRing.visible = true;
	}

	/** 전체 터렛 공격범위 표시 토글. 상태는 설치 모드를 오가도 유지된다. */
	setShowAllRanges(show: boolean): void {
		this.showAllRanges = show;
		this.syncAllRangeRings();
	}

	/**
	 * 배치된 모든 터렛의 공격범위 원을 정적으로 표시/숨긴다.
	 * 타입 색상·반투명 라인으로 그리고, 선택 터렛은 더 밝은 선택 링이
	 * 대신 그리므로 전체 링에서는 제외해 겹쳐 두껍게 보이지 않게 한다.
	 * 패드 보너스가 적용된 실제 사거리(effectiveRange)로 그린다.
	 * 구성 키가 같으면 아무것도 건드리지 않아 250ms 상태 emit에도 깜빡이지 않는다.
	 */
	private syncAllRangeRings(): void {
		if (!this.showAllRanges) {
			if (this.allRangeKey !== '') {
				this.allRangeKey = '';
				for (const ring of this.allRangeRings.values()) ring.visible = false;
			}
			return;
		}
		const sel = this.guideSelection;
		const selectedId = sel?.type === 'turret' ? sel.id : -1;
		const key = JSON.stringify([
			selectedId,
			this.turrets.map((t) => [t.id, t.kind, t.position.x, t.position.z, this.effectiveRange(t)])
		]);
		if (key === this.allRangeKey) return;
		this.allRangeKey = key;
		const alive = new Set(this.turrets.map((t) => t.id));
		for (const [id, ring] of [...this.allRangeRings]) {
			if (alive.has(id)) continue;
			this.scene.remove(ring);
			ring.geometry.dispose();
			(ring.material as THREE.Material).dispose();
			this.allRangeRings.delete(id);
		}
		for (const t of this.turrets) {
			let ring = this.allRangeRings.get(t.id);
			if (!ring) {
				ring = this.makeStaticRangeRing(DEFENSE.turrets[t.kind].color, 0.6);
				// 선택 링(renderOrder 9)보다 아래, 가이드보다 위
				ring.renderOrder = 8;
				this.scene.add(ring);
				this.allRangeRings.set(t.id, ring);
			}
			// 진화로 타입이 바뀌면 색상도 따라간다
			(ring.material as THREE.MeshBasicMaterial).color.setHex(DEFENSE.turrets[t.kind].color);
			ring.scale.setScalar(this.effectiveRange(t));
			ring.position.set(t.position.x, 0.1, t.position.z);
			ring.visible = t.id !== selectedId;
		}
	}

	setGuideSelection(sel: { type: 'turret' | 'wall' | 'core'; id: number } | null): void {
		// 같은 선택이 다시 들어오면 가이드를 다시 만들지 않는다.
		// (재구성 때마다 경로 펄스가 처음부터 다시 시작해 잔상처럼 보이는 것 방지)
		if (
			this.guideSelection?.type === sel?.type &&
			this.guideSelection?.id === sel?.id
		) {
			return;
		}
		this.guideSelection = sel;
		this.guideSignature = ''; // 다음 refresh에서 다시 그림
	}

	hideGuides(): void {
		this.guideGroup.visible = false;
		this.ghostGroup.visible = false;
		if (this.ghost) this.ghost.group.visible = false;
		if (this.selectedRangeRing) this.selectedRangeRing.visible = false;
		this.selectedRangeKey = '';
		// 전체 범위 링도 설치 모드 밖(진입/라운드)에서는 숨긴다.
		// 토글 상태 자체는 유지되어 설치 모드로 돌아오면 다시 그려진다.
		for (const ring of this.allRangeRings.values()) ring.visible = false;
		this.allRangeKey = '';
	}

	/**
	 * 탑다운 설치 모드 가이드 갱신. 구조물/경로/선택이 바뀔 때만 다시 만든다.
	 */
	refreshGuides(spawnDirs: readonly number[], flyingCount: number): void {
		if (!this.guideGroup.parent) this.scene.add(this.guideGroup);
		if (!this.ghostGroup.parent) this.scene.add(this.ghostGroup);
		this.guideGroup.visible = true;
		// ghostGroup 표시는 setGhost만 소유한다. 여기서 visible=true로 되돌리면
		// 250ms 상태 emit마다 숨긴 고스트 사거리 링이 다시 나타나 껌뻑인다.
		this.syncSelectedRangeRing();
		this.syncAllRangeRings();
		const paths = this.expectedPaths(spawnDirs);
		const sig = JSON.stringify([
			spawnDirs.map((d) => d.toFixed(3)),
			flyingCount,
			this.turrets.map((t) => [t.id, t.position.x, t.position.z, t.onPad, t.level, t.evolved]),
			this.walls.map((w) => [w.id, w.ax, w.az, w.bx, w.bz]),
			this.guideSelection,
			paths.map((p) => [p.blocked, p.points.length])
		]);
		if (sig === this.guideSignature) return;
		this.guideSignature = sig;
		this.guidePulses = [];
		for (const child of [...this.guideGroup.children]) {
			this.guideGroup.remove(child);
			child.traverse((obj) => {
				const mesh = obj as THREE.Mesh;
				if (mesh.isMesh) {
					mesh.geometry?.dispose();
					(mesh.material as THREE.Material)?.dispose();
				}
			});
		}
		const add = (m: THREE.Object3D | null) => {
			if (m) this.guideGroup.add(m);
		};

		// 격자 (6유닛 간격)
		{
			const pts: number[] = [];
			for (let v = -90; v <= 90; v += 6) {
				pts.push(v, 0.05, -90, v, 0.05, 90, -90, 0.05, v, 90, 0.05, v);
			}
			const geo = new THREE.BufferGeometry();
			geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
			const lines = new THREE.LineSegments(
				geo,
				new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.09 })
			);
			lines.renderOrder = 4;
			add(lines);
		}
		// 건설 가능 반경 / 스폰 링
		add(this.flatRing(0, 0, DEFENSE.maxBuildRadius - 0.32, DEFENSE.maxBuildRadius, 0.08, 0x78dcff, 0.45));
		add(this.flatRing(0, 0, DEFENSE.spawnRingRadius - 0.32, DEFENSE.spawnRingRadius, 0.08, 0xff5a5a, 0.4));

		// 비행 적 경로: 벽 무시 직선 레이저 (보라) + 펄스
		if (flyingCount > 0) {
			for (const dir of spawnDirs) {
				const sx = Math.cos(dir) * DEFENSE.spawnRingRadius;
				const sz = Math.sin(dir) * DEFENSE.spawnRingRadius;
				const pts = [
					{ x: sx, z: sz },
					{ x: 0, z: 0 }
				];
				add(this.ribbon(pts, 1.3, 0.12, 0xaa55ff, 0.22, true));
				add(this.ribbon(pts, 0.42, 0.15, 0xe2b0ff, 0.85, true));
				this.addGuidePulse(pts, 0xcc82ff, 30, 2);
			}
		}

		// 지상 적 경로: 벽 우회 실제 경로 레이저 (노랑) / 봉쇄 시 돌파 벽까지 (빨강)
		// 굵은 반투명 글로우 + 가는 밝은 코어 + 스폰→코어로 흐르는 펄스
		for (const path of paths) {
			const glow = path.blocked ? 0xff3333 : 0xffaa00;
			const core = path.blocked ? 0xff9a9a : 0xfff2b0;
			add(this.ribbon(path.points, 2.0, 0.1, glow, 0.26, true));
			add(this.ribbon(path.points, 0.6, 0.14, core, 0.95, true));
			this.addGuidePulse(path.points, path.blocked ? 0xff5555 : 0xffd34d, 30, 3);
			if (path.breakthrough) {
				const bt = path.breakthrough;
				add(
					this.ribbon(
						[
							{ x: bt.ax, z: bt.az },
							{ x: bt.bx, z: bt.bz }
						],
						2.6,
						0.17,
						0xff3c3c,
						0.45,
						true
					)
				);
				const mx = (bt.ax + bt.bx) / 2;
				const mz = (bt.az + bt.bz) / 2;
				add(this.ribbon([{ x: mx - 1.8, z: mz - 1.8 }, { x: mx + 1.8, z: mz + 1.8 }], 0.6, 0.2, 0xff4444, 1));
				add(this.ribbon([{ x: mx + 1.8, z: mz - 1.8 }, { x: mx - 1.8, z: mz + 1.8 }], 0.6, 0.2, 0xff4444, 1));
			}
		}

		// 스폰 시작점 마커
		for (const dir of spawnDirs) {
			const sx = Math.cos(dir) * DEFENSE.spawnRingRadius;
			const sz = Math.sin(dir) * DEFENSE.spawnRingRadius;
			add(this.flatRing(sx, sz, 2.5, 3.1, 0.15, 0xff5555, 0.95));
			add(this.flatTriangle(sx, sz, Math.atan2(-Math.sin(dir), -Math.cos(dir)), 2.1, 0.17, 0xff5555, 0.95));
		}

		// 선택 하이라이트 (+타워 사거리)
		const sel = this.guideSelection;
		if (sel?.type === 'core') {
			add(this.flatRing(0, 0, DEFENSE.coreRadius + 1.1, DEFENSE.coreRadius + 1.7, 0.15, 0xffd34d, 0.95));
		} else if (sel?.type === 'turret') {
			const t = this.turrets.find((x) => x.id === sel.id);
			if (t) {
				// 공격범위 원은 syncSelectedRangeRing의 영구 정적 링이 따로 그린다.
				// 가이드 재구성 때 링을 다시 만들면 깜빡임으로 보이므로 여기서는
				// 타워 발밑 선택 하이라이트만 남긴다.
				add(this.flatRing(t.position.x, t.position.z, 2.2, 2.85, 0.16, 0xffd34d, 0.95));
			}
		} else if (sel?.type === 'wall') {
			const w = this.walls.find((x) => x.id === sel.id);
			if (w) {
				add(
					this.ribbon(
						[
							{ x: w.ax, z: w.az },
							{ x: w.bx, z: w.bz }
						],
						2.4,
						0.16,
						0xffd34d,
						0.55
					)
				);
			}
		}
	}


	/** 경로를 따라 흐르는 레이저 펄스(화살촉 + 글로우) 등록 */
	private addGuidePulse(
		points: { x: number; z: number }[],
		color: number,
		speed: number,
		count: number,
		target: typeof this.guidePulses = this.guidePulses,
		parent: THREE.Object3D = this.guideGroup
	): void {
		if (points.length < 2) return;
		const cum = [0];
		for (let i = 1; i < points.length; i++) {
			cum.push(
				cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z)
			);
		}
		const total = cum[cum.length - 1];
		if (total < 4) return;
		for (let k = 0; k < count; k++) {
			const group = new THREE.Group();
			// 펄스는 화살촉만 쓴다. 원형 글로우 디스크를 함께 흘리면
			// 원형 애니메이션이 반복되는 것처럼 보여 제거했다.
			const head = this.flatTriangle(0, 0, 0, 2.3, 0, color, 0.95);
			(head.material as THREE.MeshBasicMaterial).blending = THREE.AdditiveBlending;
			group.add(head);
			group.position.y = 0.22;
			parent.add(group);
			target.push({
				group,
				points,
				cum,
				total,
				speed,
				phase: (total / count) * k
			});
		}
	}

	/** 펄스 위치만 갱신 (경로 재계산 없음). 설치 모드에서 매 프레임 호출 */
	updateGuidePulses(dt: number): void {
		this.guideTime += dt;
		const step = (pulses: typeof this.guidePulses) => {
			for (const p of pulses) {
				const dist = (this.guideTime * p.speed + p.phase) % p.total;
				let i = 1;
				while (i < p.cum.length - 1 && p.cum[i] < dist) i++;
				const segLen = Math.max(0.001, p.cum[i] - p.cum[i - 1]);
				const t = (dist - p.cum[i - 1]) / segLen;
				const a = p.points[i - 1];
				const b = p.points[i];
				p.group.position.x = a.x + (b.x - a.x) * t;
				p.group.position.z = a.z + (b.z - a.z) * t;
				p.group.rotation.y = -Math.atan2(b.z - a.z, b.x - a.x);
				// 양 끝에서 부드럽게 작아져 반복이 튀지 않게
				const fade = Math.min(1, Math.min(dist, p.total - dist) / 6 + 0.25);
				p.group.scale.setScalar(Math.max(0.3, fade));
			}
		};
		if (this.guideGroup.visible) step(this.guidePulses);
		if (this.spawnPulses.length > 0) step(this.spawnPulses);
	}

	/**
	 * 설치/이동 고스트 — 실제 구조물 메쉬 반투명 + 사거리 링 + 스냅 셀.
	 * payload가 null이면 숨긴다.
	 */
	setGhost(
		payload: {
			kind: DefenseBuildKind;
			level: number;
			evolved: 'ground' | 'air' | null;
			x: number;
			z: number;
			orientation: DefenseWallOrientation;
			valid: boolean;
			range: number;
		} | null,
		groundYAt: (x: number, z: number) => number
	): void {
		if (!this.ghostGroup.parent) this.scene.add(this.ghostGroup);
		if (!payload) {
			if (this.ghost) this.ghost.group.visible = false;
			this.ghostGroup.visible = false;
			this.ghostRingKey = '';
			return;
		}
		this.ghostGroup.visible = true;
		const key = `${payload.kind}/${payload.level}/${payload.evolved ?? ''}`;
		if (!this.ghost || key !== this.ghostKey) {
			if (this.ghost) {
				this.ghost.dispose(this.scene);
				for (const m of this.ghostMats) m.dispose();
				this.ghostMats = [];
			}
			this.ghostKey = key;
			if (payload.kind === 'wall') {
				const wall = new DefenseWall(this.scene, payload.x, 0, payload.z, payload.orientation);
				wall.level = payload.level;
				wall.maxHp = DEFENSE.wall.levels[payload.level - 1].maxHp;
				wall.hp = wall.maxHp;
				wall.applyLevelVisual();
				this.ghost = wall;
			} else {
				const turret = new DefenseTurret(this.scene, payload.kind, payload.x, 0, payload.z);
				turret.level = payload.level;
				turret.evolved = payload.evolved;
				if (payload.evolved) {
					turret.kind = payload.evolved === 'ground' ? 'ground' : 'antiair';
				}
				turret.buildVisual();
				this.ghost = turret;
			}
			// 공유 머티리얼을 건드리지 않게 복제해 반투명화
			this.ghost.group.traverse((obj) => {
				const mesh = obj as THREE.Mesh;
				if (!mesh.isMesh) return;
				const mat = (mesh.material as THREE.MeshStandardMaterial).clone();
				mat.transparent = true;
				mat.opacity = 0.62;
				mat.depthWrite = false;
				mesh.material = mat;
				mesh.castShadow = false;
				this.ghostMats.push(mat);
			});
			this.ghost.group.renderOrder = 8;
		}
		const y = groundYAt(payload.x, payload.z);
		if (this.ghost instanceof DefenseWall) {
			this.ghost.moveTo(payload.x, y, payload.z, payload.orientation);
		} else {
			this.ghost.moveTo(payload.x, y, payload.z, this.ghost.onPad);
		}
		this.ghost.group.visible = true;
		const color = payload.valid ? 0x5dff8f : 0xff5544;
		for (const m of this.ghostMats) {
			if (m.emissive) {
				m.emissive.setHex(color);
				m.emissiveIntensity = 0.35;
			}
		}
		// 사거리 링 (타워만) — 선택 링과 같은 영구 정적 링. 애니메이션 없음.
		if (!this.ghostRing) {
			this.ghostRing = this.makeStaticRangeRing(color);
			this.ghostGroup.add(this.ghostRing);
		}
		if (!this.ghostCell) {
			const cell = DEFENSE.gridCell;
			this.ghostCell = new THREE.Mesh(
				new THREE.PlaneGeometry(cell, cell),
				this.flatMat(color, 0.18)
			);
			this.ghostCell.rotation.x = -Math.PI / 2;
			this.ghostCell.renderOrder = 5;
			this.ghostGroup.add(this.ghostCell);
		}
		const ringKey = `${payload.kind}/${payload.x}/${payload.z}/${payload.range}/${color}`;
		if (ringKey !== this.ghostRingKey) {
			this.ghostRingKey = ringKey;
			const ringMat = this.ghostRing.material as THREE.MeshBasicMaterial;
			ringMat.color.setHex(color);
			this.ghostRing.visible = payload.kind !== 'wall' && payload.range > 0;
			this.ghostRing.scale.setScalar(Math.max(0.01, payload.range));
			this.ghostRing.position.set(payload.x, 0.14, payload.z);
		}
		const cellMat = this.ghostCell.material as THREE.MeshBasicMaterial;
		cellMat.color.setHex(color);
		this.ghostCell.position.set(payload.x, 0.11, payload.z);
	}

	// ── 전투 ──────────────────────────────────────────────────────────────────

	/** @returns 코어가 파괴됐으면 true */
	damageCore(amount: number): boolean {
		if (this.coreHp <= 0) return true;
		this.coreHp = Math.max(0, this.coreHp - amount);
		return this.coreHp <= 0;
	}

	hasWallBetween(ax: number, az: number, bx: number, bz: number): boolean {
		if (this.walls.some((w) => segmentsIntersect(ax, az, bx, bz, w.ax, w.az, w.bx, w.bz))) {
			return true;
		}
		return this.pathBlockers().some((b) => segmentIntersectsRect(ax, az, bx, bz, b, 0.2));
	}

	isAttackingWall(m: Monster): boolean {
		return this.attackWall.has(m);
	}

	damageWallByProjectile(from: THREE.Vector3, to: THREE.Vector3, damage: number): 'blocked' | 'destroyed' | false {
		for (const w of [...this.walls]) {
			if (!segmentsIntersect(from.x, from.z, to.x, to.z, w.ax, w.az, w.bx, w.bz)) continue;
			const topY = w.position.y + DEFENSE.wall.height * DEFENSE.wall.levels[w.level - 1].heightMult + 0.22;
			if (Math.min(from.y, to.y) > topY) continue;
			if (w.takeDamage(damage)) {
				this.walls = this.walls.filter((x) => x !== w);
				w.dispose(this.scene);
				this.invalidatePaths();
				return 'destroyed';
			}
			return 'blocked';
		}
		return false;
	}

	/**
	 * 벽 물리 차단(겹침 해소). 우회/봉쇄 시 벽 공격은 steerWaypoint +
	 * updateWallAttacks가 맡는다. 비행 적은 벽 위를 통과한다.
	 */
	resolveWalls(monsters: Monster[]): void {
		if (this.walls.length === 0) return;
		const blockDist = DEFENSE.wall.thickness / 2 + 0.85;
		for (const m of monsters) {
			if (m.isDead() || m.config.isFlying) continue;
			const px = m.group.position.x;
			const pz = m.group.position.z;
			for (const w of this.walls) {
				const { distSq, cx, cz } = w.segmentDistSq(px, pz);
				if (distSq >= blockDist * blockDist) continue;
				let nx = px - cx;
				let nz = pz - cz;
				const d = Math.sqrt(distSq);
				if (d < 1e-4) {
					nx = px - this.corePos.x;
					nz = pz - this.corePos.z;
					const nl = Math.hypot(nx, nz) || 1;
					nx /= nl;
					nz /= nl;
				} else {
					nx /= d;
					nz /= d;
				}
				m.group.position.x = cx + nx * blockDist;
				m.group.position.z = cz + nz * blockDist;
				break;
			}
		}
	}

	// ── 경로 탐색 (격자 BFS 거리장) ──────────────────────────────────────────
	// 벽 설치/회수/파괴 시에만 재계산한다. 우회 경로가 있으면 적은 벽 끝으로
	// 돌아가고, 완전히 봉쇄됐으면(거리장 도달 불가) 벽을 공격해 부순다.

	private readonly gridN = Math.ceil(
		(DEFENSE.pathGrid.halfExtent * 2) / DEFENSE.pathGrid.cellSize
	);
	private blockedCells = new Uint8Array(this.gridN * this.gridN);
	private coreField: Int32Array | null = null;
	private playerField: Int32Array | null = null;
	private playerFieldOrigin = { x: 1e9, z: 1e9 };
	private pathsDirty = true;
	/** 봉쇄돼 벽을 공격 중인 적 → 대상 벽 */
	private attackWall = new Map<Monster, DefenseWall>();
	private _waypoint = new THREE.Vector3();

	private invalidatePaths(): void {
		this.pathsDirty = true;
		this.attackWall.clear();
	}

	private cellOf(v: number): number {
		const i = Math.floor((v + DEFENSE.pathGrid.halfExtent) / DEFENSE.pathGrid.cellSize);
		return Math.max(0, Math.min(this.gridN - 1, i));
	}

	private cellCenter(i: number): number {
		return -DEFENSE.pathGrid.halfExtent + (i + 0.5) * DEFENSE.pathGrid.cellSize;
	}

	private pathBlockers(): DefensePlacementBlocker[] {
		return this.blockers.filter((b) => b.topY > 2.9);
	}

	private computeBlocked(): void {
		this.blockedCells.fill(0);
		const blockDist = DEFENSE.pathGrid.blockDist;
		for (const w of this.walls) {
			const minIx = this.cellOf(Math.min(w.ax, w.bx) - blockDist);
			const maxIx = this.cellOf(Math.max(w.ax, w.bx) + blockDist);
			const minIz = this.cellOf(Math.min(w.az, w.bz) - blockDist);
			const maxIz = this.cellOf(Math.max(w.az, w.bz) + blockDist);
			for (let iz = minIz; iz <= maxIz; iz++) {
				for (let ix = minIx; ix <= maxIx; ix++) {
					const { distSq } = w.segmentDistSq(this.cellCenter(ix), this.cellCenter(iz));
					if (distSq < blockDist * blockDist) {
						this.blockedCells[iz * this.gridN + ix] = 1;
					}
				}
			}
		}
		for (const b of this.pathBlockers()) {
			const minIx = this.cellOf(b.minX - 0.7);
			const maxIx = this.cellOf(b.maxX + 0.7);
			const minIz = this.cellOf(b.minZ - 0.7);
			const maxIz = this.cellOf(b.maxZ + 0.7);
			for (let iz = minIz; iz <= maxIz; iz++) {
				for (let ix = minIx; ix <= maxIx; ix++) {
					this.blockedCells[iz * this.gridN + ix] = 1;
				}
			}
		}
	}

	/** 목표 셀에서 BFS 거리장. 도달 불가 셀은 -1 */
	private bfsField(targetX: number, targetZ: number): Int32Array {
		const n = this.gridN;
		const dist = new Int32Array(n * n).fill(-1);
		const queue = new Int32Array(n * n);
		let head = 0;
		let tail = 0;
		const sx = this.cellOf(targetX);
		const sz = this.cellOf(targetZ);
		dist[sz * n + sx] = 0;
		queue[tail++] = sz * n + sx;
		while (head < tail) {
			const cur = queue[head++];
			const cx = cur % n;
			const cz = (cur - cx) / n;
			const d = dist[cur] + 1;
			if (cx > 0 && dist[cur - 1] < 0 && !this.blockedCells[cur - 1]) {
				dist[cur - 1] = d;
				queue[tail++] = cur - 1;
			}
			if (cx < n - 1 && dist[cur + 1] < 0 && !this.blockedCells[cur + 1]) {
				dist[cur + 1] = d;
				queue[tail++] = cur + 1;
			}
			if (cz > 0 && dist[cur - n] < 0 && !this.blockedCells[cur - n]) {
				dist[cur - n] = d;
				queue[tail++] = cur - n;
			}
			if (cz < n - 1 && dist[cur + n] < 0 && !this.blockedCells[cur + n]) {
				dist[cur + n] = d;
				queue[tail++] = cur + n;
			}
		}
		return dist;
	}

	private ensureFields(targetPos: THREE.Vector3, isCoreTarget: boolean): Int32Array {
		if (this.pathsDirty) {
			this.computeBlocked();
			this.coreField = this.bfsField(this.corePos.x, this.corePos.z);
			this.playerField = null;
			this.pathsDirty = false;
		}
		if (isCoreTarget) return this.coreField!;
		// 헌터용 플레이어 거리장은 플레이어가 충분히 움직였을 때만 재계산
		if (
			!this.playerField ||
			Math.hypot(targetPos.x - this.playerFieldOrigin.x, targetPos.z - this.playerFieldOrigin.z) >
				DEFENSE.pathGrid.cellSize * 3
		) {
			this.playerField = this.bfsField(targetPos.x, targetPos.z);
			this.playerFieldOrigin = { x: targetPos.x, z: targetPos.z };
		}
		return this.playerField;
	}

	/** 셀 거리 (차단 셀 안이면 이웃 최소값) */
	private fieldDistAt(field: Int32Array, x: number, z: number): number {
		const n = this.gridN;
		const ix = this.cellOf(x);
		const iz = this.cellOf(z);
		const d = field[iz * n + ix];
		if (d >= 0) return d;
		let best = -1;
		for (let dz = -1; dz <= 1; dz++) {
			for (let dx = -1; dx <= 1; dx++) {
				const nx = ix + dx;
				const nz = iz + dz;
				if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
				const nd = field[nz * n + nx];
				if (nd >= 0 && (best < 0 || nd < best)) best = nd;
			}
		}
		return best;
	}

	/**
	 * 벽 우회/봉쇄 조향.
	 * - 직행 경로가 벽과 안 겹치면 목표 그대로
	 * - 우회 경로가 있으면 거리장 기울기를 따라 벽 끝으로
	 * - 완전히 봉쇄됐으면 가장 가까운 벽으로 가서 공격 (updateWallAttacks)
	 * 비행 적만 벽과 무관하게 직행한다. 원거리 지상 적도 같은 규칙을 따른다.
	 */
	steerWaypoint(m: Monster, targetPos: THREE.Vector3, isCoreTarget: boolean): THREE.Vector3 {
		if (m.config.isFlying) return targetPos;
		const px = m.group.position.x;
		const pz = m.group.position.z;

		let blocked = false;
		for (const w of this.walls) {
			if (segmentsIntersect(px, pz, targetPos.x, targetPos.z, w.ax, w.az, w.bx, w.bz)) {
				blocked = true;
				break;
			}
		}
		if (!blocked) {
			for (const b of this.pathBlockers()) {
				if (segmentIntersectsRect(px, pz, targetPos.x, targetPos.z, b, 0.7)) {
					blocked = true;
					break;
				}
			}
		}
		if (!blocked) {
			this.attackWall.delete(m);
			return targetPos;
		}

		const field = this.ensureFields(targetPos, isCoreTarget);
		const distHere = this.fieldDistAt(field, px, pz);

		if (distHere < 0) {
			// 완전 봉쇄 — "적→벽 + 벽→목표" 총 이동 거리가 가장 짧은 벽을 부순다.
			// 벽→목표 거리는 거리장에서 벽 반대편 셀 값을 읽는다.
			// (이중 봉쇄처럼 닿는 셀이 없으면 직선거리로 근사)
			let bestWall: DefenseWall | null = null;
			let bestScore = Infinity;
			let bcx = 0;
			let bcz = 0;
			for (const w of this.walls) {
				const r = w.segmentDistSq(px, pz);
				const toWall = Math.sqrt(r.distSq);
				let wallToTarget = Infinity;
				// 벽을 따라 샘플링하며 양쪽 셀의 거리장 값 확인
				for (let t = 0; t <= 4; t++) {
					const sx = w.ax + ((w.bx - w.ax) * t) / 4;
					const sz = w.az + ((w.bz - w.az) * t) / 4;
					for (const [ox, oz] of [
						[0, 0],
						[DEFENSE.pathGrid.cellSize, 0],
						[-DEFENSE.pathGrid.cellSize, 0],
						[0, DEFENSE.pathGrid.cellSize],
						[0, -DEFENSE.pathGrid.cellSize]
					]) {
						const d = this.fieldDistAt(field, sx + ox, sz + oz);
						if (d >= 0) {
							wallToTarget = Math.min(wallToTarget, d * DEFENSE.pathGrid.cellSize);
						}
					}
				}
				if (!Number.isFinite(wallToTarget)) {
					wallToTarget =
						Math.hypot(w.position.x - targetPos.x, w.position.z - targetPos.z) +
						DEFENSE.pathGrid.halfExtent;
				}
				const score = toWall + wallToTarget;
				if (score < bestScore) {
					bestScore = score;
					bestWall = w;
					bcx = r.cx;
					bcz = r.cz;
				}
			}
			if (bestWall) {
				this.attackWall.set(m, bestWall);
				return this._waypoint.set(bcx, m.group.position.y, bcz);
			}
			return targetPos;
		}

		this.attackWall.delete(m);
		// 거리장 기울기를 따라 최대 ~7유닛 앞 셀을 경유점으로 (공격 상태 오진입 방지)
		const n = this.gridN;
		let ix = this.cellOf(px);
		let iz = this.cellOf(pz);
		let cur = field[iz * n + ix];
		if (cur < 0) cur = distHere;
		let traveled = 0;
		while (cur > 0 && traveled < 7) {
			let bestIx = ix;
			let bestIz = iz;
			let bestD = cur;
			for (let dz = -1; dz <= 1; dz++) {
				for (let dx = -1; dx <= 1; dx++) {
					if (dx === 0 && dz === 0) continue;
					const nx = ix + dx;
					const nz = iz + dz;
					if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
					const nd = field[nz * n + nx];
					if (nd >= 0 && nd < bestD) {
						bestD = nd;
						bestIx = nx;
						bestIz = nz;
					}
				}
			}
			if (bestIx === ix && bestIz === iz) break;
			traveled += Math.hypot(bestIx - ix, bestIz - iz) * DEFENSE.pathGrid.cellSize;
			ix = bestIx;
			iz = bestIz;
			cur = bestD;
		}
		if (cur === 0) return targetPos;
		return this._waypoint.set(
			this.cellCenter(ix),
			m.group.position.y,
			this.cellCenter(iz)
		);
	}

	/**
	 * 봉쇄된 적의 벽 공격 처리. 여러 적이 같은 벽을 공격할 수 있고,
	 * 보스는 큰 피해를 준다. @returns 벽이 파괴돼 상태가 바뀌었으면 true
	 */
	updateWallAttacks(dt: number): boolean {
		if (this.attackWall.size === 0) return false;
		let changed = false;
		const reach = DEFENSE.wall.thickness / 2 + 1.5;
		for (const [m, wall] of this.attackWall) {
			if (m.isDead() || !this.walls.includes(wall)) {
				this.attackWall.delete(m);
				continue;
			}
			const { distSq } = wall.segmentDistSq(m.group.position.x, m.group.position.z);
			if (distSq > reach * reach) continue;
			const dps =
				m.config.attack *
				DEFENSE.wall.damagePerAttackSec *
				(m.config.isBoss ? DEFENSE.wall.bossWallDamageMult : 1);
			if (wall.takeDamage(dps * dt)) {
				this.walls = this.walls.filter((w) => w !== wall);
				wall.dispose(this.scene);
				// 경로 재계산 — 파괴 즉시 적이 진입한다
				this.invalidatePaths();
				changed = true;
			}
		}
		return changed;
	}

	/** 코어 겹침 방지 — 코어 타겟 적이 코어 안으로 파고들지 않게 한다 */
	resolveCoreOverlap(monsters: Monster[]): void {
		const minDist = DEFENSE.coreRadius + 0.7;
		for (const m of monsters) {
			if (m.isDead() || m.config.isFlying) continue;
			const dx = m.group.position.x - this.corePos.x;
			const dz = m.group.position.z - this.corePos.z;
			const d = Math.hypot(dx, dz);
			if (d >= minDist || d < 1e-4) continue;
			m.group.position.x = this.corePos.x + (dx / d) * minDist;
			m.group.position.z = this.corePos.z + (dz / d) * minDist;
		}
	}

	/** 라운드 시작 직후 스폰 지점→코어 방향을 바닥 띠로 잠깐 표시한다 */
	showSpawnGuides(spawnDirs: readonly number[]): void {
		this.clearSpawnGuides();
		const len = 26;
		for (const dir of spawnDirs) {
			const sx = Math.cos(dir) * DEFENSE.spawnRingRadius;
			const sz = Math.sin(dir) * DEFENSE.spawnRingRadius;
			const mat = new THREE.MeshBasicMaterial({
				color: 0xff4444,
				transparent: true,
				opacity: 0.55,
				side: THREE.DoubleSide,
				depthWrite: false,
				blending: THREE.AdditiveBlending
			});
			const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2.2, len), mat);
			mesh.rotation.x = -Math.PI / 2;
			// 띠의 긴 축이 스폰 지점에서 코어를 향하게
			mesh.rotation.z = Math.atan2(-sz, -sx) + Math.PI / 2;
			const mx = sx - Math.cos(dir) * (len / 2);
			const mz = sz - Math.sin(dir) * (len / 2);
			mesh.position.set(mx, 0.12, mz);
			mesh.renderOrder = 4;
			this.scene.add(mesh);
			this.spawnGuides.push({ mesh, mat });
			// 설치 모드와 같은 레이저 펄스로 스폰→코어 방향을 짧게 보여준다
			this.addGuidePulse(
				[
					{ x: sx, z: sz },
					{ x: sx - Math.cos(dir) * 44, z: sz - Math.sin(dir) * 44 }
				],
				0xff5555,
				34,
				2,
				this.spawnPulses,
				this.scene
			);
		}
		this.spawnGuideT = 3.2;
	}

	private clearSpawnGuides(): void {
		for (const p of this.spawnPulses) {
			this.scene.remove(p.group);
			p.group.traverse((obj) => {
				const mesh = obj as THREE.Mesh;
				if (mesh.isMesh) {
					mesh.geometry?.dispose();
					(mesh.material as THREE.Material)?.dispose();
				}
			});
		}
		this.spawnPulses = [];
		for (const g of this.spawnGuides) {
			this.scene.remove(g.mesh);
			g.mesh.geometry.dispose();
			g.mat.dispose();
		}
		this.spawnGuides = [];
		this.spawnGuideT = 0;
	}

	/**
	 * 코어 연출 + 타워 사격. 대기 상태에서는 monsters가 비어 있어
	 * 타워는 조준만 멈춘 채 대기한다.
	 */
	update(dt: number, monsters: Monster[], upgrades: PlayerUpgrades): void {
		this.lastCardRangeMult = upgrades.turretRangeMult;
		this.core.update(dt, this.coreHp / DEFENSE.coreMaxHp);
		if (this.spawnGuideT > 0) {
			this.spawnGuideT -= dt;
			const opacity = Math.max(0, Math.min(1, this.spawnGuideT / 1.2)) * 0.55;
			for (const g of this.spawnGuides) g.mat.opacity = opacity;
			if (this.spawnGuideT <= 0) this.clearSpawnGuides();
		}

		for (const t of this.turrets) {
			const cfg = DEFENSE.turrets[t.kind];
			const lv = DEFENSE.turretLevels[t.level - 1];
			const range = this.effectiveRange(t);
			const rangeSq = range * range;
			// 지상/대공/하이브리드 타게팅 필터 — 특화 타워는 반대 타입을 절대 공격하지 않는다
			let best: Monster | null = null;
			let bestD2 = rangeSq;
			for (const m of monsters) {
				if (m.isDead() || !turretCanTarget(t.kind, !!m.config.isFlying)) continue;
				const dx = m.group.position.x - t.position.x;
				const dz = m.group.position.z - t.position.z;
				const d2 = dx * dx + dz * dz;
				if (d2 < bestD2) {
					bestD2 = d2;
					best = m;
				}
			}
			t.update(dt, best?.group.position.x ?? null, best?.group.position.z ?? null);
			t.fireTimer -= dt;
			if (best && t.fireTimer <= 0) {
				t.fireTimer =
					cfg.fireIntervalSec *
					(t.evolved === 'air' ? DEFENSE.evolution.airFireIntervalMult : 1);
				this._origin.set(t.position.x, t.muzzleY, t.position.z);
				const evolveDamageMult =
					t.evolved === 'ground' ? DEFENSE.evolution.groundDamageMult : 1;
				this.onTurretFire(
					this._origin,
					best,
					Math.round(
						cfg.damage * lv.damageMult * evolveDamageMult * upgrades.turretDamageMult
					),
					cfg.projectileSpeed,
					t.kind,
					t.level,
					t.evolved
				);
			}
		}
	}

	dispose(): void {
		this.clearSpawnGuides();
		this.core.dispose(this.scene);
		for (const t of this.turrets) t.dispose(this.scene);
		for (const w of this.walls) w.dispose(this.scene);
		this.turrets = [];
		this.walls = [];
		this.coinDrops.dispose(this.scene);
		for (const p of this.padMeshes) {
			this.scene.remove(p.ring);
			p.ring.geometry.dispose();
			p.mat.dispose();
		}
		this.padMeshes = [];
		for (const ring of this.allRangeRings.values()) {
			this.scene.remove(ring);
			ring.geometry.dispose();
			(ring.material as THREE.Material).dispose();
		}
		this.allRangeRings.clear();
		this.allRangeKey = '';
		if (this.selectedRangeRing) {
			this.scene.remove(this.selectedRangeRing);
			this.selectedRangeRing.geometry.dispose();
			(this.selectedRangeRing.material as THREE.Material).dispose();
			this.selectedRangeRing = null;
		}
		this.attackWall.clear();
	}
}

function segmentIntersectsRect(
	ax: number, az: number, bx: number, bz: number,
	rect: DefensePlacementBlocker, pad: number
): boolean {
	const minX = rect.minX - pad;
	const maxX = rect.maxX + pad;
	const minZ = rect.minZ - pad;
	const maxZ = rect.maxZ + pad;
	const inside = (x: number, z: number) => x >= minX && x <= maxX && z >= minZ && z <= maxZ;
	if (inside(ax, az) || inside(bx, bz)) return true;
	return (
		segmentsIntersect(ax, az, bx, bz, minX, minZ, maxX, minZ) ||
		segmentsIntersect(ax, az, bx, bz, maxX, minZ, maxX, maxZ) ||
		segmentsIntersect(ax, az, bx, bz, maxX, maxZ, minX, maxZ) ||
		segmentsIntersect(ax, az, bx, bz, minX, maxZ, minX, minZ)
	);
}

/** XZ 평면 두 세그먼트 교차 여부 (끝점 접촉 포함) */
function segmentsIntersect(
	ax: number,
	az: number,
	bx: number,
	bz: number,
	cx: number,
	cz: number,
	dx: number,
	dz: number
): boolean {
	const d1 = direction(cx, cz, dx, dz, ax, az);
	const d2 = direction(cx, cz, dx, dz, bx, bz);
	const d3 = direction(ax, az, bx, bz, cx, cz);
	const d4 = direction(ax, az, bx, bz, dx, dz);
	if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
		return true;
	}
	return (
		(d1 === 0 && onSegment(cx, cz, ax, az, dx, dz)) ||
		(d2 === 0 && onSegment(cx, cz, bx, bz, dx, dz)) ||
		(d3 === 0 && onSegment(ax, az, cx, cz, bx, bz)) ||
		(d4 === 0 && onSegment(ax, az, dx, dz, bx, bz))
	);
}

function direction(ax: number, az: number, bx: number, bz: number, px: number, pz: number): number {
	return (px - ax) * (bz - az) - (bx - ax) * (pz - az);
}

function onSegment(ax: number, az: number, px: number, pz: number, bx: number, bz: number): boolean {
	return (
		px >= Math.min(ax, bx) && px <= Math.max(ax, bx) && pz >= Math.min(az, bz) && pz <= Math.max(az, bz)
	);
}
