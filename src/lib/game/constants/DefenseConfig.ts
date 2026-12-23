/**
 * 하이브리드 코어 디펜스 프로토타입 밸런스 상수.
 * 조정은 이 파일 한곳에서 한다. 서바이벌 모드는 이 값을 쓰지 않는다.
 */

export type GameMode = 'survival' | 'defense';
export type DefenseBuildKind = 'ground' | 'antiair' | 'hybrid' | 'wall';
export type DefenseTurretKind = Exclude<DefenseBuildKind, 'wall'>;
/** 라운드 대기(설치/진입 보기) → 라운드 진행. 자동 진행은 없다 */
export type DefensePhase = 'waiting' | 'wave';
/** 대기 상태 보기: 2D 맵 설치 / 3D 맵 진입 */
export type DefenseViewMode = 'map' | 'enter';
/** 디펜스 난이도 4단계 — 중간(normal)이 기준 곡선이다 */
export type DefenseDifficulty = 'easy' | 'normal' | 'hard' | 'hell';
export const DEFENSE_DIFFICULTIES: Record<
	DefenseDifficulty,
	{ hpMult: number; atkMult: number; speedMult: number; coinMult: number; expMult: number }
> = {
	easy: { hpMult: 0.55, atkMult: 0.7, speedMult: 0.95, coinMult: 0.85, expMult: 0.85 },
	normal: { hpMult: 1, atkMult: 1, speedMult: 1, coinMult: 1, expMult: 1 },
	hard: { hpMult: 1.9, atkMult: 1.35, speedMult: 1.05, coinMult: 1.3, expMult: 1.25 },
	hell: { hpMult: 2.8, atkMult: 1.8, speedMult: 1.1, coinMult: 1.55, expMult: 1.5 }
};
export const DEFENSE_DIFFICULTY_ORDER: DefenseDifficulty[] = ['easy', 'normal', 'hard', 'hell'];
export function parseDefenseDifficulty(v: string | null | undefined): DefenseDifficulty {
	return v === 'easy' || v === 'hard' || v === 'hell' ? v : 'normal';
}
/**
 * 난이도 HP/공격 배율의 웨이브별 실효값. 초반 웨이브는 배율을 부분 적용해
 * (W1 25% → W4 100%) 지옥에서도 첫 라운드부터 불가능해지지 않게 한다.
 */
export function defenseDifficultyScale(
	difficulty: DefenseDifficulty,
	wave: number
): { hpMult: number; atkMult: number; speedMult: number } {
	const d = DEFENSE_DIFFICULTIES[difficulty];
	const ramp = Math.min(1, Math.max(1, wave) / 4);
	return {
		hpMult: 1 + (d.hpMult - 1) * ramp,
		atkMult: 1 + (d.atkMult - 1) * ramp,
		speedMult: 1 + (d.speedMult - 1) * ramp
	};
}
/** 벽 방향: horizontal = 긴 축이 X, vertical = 긴 축이 Z */
export type DefenseWallOrientation = 'horizontal' | 'vertical';

export const DEFENSE = {
	/** 코어 */
	coreMaxHp: 1700,
	coreRadius: 3.2,
	coreRepairCost: 30,
	coreRepairAmount: 200,

	/** 경제 (코인) */
	startCoins: 90,
	coinPerKill: 2,
	coinPerKillScaleBonus: 1, // 큰 적(scale>=1.7) 추가
	coinPerBossKill: 80,
	waveClearRewardBase: 32,
	waveClearRewardPerWave: 8,
	noDamageBonus: 20,

	/**
	 * 건설 — 라운드 대기 상태의 2D 맵 설치 모드에서만, 탭한 공간에 즉시 설치.
	 * 격자 스냅: 타워는 gridCell, 벽은 긴 축 방향 wall.length 간격으로 이어 붙는다.
	 */
	gridCell: 3,
	maxTurrets: 8,
	maxWalls: 20,
	minTurretSpacing: 3.4,
	/** 벽 세그먼트끼리 이보다 가까우면 겹침으로 본다 (끝점 접촉은 허용) */
	minWallSegmentGap: 1.4,
	/** 타워 중심과 벽 세그먼트 최소 거리 */
	minTurretWallGap: 2.0,
	minCoreBuildDistance: 6.5,

	/**
	 * 타워 3종 — 공격 대상 분리.
	 * 특화(지상/대공) 조합이 하이브리드 도배보다 효율적이고,
	 * 하이브리드는 비싼 대신 빈틈을 메운다.
	 */
	turrets: {
		/** 지상 전용: 화력 최강 + 범위 피해 */
		ground: {
			cost: 50,
			/** 짧은 사거리 — 길목/벽 뒤에 붙여 쓴다 */
			range: 19,
			damage: 30,
			fireIntervalSec: 1.1,
			projectileSpeed: 30,
			splashRadius: 3.6,
			/** 범위 피해 비율 (직격 대상 제외 주변 적) */
			splashDamageRatio: 0.75,
			slowFactor: 1,
			slowDurationMs: 0,
			chainCount: 0,
			chainRange: 0,
			chainDamageRatio: 0,
			color: 0xff8830
		},
		/** 대공 전용: 연사 빠름 + 사거리 김 */
		antiair: {
			cost: 50,
			/** 가장 긴 사거리 — 코어 근처에서 넓은 하늘 커버 (진화+패드 61.7 < 스폰 링 66) */
			range: 29,
			damage: 12,
			fireIntervalSec: 0.45,
			projectileSpeed: 42,
			splashRadius: 0,
			splashDamageRatio: 0,
			/** 감속: 맞은 비행 적 이동속도 배율/지속 (중첩은 최강만, 갱신) */
			slowFactor: 0.55,
			slowDurationMs: 1600,
			chainCount: 0,
			chainRange: 0,
			chainDamageRatio: 0,
			color: 0x33ccff
		},
		/** 공중+지상: 개별 화력은 특화보다 약하고 비쌈 */
		hybrid: {
			cost: 80,
			/** 중간 사거리 */
			range: 25,
			damage: 17,
			fireIntervalSec: 0.8,
			projectileSpeed: 36,
			splashRadius: 0,
			splashDamageRatio: 0,
			slowFactor: 1,
			slowDurationMs: 0,
			/** 전기 연쇄: 튀는 횟수/탐색 반경/단계마다 피해 비율 */
			chainCount: 3,
			chainRange: 9,
			chainDamageRatio: 0.55,
			color: 0xbb66ff
		}
	},
	/** 타워 강화 단계 (index = level-1). 개념 효과도 단계마다 강해진다 */
	turretLevels: [
		{ damageMult: 1, rangeMult: 1, upgradeCost: 0 },
		{ damageMult: 1.45, rangeMult: 1.22, upgradeCost: 40 },
		{ damageMult: 2.05, rangeMult: 1.48, upgradeCost: 75 }
	],
	/**
	 * Lv3 타워 진화 — 지상 모드/공중 모드 중 선택해 타입을 특화/변경한다.
	 * 하이브리드는 둘 중 하나로 특화 전환, 특화 타워도 반대 모드로 변경 가능.
	 */
	evolution: {
		cost: 90,
		/** 진화 시 사거리 추가 배율 (모드 기준 사거리에 곱해진다) */
		rangeMult: 1.15,
		/** 지상 모드: 범위 반경 배율 + 추가 화력 */
		groundSplashMult: 1.6,
		groundDamageMult: 1.15,
		/** 공중 모드: 더 강한 감속 + 빠른 연사 */
		airSlowFactor: 0.4,
		airFireIntervalMult: 0.75
	},
	/** 비행 적 — 벽을 무시하고 하늘로 직행. 체력은 지상보다 낮다 */
	flying: {
		baseHp: 52,
		baseAttack: 9,
		speed: 5.4,
		scale: 0.85,
		flyHeight: 5.2,
		/** 웨이브별 비행 비율: base + (wave-1)*perWave, 상한 max */
		ratioBase: 0.11,
		ratioPerWave: 0.025,
		ratioMax: 0.3
	},
	wall: {
		cost: 25,
		length: 6,
		height: 2.3,
		thickness: 0.8,
		/**
		 * 벽은 경로를 차단한다. 우회 경로가 있으면 적은 우회하고,
		 * 완전히 봉쇄됐을 때만 벽을 공격해 부순다. 그래서 벽에 체력이 있다.
		 * 강화 단계별 최대 체력/강화 비용/외형 배율 (index = level-1).
		 */
		levels: [
			{ maxHp: 500, upgradeCost: 0, heightMult: 1, thicknessMult: 1 },
			{ maxHp: 1100, upgradeCost: 35, heightMult: 1.35, thicknessMult: 1.5 },
			{ maxHp: 2100, upgradeCost: 70, heightMult: 1.7, thicknessMult: 2.1 }
		],
		/** 봉쇄 시 적이 벽을 공격할 때 초당 피해 = 적 attack × 이 값 */
		damagePerAttackSec: 1.15,
		/** 보스의 벽 피해 배율 */
		bossWallDamageMult: 3
	},
	/** 경로 탐색 격자 (벽 변경 시에만 BFS 재계산) */
	pathGrid: {
		halfExtent: 90,
		cellSize: 1.5,
		/** 벽 세그먼트에서 이 거리 안의 셀은 차단으로 본다 */
		blockDist: 1.0
	},

	/**
	 * 건설 패드 — 자유 설치가 기본이고, 패드 위 타워는 사거리 보너스를 받는다.
	 * 길목/코어에서 떨어진 자리/비행 경로 아래 등 전략적으로 애매하게 좋은 위치.
	 * 패드당 타워 1기, 벽은 보너스 대상 아님.
	 */
	pads: [
		{ x: 0, z: -26 },
		{ x: 24, z: 14 },
		{ x: -24, z: 14 },
		{ x: 30, z: -18 },
		{ x: -30, z: -18 },
		{ x: 14, z: 34 },
		{ x: -14, z: 34 }
	],
	padRadius: 2.4,
	padRangeBonusMult: 1.25,
	/** 이 반경 밖(적 스폰 지점 근처)에는 건설 불가 */
	maxBuildRadius: 60,

	/** 회수(철거) — 대기 상태 2D 맵에서 선택해 회수, 남은 체력 비율 비례 환급 */
	reclaimRefundRatio: 0.8,

	/** 적 타겟팅 */
	hunterRatio: 0.25,
	/** 코어 근접 공격 초당 피해 = 적 attack × 이 값 */
	coreMeleeDpsPerAttack: 0.85,
	coreBossDpsPerAttack: 1.4,
	/** 보스 AOE가 코어에 닿을 때 적용 비율 */
	coreAoeDamageRatio: 0.5,

	/**
	 * 단계별 라운드 — 전체 한 판 약 15분 목표 (10라운드, 라운드당 전투 1분 안팎
	 * + 설치/고민 시간). 강제 종료 타이머는 없다.
	 */
	targetRunSec: 15 * 60,
	spawnIntervalSec: 1.2,
	spawnRingRadius: 66,
	finalWave: 10,
	bossEveryWaves: 5,
	/**
	 * 라운드가 이 시간을 넘기면 압박이 커진다: 스폰 간격 단축 +
	 * 새로 나오는 적 체력/공격 증가 (상한 overtimeMaxBonus).
	 */
	overtimeStartSec: 90,
	overtimeSpawnIntervalMult: 0.55,
	overtimeBonusPer10Sec: 0.03,
	overtimeMaxBonus: 0.3
} as const;

export interface DefenseWavePlan {
	wave: number;
	enemyCount: number;
	/** 예고용 예상 비행 적 수 */
	flyingCount: number;
	/** 스폰 방향 개수 (1→2→3) */
	directionCount: number;
	hasBoss: boolean;
	hpScale: number;
	attackScale: number;
	speedScale: number;
	clearReward: number;
}

/** 웨이브 번호 → 구성/강화 곡선.
 * 난이도 곡선: 적 HP는 이차 곡선으로 올라 타워 강화·진화·카드의 곱셈 성장을
 * 따라잡는다. 최적 플레이 여유율(DPS/HP유입)이 초반 ~2.5에서 후반 2~3으로
 * 수렴하도록 맞췄다 (sim-difficulty.py 검증). 선형 스케일이면 후반이 너무 쉽다. */
export function defenseWavePlan(wave: number): DefenseWavePlan {
	const w = Math.max(1, Math.floor(wave));
	// 전투 12~15분 목표: 총량 16→64, 스폰 간격 1.2초와 함께 라운드 길이를 확보한다.
	const enemyCount = Math.min(16 + (w - 1) * 6, 64);
	const flyingRatio = Math.min(
		DEFENSE.flying.ratioBase + (w - 1) * DEFENSE.flying.ratioPerWave,
		DEFENSE.flying.ratioMax
	);
	return {
		wave: w,
		enemyCount,
		flyingCount: Math.round(enemyCount * flyingRatio),
		directionCount: w >= 6 ? 3 : w >= 3 ? 2 : 1,
		hasBoss: w % DEFENSE.bossEveryWaves === 0,
		hpScale: 1 + (w - 1) * 0.34 + (w - 1) ** 2 * 0.07,
		attackScale: 1 + (w - 1) * 0.1 + (w - 1) ** 2 * 0.008,
		speedScale: Math.min(1 + (w - 1) * 0.03, 1.3),
		clearReward: DEFENSE.waveClearRewardBase + (w - 1) * DEFENSE.waveClearRewardPerWave
	};
}

export function defenseBuildCost(kind: DefenseBuildKind): number {
	if (kind === 'wall') return DEFENSE.wall.cost;
	return DEFENSE.turrets[kind].cost;
}

/** 타워가 해당 적을 공격할 수 있는가 — 지상/대공 필터의 핵심 */
export function turretCanTarget(kind: DefenseTurretKind, isFlying: boolean): boolean {
	if (kind === 'ground') return !isFlying;
	if (kind === 'antiair') return isFlying;
	return true; // hybrid
}

// ── 2D 맵 설치: 격자 스냅 + 배치 검증 (엔진과 설치 UI가 같은 규칙을 쓴다) ──

export interface DefenseTurretDesc {
	id: number;
	kind: DefenseTurretKind;
	level: number;
	evolved: 'ground' | 'air' | null;
	onPad: boolean;
	x: number;
	z: number;
	range: number;
	nextUpgradeCost: number | null;
	canEvolve: boolean;
	refund: number;
}

export interface DefenseWallDesc {
	id: number;
	level: number;
	hpRatio: number;
	ax: number;
	az: number;
	bx: number;
	bz: number;
	nextUpgradeCost: number | null;
	refund: number;
}

export interface DefensePlacementBlocker {
	minX: number;
	maxX: number;
	minZ: number;
	maxZ: number;
	topY: number;
}

export type DefensePlacementReason =
	| 'blocked'
	| 'insufficient'
	| 'cap'
	| 'spacing'
	| 'too-close-core'
	| 'too-far'
	| 'pad-occupied';

/** 벽 세그먼트 양 끝 (중심 + 방향) */
export function defenseWallSegment(
	x: number,
	z: number,
	orientation: DefenseWallOrientation
): { ax: number; az: number; bx: number; bz: number } {
	const half = DEFENSE.wall.length / 2;
	return orientation === 'horizontal'
		? { ax: x - half, az: z, bx: x + half, bz: z }
		: { ax: x, az: z - half, bx: x, bz: z + half };
}

/**
 * 설치 좌표 스냅.
 * - 타워: 패드 근처면 패드 중심, 아니면 gridCell 격자
 * - 벽: 긴 축 방향은 wall.length 간격(끝끼리 이어 붙음), 수직 방향은 gridCell
 */
export function snapDefensePlacement(
	kind: DefenseBuildKind,
	x: number,
	z: number,
	orientation: DefenseWallOrientation
): { x: number; z: number; padIndex: number } {
	const cell = DEFENSE.gridCell;
	if (kind === 'wall') {
		const along = DEFENSE.wall.length;
		return orientation === 'horizontal'
			? { x: Math.round(x / along) * along, z: Math.round(z / cell) * cell, padIndex: -1 }
			: { x: Math.round(x / cell) * cell, z: Math.round(z / along) * along, padIndex: -1 };
	}
	for (let i = 0; i < DEFENSE.pads.length; i++) {
		const pad = DEFENSE.pads[i];
		if (Math.hypot(x - pad.x, z - pad.z) <= DEFENSE.padRadius + cell * 0.5) {
			return { x: pad.x, z: pad.z, padIndex: i };
		}
	}
	return { x: Math.round(x / cell) * cell, z: Math.round(z / cell) * cell, padIndex: -1 };
}

function pointSegmentDistSq(
	px: number,
	pz: number,
	ax: number,
	az: number,
	bx: number,
	bz: number
): { distSq: number; t: number } {
	const abx = bx - ax;
	const abz = bz - az;
	const lenSq = abx * abx + abz * abz;
	const t =
		lenSq < 1e-9
			? 0
			: Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / lenSq));
	const dx = px - (ax + abx * t);
	const dz = pz - (az + abz * t);
	return { distSq: dx * dx + dz * dz, t };
}

/** 두 세그먼트 최소 거리²와, 가장 가까운 점이 양쪽 모두 끝점인지 */
function segmentSegmentDistSq(
	a: { ax: number; az: number; bx: number; bz: number },
	b: { ax: number; az: number; bx: number; bz: number }
): { distSq: number; endpointTouch: boolean } {
	const candidates = [
		{ ...pointSegmentDistSq(a.ax, a.az, b.ax, b.az, b.bx, b.bz), endA: true },
		{ ...pointSegmentDistSq(a.bx, a.bz, b.ax, b.az, b.bx, b.bz), endA: true },
		{ ...pointSegmentDistSq(b.ax, b.az, a.ax, a.az, a.bx, a.bz), endA: false },
		{ ...pointSegmentDistSq(b.bx, b.bz, a.ax, a.az, a.bx, a.bz), endA: false }
	];
	let best = candidates[0];
	for (const c of candidates) if (c.distSq < best.distSq) best = c;
	// 끝점끼리 닿는 경우(모서리/이어 붙이기)는 겹침이 아니다
	const endpointTouch = best.t <= 0.001 || best.t >= 0.999;
	return { distSq: best.distSq, endpointTouch };
}

function segmentsCross(
	a: { ax: number; az: number; bx: number; bz: number },
	b: { ax: number; az: number; bx: number; bz: number }
): boolean {
	const d = (px: number, pz: number, qx: number, qz: number, rx: number, rz: number) =>
		(rx - px) * (qz - pz) - (qx - px) * (rz - pz);
	const d1 = d(b.ax, b.az, b.bx, b.bz, a.ax, a.az);
	const d2 = d(b.ax, b.az, b.bx, b.bz, a.bx, a.bz);
	const d3 = d(a.ax, a.az, a.bx, a.bz, b.ax, b.az);
	const d4 = d(a.ax, a.az, a.bx, a.bz, b.bx, b.bz);
	return (
		((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
	);
}

/**
 * 스냅된 좌표에 설치 가능한지 검증. 가능하면 null, 아니면 거부 사유.
 * 코인/상한까지 포함해 UI 미리보기 색과 엔진 판정이 일치하게 한다.
 */
export function validateDefensePlacement(
	kind: DefenseBuildKind,
	x: number,
	z: number,
	orientation: DefenseWallOrientation,
	turrets: readonly DefenseTurretDesc[],
	walls: readonly DefenseWallDesc[],
	coins: number,
	opts?: { ignoreId?: number; free?: boolean; blockers?: readonly DefensePlacementBlocker[] }
): DefensePlacementReason | null {
	// 이동(free)은 코인·상한 검사를 건너뛰고, 자기 자신(ignoreId)은 겹침으로 치지 않는다
	if (!opts?.free && coins < defenseBuildCost(kind)) return 'insufficient';
	if (Math.hypot(x, z) < DEFENSE.minCoreBuildDistance) return 'too-close-core';
	if (Math.hypot(x, z) > DEFENSE.maxBuildRadius) return 'too-far';
	// 건물/플랫폼 footprint와 겹치는 배치는 금지한다. 구조물 높이는 항상 지면(0)으로
	// 결정되므로 플레이어 위치에 따라 건물 내부/지붕으로 들어가지 않는다.
	for (const b of opts?.blockers ?? []) {
		if (kind === 'wall') {
			const seg = defenseWallSegment(x, z, orientation);
			const pad = 0.6;
			const overlaps =
				Math.max(seg.ax, seg.bx) >= b.minX - pad &&
				Math.min(seg.ax, seg.bx) <= b.maxX + pad &&
				Math.max(seg.az, seg.bz) >= b.minZ - pad &&
				Math.min(seg.az, seg.bz) <= b.maxZ + pad;
			if (overlaps) return 'blocked';
		} else if (
			x >= b.minX - 1.2 &&
			x <= b.maxX + 1.2 &&
			z >= b.minZ - 1.2 &&
			z <= b.maxZ + 1.2
		) {
			return 'blocked';
		}
	}

	if (kind === 'wall') {
		if (!opts?.free && walls.length >= DEFENSE.maxWalls) return 'cap';
		const seg = defenseWallSegment(x, z, orientation);
		// 벽 양 끝도 코어/건설 반경을 침범하면 안 된다
		for (const [ex, ez] of [
			[seg.ax, seg.az],
			[seg.bx, seg.bz]
		]) {
			if (Math.hypot(ex, ez) < DEFENSE.minCoreBuildDistance) return 'too-close-core';
			if (Math.hypot(ex, ez) > DEFENSE.maxBuildRadius) return 'too-far';
		}
		for (const w of walls) {
			if (w.id === opts?.ignoreId) continue;
			if (segmentsCross(seg, w)) return 'spacing';
			const { distSq, endpointTouch } = segmentSegmentDistSq(seg, w);
			if (distSq < DEFENSE.minWallSegmentGap ** 2 && !endpointTouch) return 'spacing';
			// 같은 자리/완전 겹침 (끝점 접촉으로 오판 방지)
			if (distSq < 0.01 && Math.hypot(x - (w.ax + w.bx) / 2, z - (w.az + w.bz) / 2) < 1) {
				return 'spacing';
			}
		}
		for (const t of turrets) {
			if (t.id === opts?.ignoreId) continue;
			const { distSq } = pointSegmentDistSq(t.x, t.z, seg.ax, seg.az, seg.bx, seg.bz);
			if (distSq < DEFENSE.minTurretWallGap ** 2) return 'spacing';
		}
		return null;
	}

	if (!opts?.free && turrets.length >= DEFENSE.maxTurrets) return 'cap';
	const padIdx = DEFENSE.pads.findIndex(
		(p) => Math.hypot(x - p.x, z - p.z) < 0.5
	);
	if (
		padIdx >= 0 &&
		turrets.some(
			(t) => t.id !== opts?.ignoreId && t.onPad && Math.hypot(t.x - x, t.z - z) < 0.5
		)
	) {
		return 'pad-occupied';
	}
	for (const t of turrets) {
		if (t.id === opts?.ignoreId) continue;
		if (Math.hypot(t.x - x, t.z - z) < DEFENSE.minTurretSpacing) return 'spacing';
	}
	for (const w of walls) {
		if (w.id === opts?.ignoreId) continue;
		const { distSq } = pointSegmentDistSq(x, z, w.ax, w.az, w.bx, w.bz);
		if (distSq < DEFENSE.minTurretWallGap ** 2) return 'spacing';
	}
	return null;
}

/** DefenseSystem.snapshot() 결과 */
export interface DefenseSnapshot {
	coins: number;
	coreHp: number;
	coreMaxHp: number;
	turretCount: number;
	maxTurrets: number;
	wallCount: number;
	maxWalls: number;
	turrets: DefenseTurretDesc[];
	walls: DefenseWallDesc[];
	pads: { x: number; z: number; occupied: boolean }[];
	/** 건물/플랫폼 배치 차단 영역 (설치 UI와 엔진이 같은 검증 사용) */
	blockers: DefensePlacementBlocker[];
	/** 타워 사거리 카드 배율 — 배치 고스트 사거리에도 반영 */
	turretRangeMult: number;
	paths: {
		points: { x: number; z: number }[];
		blocked: boolean;
		/** 완전 봉쇄 시 적이 부술 벽 세그먼트 (강조 표시용) */
		breakthrough: { ax: number; az: number; bx: number; bz: number } | null;
	}[];
}

/** GameEngine이 'defense-state' 이벤트로 보내는 전체 상태 */
export interface DefenseHudState extends DefenseSnapshot {
	wave: number;
	finalWave: number;
	phase: DefensePhase;
	view: DefenseViewMode;
	/** 전체 경과 시간(초) — 대기+라운드 포함, 일시정지/카드 선택 제외 */
	elapsedSec: number;
	targetRunSec: number;
	overtime: boolean;
	remaining: number;
	spawnDirs: number[];
	/** 설치 모드 전체 터렛 공격범위 표시 토글 (기본 꺼짐, 모드 전환에도 유지) */
	showRanges: boolean;
	/** 선택한 난이도 (설치 화면 칩 표시용) */
	difficulty: DefenseDifficulty;
	enemyCount: number;
	flyingCount: number;
	hasBoss: boolean;
	player: { x: number; z: number };
}
