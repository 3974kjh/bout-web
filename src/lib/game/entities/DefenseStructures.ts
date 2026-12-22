import * as THREE from 'three';
import { DEFENSE, type DefenseBuildKind } from '../constants/DefenseConfig';

/**
 * 코어/포탑/벽/건설 미리보기 메시.
 * 지오메트리·머티리얼은 모듈 공유(모바일 드로우/할당 절감)하고,
 * 체력 색 변화가 필요한 벽만 머티리얼을 복제한다.
 */

const GEO = {
	coreBase: new THREE.CylinderGeometry(DEFENSE.coreRadius, DEFENSE.coreRadius * 1.12, 1.1, 8),
	corePillar: new THREE.CylinderGeometry(1.15, 1.7, 4.6, 8),
	coreOrb: new THREE.IcosahedronGeometry(1.35, 1),
	coreRing: new THREE.RingGeometry(DEFENSE.coreRadius + 0.5, DEFENSE.coreRadius + 0.85, 40),
	turretBase: new THREE.CylinderGeometry(1.05, 1.3, 0.9, 8),
	turretHead: new THREE.BoxGeometry(1.15, 0.75, 1.15),
	turretBarrel: new THREE.CylinderGeometry(0.13, 0.13, 1.5, 8),
	turretCrystal: new THREE.OctahedronGeometry(0.55, 0),
	antiairPillar: new THREE.CylinderGeometry(0.42, 0.62, 1.7, 8),
	wall: new THREE.BoxGeometry(DEFENSE.wall.length, DEFENSE.wall.height, DEFENSE.wall.thickness),
	wallTop: new THREE.BoxGeometry(DEFENSE.wall.length, 0.22, DEFENSE.wall.thickness + 0.24),
	previewTurret: new THREE.RingGeometry(0.95, 1.2, 28),
	previewWall: new THREE.BoxGeometry(DEFENSE.wall.length, 0.18, DEFENSE.wall.thickness + 0.3)
};

const MAT = {
	coreBase: new THREE.MeshStandardMaterial({ color: 0x223248, roughness: 0.45, metalness: 0.8 }),
	corePillar: new THREE.MeshStandardMaterial({ color: 0x2c4258, roughness: 0.4, metalness: 0.85 }),
	coreOrb: new THREE.MeshStandardMaterial({
		color: 0x66eaff,
		emissive: new THREE.Color(0x00bbdd),
		emissiveIntensity: 2.2,
		roughness: 0.15,
		metalness: 0.4
	}),
	coreRing: new THREE.MeshBasicMaterial({
		color: 0x00d5ff,
		transparent: true,
		opacity: 0.55,
		side: THREE.DoubleSide,
		depthWrite: false
	}),
	turretBase: new THREE.MeshStandardMaterial({ color: 0x33404f, roughness: 0.5, metalness: 0.8 }),
	groundHead: new THREE.MeshStandardMaterial({
		color: 0xb5502a,
		emissive: new THREE.Color(0x571f08),
		emissiveIntensity: 0.7,
		roughness: 0.45,
		metalness: 0.7
	}),
	antiairHead: new THREE.MeshStandardMaterial({
		color: 0x1a6f8f,
		emissive: new THREE.Color(0x0a4a66),
		emissiveIntensity: 0.9,
		roughness: 0.4,
		metalness: 0.7
	}),
	hybridHead: new THREE.MeshStandardMaterial({
		color: 0x5e3482,
		emissive: new THREE.Color(0x3a1660),
		emissiveIntensity: 0.9,
		roughness: 0.4,
		metalness: 0.7
	}),
	hybridCrystal: new THREE.MeshStandardMaterial({
		color: 0xd9aaff,
		emissive: new THREE.Color(0x8844dd),
		emissiveIntensity: 1.9,
		roughness: 0.15,
		metalness: 0.3
	}),
	wallTop: new THREE.MeshStandardMaterial({
		color: 0xffaa33,
		emissive: new THREE.Color(0x663300),
		emissiveIntensity: 0.8,
		roughness: 0.5,
		metalness: 0.6
	})
};

export class ReactorCore {
	readonly group = new THREE.Group();
	private orb: THREE.Mesh;
	private ring: THREE.Mesh;
	private t = 0;

	constructor(scene: THREE.Scene, x: number, z: number) {
		const base = new THREE.Mesh(GEO.coreBase, MAT.coreBase);
		base.position.y = 0.55;
		const pillar = new THREE.Mesh(GEO.corePillar, MAT.corePillar);
		pillar.position.y = 3.2;
		this.orb = new THREE.Mesh(GEO.coreOrb, MAT.coreOrb);
		this.orb.position.y = 6.4;
		this.ring = new THREE.Mesh(GEO.coreRing, MAT.coreRing);
		this.ring.rotation.x = -Math.PI / 2;
		this.ring.position.y = 0.06;
		this.ring.renderOrder = 3;
		this.group.add(base, pillar, this.orb, this.ring);
		this.group.position.set(x, 0, z);
		scene.add(this.group);
	}

	update(dt: number, hpRatio: number): void {
		this.t += dt;
		this.orb.position.y = 6.4 + Math.sin(this.t * 1.8) * 0.22;
		this.orb.rotation.y += dt * 0.9;
		// 체력이 낮을수록 맥동이 빨라져 위험을 알린다
		const pulse = 0.4 + 0.25 * Math.sin(this.t * (hpRatio < 0.3 ? 9 : 3));
		(this.ring.material as THREE.MeshBasicMaterial).opacity = pulse;
	}

	dispose(scene: THREE.Scene): void {
		scene.remove(this.group);
	}
}

export type TurretKind = 'ground' | 'antiair' | 'hybrid';

export class DefenseTurret {
	readonly group = new THREE.Group();
	kind: TurretKind;
	level = 1;
	/** 진화 모드 (Lv3에서 선택). 지상=ground 타입, 공중=antiair 타입으로 전환 */
	evolved: 'ground' | 'air' | null = null;
	/** 건설 패드 위 여부 — 사거리 보너스 */
	onPad = false;
	investedCoins: number;
	fireTimer = 0;
	private head!: THREE.Group;
	private crystal: THREE.Mesh | null = null;
	private t = Math.random() * Math.PI * 2;

	constructor(scene: THREE.Scene, kind: TurretKind, x: number, y: number, z: number) {
		this.kind = kind;
		this.investedCoins = DEFENSE.turrets[kind].cost;
		this.buildVisual();
		this.group.position.set(x, y, z);
		scene.add(this.group);
	}

	get nextUpgradeCost(): number | null {
		return this.level >= DEFENSE.turretLevels.length
			? null
			: DEFENSE.turretLevels[this.level].upgradeCost;
	}

	upgrade(): boolean {
		const cost = this.nextUpgradeCost;
		if (cost === null) return false;
		this.level++;
		this.investedCoins += cost;
		this.buildVisual();
		return true;
	}

	/** 진화: 타입을 지상/공중 특화로 전환하고 외형도 바꾼다 */
	evolve(mode: 'ground' | 'air'): boolean {
		if (this.level < DEFENSE.turretLevels.length || this.evolved) return false;
		this.evolved = mode;
		this.kind = mode === 'ground' ? 'ground' : 'antiair';
		this.investedCoins += DEFENSE.evolution.cost;
		this.buildVisual();
		return true;
	}

	/** 외형 재구성 (레벨/진화/패드 변경 시) */
	buildVisual(): void {
		while (this.group.children.length > 0) this.group.remove(this.group.children[0]);
		this.crystal = null;
		const kind = this.kind;
		const base = new THREE.Mesh(GEO.turretBase, MAT.turretBase);
		base.position.y = 0.45;
		this.group.add(base);
		// 레벨 표시 핍 (작은 발광 박스)
		for (let i = 0; i < this.level; i++) {
			const pip = new THREE.Mesh(GEO.turretCrystal, MAT.hybridCrystal);
			pip.scale.setScalar(0.28);
			pip.position.set(-0.5 + i * 0.5, 0.95, 1.05);
			this.group.add(pip);
		}
		if (this.onPad) {
			const padRing = new THREE.Mesh(GEO.previewTurret, MAT.wallTop);
			padRing.rotation.x = -Math.PI / 2;
			padRing.position.y = 0.1;
			padRing.scale.setScalar(1.9);
			this.group.add(padRing);
		}
		if (this.evolved) {
			const ring = new THREE.Mesh(GEO.previewTurret, MAT.coreRing);
			ring.rotation.x = -Math.PI / 2;
			ring.position.y = 0.08;
			ring.scale.setScalar(1.5);
			this.group.add(ring);
		}

		const head = new THREE.Group();
		if (kind === 'ground') {
			// 지상·범위: 낮고 넓은 주황 헤드 + 쌍열 포신
			const box = new THREE.Mesh(GEO.turretHead, MAT.groundHead);
			box.scale.set(1.35, 0.9, 1.1);
			head.add(box);
			for (const ox of [-0.34, 0.34]) {
				const barrel = new THREE.Mesh(GEO.turretBarrel, MAT.turretBase);
				barrel.rotation.x = Math.PI / 2;
				barrel.position.set(ox, 0.12, 0.95);
				head.add(barrel);
			}
			head.position.y = 1.25;
		} else if (kind === 'antiair') {
			// 대공·감속: 높은 기둥 + 위를 향한 청록 포신
			const pillar = new THREE.Mesh(GEO.antiairPillar, MAT.turretBase);
			pillar.position.y = 1.3;
			this.group.add(pillar);
			const box = new THREE.Mesh(GEO.turretHead, MAT.antiairHead);
			box.scale.set(0.8, 0.8, 0.8);
			head.add(box);
			const barrel = new THREE.Mesh(GEO.turretBarrel, MAT.antiairHead);
			barrel.rotation.x = Math.PI / 2 - 0.65;
			barrel.position.set(0, 0.42, 0.62);
			head.add(barrel);
			head.position.y = 2.35;
		} else {
			// 하이브리드·전기: 보라 헤드 + 회전 크리스털
			const box = new THREE.Mesh(GEO.turretHead, MAT.hybridHead);
			head.add(box);
			const barrel = new THREE.Mesh(GEO.turretBarrel, MAT.turretBase);
			barrel.rotation.x = Math.PI / 2;
			barrel.position.set(0, 0.12, 0.95);
			head.add(barrel);
			this.crystal = new THREE.Mesh(GEO.turretCrystal, MAT.hybridCrystal);
			this.crystal.position.y = 0.95;
			head.add(this.crystal);
			head.position.y = 1.35;
		}
		this.head = head;
		const s = 1 + (this.level - 1) * 0.16 + (this.evolved ? 0.14 : 0);
		this.head.scale.setScalar(s);
		this.group.add(this.head);
	}

	get position(): THREE.Vector3 {
		return this.group.position;
	}

	/** 발사 높이 (대공은 높다) */
	get muzzleY(): number {
		return this.group.position.y + (this.kind === 'antiair' ? 2.7 : 1.6);
	}

	update(dt: number, aimX: number | null, aimZ: number | null): void {
		this.t += dt;
		if (this.crystal) {
			this.crystal.rotation.y += dt * 2.4;
			this.crystal.position.y = 0.95 + Math.sin(this.t * 2.6) * 0.1;
		}
		if (aimX === null || aimZ === null) return;
		const dx = aimX - this.group.position.x;
		const dz = aimZ - this.group.position.z;
		if (dx * dx + dz * dz < 0.01) return;
		const targetYaw = Math.atan2(dx, dz);
		let diff = targetYaw - this.head.rotation.y;
		while (diff > Math.PI) diff -= Math.PI * 2;
		while (diff < -Math.PI) diff += Math.PI * 2;
		this.head.rotation.y += diff * Math.min(1, dt * 10);
	}

	dispose(scene: THREE.Scene): void {
		scene.remove(this.group);
	}
}

const WALL_LEVEL_COLORS = [new THREE.Color(0x5b7a99), new THREE.Color(0x4a6fa5), new THREE.Color(0x7a5ba6)];
const WALL_DAMAGED_COLOR = new THREE.Color(0x8a2f23);

export class DefenseWall {
	readonly group = new THREE.Group();
	level = 1;
	hp: number = DEFENSE.wall.levels[0].maxHp;
	maxHp: number = DEFENSE.wall.levels[0].maxHp;
	/** 구매+강화에 쓴 총 코인 (회수 환급 기준) */
	investedCoins: number = DEFENSE.wall.cost;
	private body: THREE.Mesh;
	private topBar: THREE.Mesh;
	/** 세그먼트 양 끝 (월드 XZ) */
	readonly ax: number;
	readonly az: number;
	readonly bx: number;
	readonly bz: number;
	private bodyMat: THREE.MeshStandardMaterial;

	/**
	 * @param facingX/Z 메카가 바라보는 방향 — 벽 긴 축은 여기에 수직이다.
	 */
	constructor(
		scene: THREE.Scene,
		x: number,
		y: number,
		z: number,
		facingX: number,
		facingZ: number
	) {
		const len = Math.hypot(facingX, facingZ) || 1;
		const fx = facingX / len;
		const fz = facingZ / len;
		// 긴 축 방향 (facing에 수직)
		const ux = -fz;
		const uz = fx;
		const half = DEFENSE.wall.length / 2;
		this.ax = x - ux * half;
		this.az = z - uz * half;
		this.bx = x + ux * half;
		this.bz = z + uz * half;

		this.bodyMat = new THREE.MeshStandardMaterial({
			color: 0x4a5a68,
			roughness: 0.5,
			metalness: 0.75
		});
		this.body = new THREE.Mesh(GEO.wall, this.bodyMat);
		this.body.castShadow = true;
		this.topBar = new THREE.Mesh(GEO.wallTop, MAT.wallTop);
		this.group.add(this.body, this.topBar);
		this.applyLevelVisual();
		this.group.position.set(x, y, z);
		// 박스 긴 축(X)을 (ux, uz) 방향으로 회전
		this.group.rotation.y = Math.atan2(-uz, ux);
		scene.add(this.group);
	}

	get position(): THREE.Vector3 {
		return this.group.position;
	}

	/** @returns 파괴됐으면 true. 체력 비율에 따라 색이 붉어진다 */
	takeDamage(amount: number): boolean {
		this.hp -= amount;
		this.applyLevelVisual();
		return this.hp <= 0;
	}

	get hpRatio(): number {
		return Math.max(0, this.hp / this.maxHp);
	}

	get nextUpgradeCost(): number | null {
		return this.level >= DEFENSE.wall.levels.length
			? null
			: DEFENSE.wall.levels[this.level].upgradeCost;
	}

	/** 강화: 최대 체력 증가분만큼 현재 체력도 회복 */
	upgrade(): boolean {
		const cost = this.nextUpgradeCost;
		if (cost === null) return false;
		const next = DEFENSE.wall.levels[this.level];
		this.hp += next.maxHp - this.maxHp;
		this.maxHp = next.maxHp;
		this.level++;
		this.investedCoins += cost;
		this.applyLevelVisual();
		return true;
	}

	private applyLevelVisual(): void {
		const lv = DEFENSE.wall.levels[this.level - 1];
		const h = DEFENSE.wall.height * lv.heightMult;
		this.body.scale.set(1, lv.heightMult, lv.thicknessMult);
		this.body.position.y = h / 2;
		this.topBar.scale.set(1, 1, lv.thicknessMult);
		this.topBar.position.y = h + 0.11;
		this.bodyMat.color
			.copy(WALL_LEVEL_COLORS[this.level - 1])
			.lerp(WALL_DAMAGED_COLOR, 1 - this.hpRatio);
	}



	/** 점에서 세그먼트까지 거리²와 가장 가까운 점 */
	segmentDistSq(px: number, pz: number): { distSq: number; cx: number; cz: number } {
		const abx = this.bx - this.ax;
		const abz = this.bz - this.az;
		const lenSq = abx * abx + abz * abz;
		const t =
			lenSq < 1e-9
				? 0
				: Math.max(0, Math.min(1, ((px - this.ax) * abx + (pz - this.az) * abz) / lenSq));
		const cx = this.ax + abx * t;
		const cz = this.az + abz * t;
		const dx = px - cx;
		const dz = pz - cz;
		return { distSq: dx * dx + dz * dz, cx, cz };
	}

	dispose(scene: THREE.Scene): void {
		scene.remove(this.group);
		this.bodyMat.dispose();
	}
}

/**
 * 건설 미리보기 — 메카 전방에 포탑 발자국 링 + 벽 고스트를 항상 표시한다.
 * 설치 가능 여부에 따라 색만 바꾼다 (메시 2개, 프레임 할당 없음).
 */
export class BuildPreview {
	private turretRing: THREE.Mesh;
	private wallGhost: THREE.Mesh;
	private rangeRing: THREE.Mesh;
	private rangeRadius: number | null = null;
	private turretMat: THREE.MeshBasicMaterial;
	private wallMat: THREE.MeshBasicMaterial;
	private lastOk: boolean | null = null;

	constructor(scene: THREE.Scene) {
		this.turretMat = new THREE.MeshBasicMaterial({
			color: 0x00e5ff,
			transparent: true,
			opacity: 0.65,
			side: THREE.DoubleSide,
			depthWrite: false
		});
		this.wallMat = new THREE.MeshBasicMaterial({
			color: 0x00e5ff,
			transparent: true,
			opacity: 0.35,
			depthWrite: false
		});
		this.turretRing = new THREE.Mesh(GEO.previewTurret, this.turretMat);
		this.turretRing.rotation.x = -Math.PI / 2;
		this.turretRing.renderOrder = 6;
		this.wallGhost = new THREE.Mesh(GEO.previewWall, this.wallMat);
		this.wallGhost.renderOrder = 6;
		// 선택한 타워 종류의 사거리 링 (단위 링을 스케일)
		this.rangeRing = new THREE.Mesh(
			new THREE.RingGeometry(0.985, 1, 64),
			new THREE.MeshBasicMaterial({
				color: 0x00e5ff,
				transparent: true,
				opacity: 0.35,
				side: THREE.DoubleSide,
				depthWrite: false
			})
		);
		this.rangeRing.rotation.x = -Math.PI / 2;
		this.rangeRing.renderOrder = 5;
		this.rangeRing.visible = false;
		scene.add(this.turretRing, this.wallGhost, this.rangeRing);
	}

	/** 건설 버튼에서 고른 타워 사거리 표시 (null이면 숨김) */
	setRangeRadius(r: number | null): void {
		this.rangeRadius = r;
		this.rangeRing.visible = r !== null;
		if (r !== null) this.rangeRing.scale.set(r, r, 1);
	}

	update(
		playerPos: THREE.Vector3,
		facingX: number,
		facingZ: number,
		groundYAt: (x: number, z: number) => number,
		canAffordAny: boolean
	): void {
		const len = Math.hypot(facingX, facingZ) || 1;
		const fx = facingX / len;
		const fz = facingZ / len;
		const tx = playerPos.x + fx * DEFENSE.buildFrontOffset;
		const tz = playerPos.z + fz * DEFENSE.buildFrontOffset;
		this.turretRing.position.set(tx, groundYAt(tx, tz) + 0.08, tz);
		if (this.rangeRadius !== null) {
			this.rangeRing.position.set(tx, groundYAt(tx, tz) + 0.07, tz);
		}
		const wx = playerPos.x + fx * DEFENSE.wallFrontOffset;
		const wz = playerPos.z + fz * DEFENSE.wallFrontOffset;
		this.wallGhost.position.set(wx, groundYAt(wx, wz) + 0.12, wz);
		// 벽 긴 축은 facing에 수직 — DefenseWall과 같은 회전식
		this.wallGhost.rotation.y = Math.atan2(-fx, -fz);
		if (this.lastOk !== canAffordAny) {
			this.lastOk = canAffordAny;
			const color = canAffordAny ? 0x00e5ff : 0xff5544;
			this.turretMat.color.setHex(color);
			this.wallMat.color.setHex(color);
		}
	}

	setVisible(v: boolean): void {
		this.turretRing.visible = v;
		this.wallGhost.visible = v;
		this.rangeRing.visible = v && this.rangeRadius !== null;
	}

	dispose(scene: THREE.Scene): void {
		scene.remove(this.turretRing, this.wallGhost, this.rangeRing);
		this.turretMat.dispose();
		this.wallMat.dispose();
		this.rangeRing.geometry.dispose();
		(this.rangeRing.material as THREE.Material).dispose();
	}
}

export type { DefenseBuildKind };
