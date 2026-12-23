import * as THREE from 'three';
import {
	DEFENSE,
	defenseWallSegment,
	type DefenseBuildKind,
	type DefenseWallOrientation
} from '../constants/DefenseConfig';

/**
 * 코어/포탑/벽 메시.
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
	previewTurret: new THREE.RingGeometry(0.95, 1.2, 28)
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
	// 진화 타워 링 전용 — 코어 링과 머티리얼을 공유하면 코어 상태 변화가
	// 타워 링까지 번지므로 분리한다. 정적 표시(깜빡임 없음).
	evolvedRing: new THREE.MeshBasicMaterial({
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
		// 코어 링은 정적 표시다. opacity 펄스(sin)로 깜빡이면 설치 모드에서
		// 원형 애니메이션이 반복되는 것처럼 보이므로 쓰지 않는다.
		// 위험(체력 30% 미만)은 깜빡임 대신 정적인 붉은 색으로 알린다.
		const mat = this.ring.material as THREE.MeshBasicMaterial;
		if (hpRatio < 0.3) {
			mat.color.setHex(0xff4444);
			mat.opacity = 0.85;
		} else {
			mat.color.setHex(0x00d5ff);
			mat.opacity = 0.55;
		}
	}

	dispose(scene: THREE.Scene): void {
		scene.remove(this.group);
	}
}

export type TurretKind = 'ground' | 'antiair' | 'hybrid';

export class DefenseTurret {
	/** DefenseSystem이 부여하는 선택용 id */
	id = 0;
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
			const ring = new THREE.Mesh(GEO.previewTurret, MAT.evolvedRing);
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

	/** 대기 상태 재배치 — 레벨/진화/투자액은 유지, 패드 보너스만 재계산 대상 */
	moveTo(x: number, y: number, z: number, onPad: boolean): void {
		this.group.position.set(x, y, z);
		if (this.onPad !== onPad) {
			this.onPad = onPad;
			this.buildVisual();
		}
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
	/** DefenseSystem이 부여하는 선택용 id */
	id = 0;
	readonly group = new THREE.Group();
	level = 1;
	hp: number = DEFENSE.wall.levels[0].maxHp;
	maxHp: number = DEFENSE.wall.levels[0].maxHp;
	/** 구매+강화에 쓴 총 코인 (회수 환급 기준) */
	investedCoins: number = DEFENSE.wall.cost;
	private body: THREE.Mesh;
	private topBar: THREE.Mesh;
	/** 세그먼트 양 끝 (월드 XZ) — 이동 시 갱신된다 */
	ax: number;
	az: number;
	bx: number;
	bz: number;
	private bodyMat: THREE.MeshStandardMaterial;

	/**
	 * @param orientation 벽 긴 축 방향 (2D 맵 설치에서 선택)
	 */
	constructor(
		scene: THREE.Scene,
		x: number,
		y: number,
		z: number,
		orientation: DefenseWallOrientation
	) {
		const seg = defenseWallSegment(x, z, orientation);
		this.ax = seg.ax;
		this.az = seg.az;
		this.bx = seg.bx;
		this.bz = seg.bz;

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
		// 박스 긴 축(X)을 세그먼트 방향으로 회전
		const ux = this.bx - this.ax;
		const uz = this.bz - this.az;
		this.group.rotation.y = Math.atan2(-uz, ux);
		scene.add(this.group);
	}

	get position(): THREE.Vector3 {
		return this.group.position;
	}

	/** 대기 상태 재배치 — 체력/레벨/투자액 유지, 방향 전환 포함 */
	moveTo(x: number, y: number, z: number, orientation: DefenseWallOrientation): void {
		const seg = defenseWallSegment(x, z, orientation);
		this.ax = seg.ax;
		this.az = seg.az;
		this.bx = seg.bx;
		this.bz = seg.bz;
		this.group.position.set(x, y, z);
		this.group.rotation.y = Math.atan2(-(this.bz - this.az), this.bx - this.ax);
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

	applyLevelVisual(): void {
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

export type { DefenseBuildKind };
