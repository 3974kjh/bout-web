/**
 * 하이브리드 코어 디펜스 프로토타입 밸런스 상수.
 * 조정은 이 파일 한곳에서 한다. 서바이벌 모드는 이 값을 쓰지 않는다.
 */

export type GameMode = 'survival' | 'defense';
export type DefenseBuildKind = 'ground' | 'antiair' | 'hybrid' | 'wall';
export type DefenseTurretKind = Exclude<DefenseBuildKind, 'wall'>;

export const DEFENSE = {
	/** 코어 */
	coreMaxHp: 1500,
	coreRadius: 3.2,
	coreRepairCost: 30,
	coreRepairAmount: 180,
	/** 수리는 메카가 코어 근처에 있을 때만 (코어 중심 기준 거리) */
	coreRepairRange: 10,

	/** 경제 (코인) */
	startCoins: 90,
	coinPerKill: 3,
	coinPerKillScaleBonus: 2, // 큰 적(scale>=1.7) 추가
	coinPerBossKill: 80,
	waveClearRewardBase: 40,
	waveClearRewardPerWave: 12,
	noDamageBonus: 25,

	/** 건설 — 메카 위치/바로 앞에만 설치 (원격 배치 금지) */
	buildFrontOffset: 2.1,
	wallFrontOffset: 2.7,
	buildCooldownSec: 0.7,
	maxTurrets: 8,
	maxWalls: 12,
	minTurretSpacing: 4.2,
	minWallCenterSpacing: 4.2,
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
			splashRadius: 3.2,
			/** 범위 피해 비율 (직격 대상 제외 주변 적) */
			splashDamageRatio: 0.6,
			slowFactor: 1,
			slowDurationMs: 0,
			chainCount: 0,
			chainRange: 0,
			chainDamageRatio: 0,
			color: 0xff8830
		},
		/** 대공 전용: 연사 빠름 + 사거리 김 */
		antiair: {
			cost: 45,
			/** 가장 긴 사거리 — 코어 근처에서 넓은 하늘 커버 */
			range: 33,
			damage: 13,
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
		{ damageMult: 1.55, rangeMult: 1.22, upgradeCost: 40 },
		{ damageMult: 2.3, rangeMult: 1.48, upgradeCost: 75 }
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
		groundDamageMult: 1.25,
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
		ratioBase: 0.08,
		ratioPerWave: 0.03,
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
			{ maxHp: 420, upgradeCost: 0, heightMult: 1, thicknessMult: 1 },
			{ maxHp: 950, upgradeCost: 35, heightMult: 1.35, thicknessMult: 1.5 },
			{ maxHp: 1800, upgradeCost: 70, heightMult: 1.7, thicknessMult: 2.1 }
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

	/** 회수(철거) — 메카가 근처에 있을 때만, 남은 체력 비율 비례 환급 */
	reclaimRange: 6.5,
	/** 웨이브 중 환급 상한 (구매가 대비) — 무한 재배치 악용 방지 */
	reclaimRefundRatio: 0.7,
	/** 준비 단계 환급 비율 — 재배치 부담 완화 */
	reclaimRefundRatioPrep: 0.95,

	/** 적 타겟팅 */
	hunterRatio: 0.25,
	/** 코어 근접 공격 초당 피해 = 적 attack × 이 값 */
	coreMeleeDpsPerAttack: 0.85,
	coreBossDpsPerAttack: 1.4,
	/** 보스 AOE가 코어에 닿을 때 적용 비율 */
	coreAoeDamageRatio: 0.5,

	/** 단계별 웨이브 */
	firstPrepSec: 20,
	prepSec: 15,
	spawnIntervalSec: 0.75,
	spawnRingRadius: 66,
	finalWave: 10,
	bossEveryWaves: 5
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

/** 웨이브 번호 → 구성/강화 곡선. 최소 5웨이브 이상 성립하도록 완만하게 오른다. */
export function defenseWavePlan(wave: number): DefenseWavePlan {
	const w = Math.max(1, Math.floor(wave));
	const enemyCount = Math.min(14 + (w - 1) * 6, 64);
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
		hpScale: 1 + (w - 1) * 0.2,
		attackScale: 1 + (w - 1) * 0.1,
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
