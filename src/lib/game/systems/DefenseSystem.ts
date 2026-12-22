import * as THREE from 'three';
import {
	DEFENSE,
	defenseBuildCost,
	turretCanTarget,
	type DefenseBuildKind,
	type DefenseTurretKind
} from '../constants/DefenseConfig';
import {
	BuildPreview,
	DefenseTurret,
	DefenseWall,
	ReactorCore
} from '../entities/DefenseStructures';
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
	| 'cooldown'
	| 'core-full'
	| 'too-close-core'
	| 'too-far-core'
	| 'prep-only'
	| 'pad-occupied'
	| 'too-far'
	| 'upgraded'
	| 'max-level'
	| 'no-upgrade-target'
	| 'no-reclaim-target';

export interface DefenseSnapshot {
	coins: number;
	coreHp: number;
	coreMaxHp: number;
	turretCount: number;
	maxTurrets: number;
	wallCount: number;
	maxWalls: number;
	reclaim: { kind: DefenseBuildKind; refund: number } | null;
	/** 근처 구조물 강화 대상. 최대 레벨이면 nextCost=null, 타워 Lv3이면 진화 가능 */
	upgrade: {
		target: 'wall' | 'turret';
		level: number;
		nextCost: number | null;
		canEvolve: boolean;
		evolveCost: number;
	} | null;
}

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
 * 건설/회수/수리는 전부 메카 현재 위치 기준 — 원격 배치는 없다.
 * 웨이브 진행(단계·스폰)은 GameEngine이 맡고, 여기는 구조물과 코인만 관리한다.
 */
export class DefenseSystem {
	readonly core: ReactorCore;
	readonly corePos = new THREE.Vector3(0, 0, 0);
	coreHp: number = DEFENSE.coreMaxHp;
	coins: number = DEFENSE.startCoins;

	private scene: THREE.Scene;
	private onTurretFire: TurretFireFn;
	private turrets: DefenseTurret[] = [];
	private walls: DefenseWall[] = [];
	private preview: BuildPreview;
	private coinDrops: CoinDropManager;
	private buildCooldown = 0;
	private reclaimTarget: DefenseTurret | DefenseWall | null = null;
	private reclaimRing: THREE.Mesh;
	private reclaimRingMat: THREE.MeshBasicMaterial;
	/** 근처 타워 사거리 링 */
	private turretRangeRing: THREE.Mesh;
	private lastCardRangeMult = 1;
	private previewKind: DefenseBuildKind | null = null;
	private padMeshes: { ring: THREE.Mesh; mat: THREE.MeshBasicMaterial }[] = [];
	private _origin = new THREE.Vector3();

	constructor(scene: THREE.Scene, onTurretFire: TurretFireFn) {
		this.scene = scene;
		this.onTurretFire = onTurretFire;
		this.core = new ReactorCore(scene, this.corePos.x, this.corePos.z);
		this.preview = new BuildPreview(scene);
		this.coinDrops = new CoinDropManager(scene);
		this.reclaimRingMat = new THREE.MeshBasicMaterial({
			color: 0xffcc33,
			transparent: true,
			opacity: 0.85,
			side: THREE.DoubleSide,
			depthWrite: false
		});
		this.reclaimRing = new THREE.Mesh(
			new THREE.RingGeometry(1.5, 1.75, 32),
			this.reclaimRingMat
		);
		this.reclaimRing.rotation.x = -Math.PI / 2;
		this.reclaimRing.renderOrder = 6;
		this.reclaimRing.visible = false;
		scene.add(this.reclaimRing);
		this.turretRangeRing = new THREE.Mesh(
			new THREE.RingGeometry(0.985, 1, 64),
			new THREE.MeshBasicMaterial({
				color: 0xffcc33,
				transparent: true,
				opacity: 0.4,
				side: THREE.DoubleSide,
				depthWrite: false
			})
		);
		this.turretRangeRing.rotation.x = -Math.PI / 2;
		this.turretRangeRing.renderOrder = 5;
		this.turretRangeRing.visible = false;
		scene.add(this.turretRangeRing);
		// 건설 패드 표시 (바닥 링 + 옅은 원판)
		for (const pad of DEFENSE.pads) {
			const mat = new THREE.MeshBasicMaterial({
				color: 0xffaa33,
				transparent: true,
				opacity: 0.5,
				side: THREE.DoubleSide,
				depthWrite: false
			});
			const ring = new THREE.Mesh(
				new THREE.RingGeometry(DEFENSE.padRadius - 0.28, DEFENSE.padRadius, 36),
				mat
			);
			ring.rotation.x = -Math.PI / 2;
			ring.position.set(pad.x, 0.07, pad.z);
			ring.renderOrder = 3;
			scene.add(ring);
			this.padMeshes.push({ ring, mat });
		}
	}

	/** 해당 위치가 속한 패드 index (없으면 -1) */
	private padAt(x: number, z: number): number {
		for (let i = 0; i < DEFENSE.pads.length; i++) {
			const pad = DEFENSE.pads[i];
			if (Math.hypot(x - pad.x, z - pad.z) <= DEFENSE.padRadius) return i;
		}
		return -1;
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

	/** 건설 버튼에서 고른 종류의 미리보기 사거리 (벽이면 숨김) */
	setPreviewKind(kind: DefenseBuildKind | null): void {
		this.previewKind = kind;
		if (!kind || kind === 'wall') this.preview.setRangeRadius(null);
	}

	get coreDestroyed(): boolean {
		return this.coreHp <= 0;
	}

	snapshot(phase: 'prep' | 'wave'): DefenseSnapshot {
		return {
			coins: this.coins,
			coreHp: Math.ceil(this.coreHp),
			coreMaxHp: DEFENSE.coreMaxHp,
			turretCount: this.turrets.length,
			maxTurrets: DEFENSE.maxTurrets,
			wallCount: this.walls.length,
			maxWalls: DEFENSE.maxWalls,
			reclaim: this.reclaimTarget
				? {
						kind: this.reclaimTarget instanceof DefenseWall ? 'wall' : this.reclaimTarget.kind,
						refund: this.refundFor(this.reclaimTarget, phase)
					}
				: null,
			upgrade: this.reclaimTarget
				? {
						target: this.reclaimTarget instanceof DefenseWall ? 'wall' : 'turret',
						level: this.reclaimTarget.level,
						nextCost: this.reclaimTarget.nextUpgradeCost,
						canEvolve:
							this.reclaimTarget instanceof DefenseTurret &&
							this.reclaimTarget.level >= DEFENSE.turretLevels.length &&
							!this.reclaimTarget.evolved,
						evolveCost: DEFENSE.evolution.cost
					}
				: null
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

	private feedback(kind: DefenseFeedback): void {
		EventBus.emit('defense-feedback', { kind });
	}

	// ── 경제 ──────────────────────────────────────────────────────────────────

	/** 처치 코인 드롭. 풀이 가득 차면 즉시 지급. */
	dropCoinsForKill(m: Monster): void {
		const value = m.config.isBoss
			? DEFENSE.coinPerBossKill
			: DEFENSE.coinPerKill + (m.config.scale >= 1.7 ? DEFENSE.coinPerKillScaleBonus : 0);
		const drops = m.config.isBoss ? 6 : 1;
		const per = Math.max(1, Math.floor(value / drops));
		for (let i = 0; i < drops; i++) {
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

	// ── 건설 / 수리 / 회수 ─────────────────────────────────────────────────────

	/**
	 * 메카 바로 앞(전방 오프셋)에 설치한다. 위치 선정은 이동으로만 한다.
	 * @returns 성공 여부
	 */
	tryBuild(
		kind: DefenseBuildKind,
		playerPos: THREE.Vector3,
		facingX: number,
		facingZ: number,
		groundYAt: (x: number, z: number) => number,
		phase: 'prep' | 'wave'
	): boolean {
		// 벽 설치는 준비 단계에서만 — 라운드 중에는 전투에 집중
		if (kind === 'wall' && phase !== 'prep') {
			this.feedback('prep-only');
			return false;
		}
		if (this.buildCooldown > 0) {
			this.feedback('cooldown');
			return false;
		}
		const cost = defenseBuildCost(kind);
		if (this.coins < cost) {
			this.feedback('insufficient');
			return false;
		}
		const len = Math.hypot(facingX, facingZ) || 1;
		const fx = facingX / len;
		const fz = facingZ / len;
		const offset = kind === 'wall' ? DEFENSE.wallFrontOffset : DEFENSE.buildFrontOffset;
		const x = playerPos.x + fx * offset;
		const z = playerPos.z + fz * offset;

		if (Math.hypot(x - this.corePos.x, z - this.corePos.z) < DEFENSE.minCoreBuildDistance) {
			this.feedback('too-close-core');
			return false;
		}
		if (Math.hypot(x, z) > DEFENSE.maxBuildRadius) {
			this.feedback('too-far');
			return false;
		}

		if (kind === 'wall') {
			if (this.walls.length >= DEFENSE.maxWalls) {
				this.feedback('cap');
				return false;
			}
			for (const w of this.walls) {
				if (Math.hypot(w.position.x - x, w.position.z - z) < DEFENSE.minWallCenterSpacing) {
					this.feedback('spacing');
					return false;
				}
			}
			this.walls.push(new DefenseWall(this.scene, x, groundYAt(x, z), z, fx, fz));
		} else {
			if (this.turrets.length >= DEFENSE.maxTurrets) {
				this.feedback('cap');
				return false;
			}
			// 패드 위면 패드 중심으로 스냅 + 사거리 보너스. 패드당 1기.
			const padIdx = this.padAt(x, z);
			let bx = x;
			let bz = z;
			if (padIdx >= 0) {
				const pad = DEFENSE.pads[padIdx];
				if (
					this.turrets.some(
						(t) => t.onPad && Math.hypot(t.position.x - pad.x, t.position.z - pad.z) < 0.5
					)
				) {
					this.feedback('pad-occupied');
					return false;
				}
				bx = pad.x;
				bz = pad.z;
			}
			for (const t of this.turrets) {
				if (Math.hypot(t.position.x - bx, t.position.z - bz) < DEFENSE.minTurretSpacing) {
					this.feedback('spacing');
					return false;
				}
			}
			const turret = new DefenseTurret(this.scene, kind, bx, groundYAt(bx, bz), bz);
			if (padIdx >= 0) {
				turret.onPad = true;
				turret.buildVisual();
				this.refreshPadVisuals();
			}
			this.turrets.push(turret);
		}

		this.coins -= cost;
		this.buildCooldown = DEFENSE.buildCooldownSec;
		if (kind === 'wall') this.invalidatePaths();
		this.feedback('built');
		return true;
	}

	/** 코어 수리 — 메카가 코어 근처에 있을 때만 */
	tryRepair(playerPos: THREE.Vector3): boolean {
		if (Math.hypot(playerPos.x - this.corePos.x, playerPos.z - this.corePos.z) > DEFENSE.coreRepairRange) {
			this.feedback('too-far-core');
			return false;
		}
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

	private refundFor(target: DefenseTurret | DefenseWall, phase: 'prep' | 'wave'): number {
		const ratio =
			phase === 'prep' ? DEFENSE.reclaimRefundRatioPrep : DEFENSE.reclaimRefundRatio;
		const invested = target.investedCoins;
		const hpRatio = target instanceof DefenseWall ? target.hpRatio : 1;
		return Math.floor(invested * ratio * hpRatio);
	}

	/** 가장 가까운 회수 대상 갱신 + 하이라이트 링. @returns 대상 변경 여부 */
	updateReclaimTarget(playerPos: THREE.Vector3, groundYAt: (x: number, z: number) => number): boolean {
		let best: DefenseTurret | DefenseWall | null = null;
		let bestDist: number = DEFENSE.reclaimRange;
		for (const t of this.turrets) {
			const d = Math.hypot(t.position.x - playerPos.x, t.position.z - playerPos.z);
			if (d < bestDist) {
				bestDist = d;
				best = t;
			}
		}
		for (const w of this.walls) {
			const { distSq } = w.segmentDistSq(playerPos.x, playerPos.z);
			const d = Math.sqrt(distSq);
			if (d < bestDist) {
				bestDist = d;
				best = w;
			}
		}
		const changed = best !== this.reclaimTarget;
		this.reclaimTarget = best;
		if (best) {
			this.reclaimRing.visible = true;
			this.reclaimRing.position.set(
				best.position.x,
				groundYAt(best.position.x, best.position.z) + 0.1,
				best.position.z
			);
			const s = best instanceof DefenseWall ? 2.1 : 1;
			this.reclaimRing.scale.set(s, s, 1);
			if (best instanceof DefenseTurret) {
				const r = this.effectiveRange(best);
				this.turretRangeRing.visible = true;
				this.turretRangeRing.scale.set(r, r, 1);
				this.turretRangeRing.position.set(
					best.position.x,
					groundYAt(best.position.x, best.position.z) + 0.07,
					best.position.z
				);
			} else {
				this.turretRangeRing.visible = false;
			}
		} else {
			this.reclaimRing.visible = false;
			this.turretRangeRing.visible = false;
		}
		return changed;
	}

	tryReclaim(phase: 'prep' | 'wave'): boolean {
		const target = this.reclaimTarget;
		if (target instanceof DefenseWall && phase !== 'prep') {
			this.feedback('prep-only');
			return false;
		}
		if (!target) {
			this.feedback('no-reclaim-target');
			return false;
		}
		this.coins += this.refundFor(target, phase);
		if (target instanceof DefenseWall) {
			this.walls = this.walls.filter((w) => w !== target);
		} else {
			this.turrets = this.turrets.filter((t) => t !== target);
		}
		target.dispose(this.scene);
		this.reclaimTarget = null;
		this.refreshPadVisuals();
		this.reclaimRing.visible = false;
		if (target instanceof DefenseWall) this.invalidatePaths();
		// 회수 직후 즉시 재설치로 무한 재배치하는 것을 막는다
		this.buildCooldown = Math.max(this.buildCooldown, DEFENSE.buildCooldownSec);
		this.feedback('reclaimed');
		return true;
	}

	/**
	 * 근처 구조물(벽/타워) 강화 — 설치/회수와 같은 "직접 이동" 원칙.
	 * 대상은 최근접 구조물(reclaimTarget).
	 */
	tryUpgrade(phase: 'prep' | 'wave'): boolean {
		const target = this.reclaimTarget;
		// 벽 강화도 설치/제거와 같은 취지로 준비 단계에서만
		if (target instanceof DefenseWall && phase !== 'prep') {
			this.feedback('prep-only');
			return false;
		}
		if (!target) {
			this.feedback('no-upgrade-target');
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
	tryEvolve(mode: 'ground' | 'air'): boolean {
		const target = this.reclaimTarget;
		if (!(target instanceof DefenseTurret) || target.evolved) {
			this.feedback('no-upgrade-target');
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

	// ── 전투 ──────────────────────────────────────────────────────────────────

	/** @returns 코어가 파괴됐으면 true */
	damageCore(amount: number): boolean {
		if (this.coreHp <= 0) return true;
		this.coreHp = Math.max(0, this.coreHp - amount);
		return this.coreHp <= 0;
	}

	/**
	 * 벽 물리 차단(겹침 해소). 우회/봉쇄 시 벽 공격은 steerWaypoint +
	 * updateWallAttacks가 맡는다. 비행 적은 벽 위를 통과한다.
	 */
	resolveWalls(monsters: Monster[]): void {
		if (this.walls.length === 0) return;
		const blockDist = DEFENSE.wall.thickness / 2 + 0.85;
		for (const m of monsters) {
			if (m.isDead() || m.config.isRanged || m.config.isFlying) continue;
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
	 * 비행/원거리 적은 벽과 무관하게 직행한다.
	 */
	steerWaypoint(m: Monster, targetPos: THREE.Vector3, isCoreTarget: boolean): THREE.Vector3 {
		if (this.walls.length === 0 || m.config.isRanged || m.config.isFlying) return targetPos;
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
				if (this.reclaimTarget === wall) {
					this.reclaimTarget = null;
					this.reclaimRing.visible = false;
				}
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
			if (m.isDead() || m.config.isRanged || m.config.isFlying) continue;
			const dx = m.group.position.x - this.corePos.x;
			const dz = m.group.position.z - this.corePos.z;
			const d = Math.hypot(dx, dz);
			if (d >= minDist || d < 1e-4) continue;
			m.group.position.x = this.corePos.x + (dx / d) * minDist;
			m.group.position.z = this.corePos.z + (dz / d) * minDist;
		}
	}

	update(
		dt: number,
		monsters: Monster[],
		upgrades: PlayerUpgrades,
		playerPos: THREE.Vector3,
		facingX: number,
		facingZ: number,
		groundYAt: (x: number, z: number) => number
	): void {
		this.lastCardRangeMult = upgrades.turretRangeMult;
		if (this.buildCooldown > 0) this.buildCooldown = Math.max(0, this.buildCooldown - dt);
		this.core.update(dt, this.coreHp / DEFENSE.coreMaxHp);
		this.preview.update(
			playerPos,
			facingX,
			facingZ,
			groundYAt,
			this.coins >= DEFENSE.wall.cost
		);
		if (this.previewKind && this.previewKind !== 'wall') {
			const fl = Math.hypot(facingX, facingZ) || 1;
			const px = playerPos.x + (facingX / fl) * DEFENSE.buildFrontOffset;
			const pz = playerPos.z + (facingZ / fl) * DEFENSE.buildFrontOffset;
			const onPad = this.padAt(px, pz) >= 0;
			this.preview.setRangeRadius(
				DEFENSE.turrets[this.previewKind].range *
					this.lastCardRangeMult *
					(onPad ? DEFENSE.padRangeBonusMult : 1)
			);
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

	setPreviewVisible(v: boolean): void {
		this.preview.setVisible(v);
	}

	dispose(): void {
		this.core.dispose(this.scene);
		for (const t of this.turrets) t.dispose(this.scene);
		for (const w of this.walls) w.dispose(this.scene);
		this.turrets = [];
		this.walls = [];
		this.preview.dispose(this.scene);
		this.coinDrops.dispose(this.scene);
		this.scene.remove(this.reclaimRing);
		this.reclaimRing.geometry.dispose();
		this.reclaimRingMat.dispose();
		for (const p of this.padMeshes) {
			this.scene.remove(p.ring);
			p.ring.geometry.dispose();
			p.mat.dispose();
		}
		this.padMeshes = [];
		this.scene.remove(this.turretRangeRing);
		this.turretRangeRing.geometry.dispose();
		(this.turretRangeRing.material as THREE.Material).dispose();
		this.reclaimTarget = null;
		this.attackWall.clear();
	}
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
