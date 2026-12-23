import * as THREE from 'three';
import { get } from 'svelte/store';
import { inputSettings } from '$lib/stores/inputSettings';
import { InputManager } from './InputManager';
import { getQualityProfile, type QualityProfile } from './qualityProfile';
import { resetVirtualInput } from '../bridge/virtualInput';
import { CameraController } from './CameraController';
import { Player } from '../entities/Player';
import { Monster } from '../entities/Monster';
import { Projectile } from '../entities/Projectile';
import { ProjectilePool } from '../entities/projectilePool';
import { perfSnapshot } from '../debug/perfStats';
import { ExpShardManager } from '../entities/ExpShardManager';
import { PlatformHealthPotion, PlatformCardCache } from '../entities/PlatformLoot';
import { CombatSystem } from '../systems/CombatSystem';
import { LevelSystem } from '../systems/LevelSystem';
import { WaveSystem } from '../systems/WaveSystem';
import { DefenseSystem } from '../systems/DefenseSystem';
import {
	DEFENSE,
	DEFENSE_DIFFICULTIES,
	defenseDifficultyScale,
	defenseWavePlan,
	type DefenseDifficulty,
	type DefenseBuildKind,
	type DefensePhase,
	type DefenseViewMode,
	type DefenseWallOrientation,
	type GameMode
} from '../constants/DefenseConfig';
import { calculateStats } from '../systems/PartsSystem';
import { applyUpgrade, getRandomCards } from '../systems/UpgradeSystem';
import { missileColorForSkin } from '../shopSettings';
import { getShopSettingsForGame, refreshShopSettingsForGame } from '../shopGameCache';
import { TrainingPlanet } from '../stages/TrainingPlanet';
import { DamageNumbers } from '../ui/DamageNumbers';
import { EventBus } from '../bridge/EventBus';
import type { MechParts, MonsterConfig } from '$lib/domain/types';
import {
	BACKGROUND_IMAGE_COUNT,
	BACKGROUND_PLANE_SUBDIV,
	BACKGROUND_TEXTURE_REPEAT,
	computeRunScore,
	lateGameBrutality,
	visualThemeImageIndexFromForm,
	VICTORY_SURVIVAL_SECONDS
} from '../constants/GameConfig';
import { formForLevel } from '../entities/MechModel';
import { playPlayerMissile } from '$lib/audio/sfx';

/** 배경 4분면 쿼드를 카메라 앞에 둘 거리 */
const BACKGROUND_QUAD_DISTANCE = 200;

/** 킬 이펙트 구체 — 지오 공유(2단계), 머티리얼은 인스턴스별 dispose */
const KILL_EFFECT_SPHERE_SHARED = new THREE.SphereGeometry(0.6, 8, 8);

type BossAoeKind = NonNullable<MonsterConfig['bossAnimalType']>;

export type GameEngineOptions = {
	/** 첫 `renderer.render` 직후 1회 — 초기 로딩 UI 해제용 */
	onFirstFrameRendered?: () => void;
	/** 기본값 survival. defense는 코어 디펜스 프로토타입 */
	mode?: GameMode;
	/** 디펜스 난이도 (기본 중간). 재시작해도 유지된다 */
	difficulty?: DefenseDifficulty;
};

export class GameEngine {
	private readonly quality: Readonly<QualityProfile> = getQualityProfile();
	private renderer: THREE.WebGLRenderer;
	private scene: THREE.Scene;
	private camera: THREE.PerspectiveCamera;
	private clock: THREE.Clock;

	private input: InputManager;
	private camCtrl: CameraController;
	private damageNumbers!: DamageNumbers;
	private player!: Player;
	private monsters: Monster[] = [];
	private projectiles: Projectile[] = [];      // 적 발사체
	private playerProjectiles: Projectile[] = []; // 플레이어 자동 미사일
	private expShardManager!: ExpShardManager;

	private stage!: TrainingPlanet;
	private combat!: CombatSystem;
	private waveSystem!: WaveSystem;
	private levelSystem!: LevelSystem;

	// ── 코어 디펜스 모드 상태 (서바이벌에서는 defense=null) ──
	private readonly mode: GameMode;
	private readonly defenseDifficulty: DefenseDifficulty;
	private defense: DefenseSystem | null = null;
	/** waiting: 라운드 대기(시간 제한 없음, 시작 버튼으로만 진행) / wave: 라운드 진행 */
	private defensePhase: DefensePhase = 'waiting';
	/** 대기 상태 보기: map=2D 설치, enter=3D 진입. 라운드 중에는 3D 전투 고정 */
	private defenseView: DefenseViewMode = 'map';
	private defenseWave = 1;
	/** 전체 플레이 경과 시간(초) — 대기+라운드 포함, 일시정지/카드 선택 제외. 15분 목표 표시용 */
	private defenseElapsedSec = 0;
	/** 현재 라운드 진행 시간(초) — overtime 압박 판정용 */
	private defenseRoundSec = 0;
	private spawnQueue = 0;
	private defenseFlyingQueue: boolean[] = [];
	private defenseSpawnDirQueue: number[] = [];
	private defenseOvertimeStacks = 0;
	private defenseHealthSupplySpawned = 0;
	private defenseCardSupplySpawned = 0;
	private spawnTimer = 0;
	private bossPending = false;
	private bossSpawnTimer = 0;
	private spawnDirs: number[] = [];
	private waveCoreHpAtStart: number = DEFENSE.coreMaxHp;
	private defenseStateTimer = 0;
	/** 설치 모드 전체 터렛 공격범위 표시 토글 (기본 꺼짐, 모드 전환에도 유지) */
	private defenseShowRanges = false;
	/** 설치 모드 탑다운 직교 카메라 — 실제 3D 씬을 위에서 내려다본다 */
	private defenseMapCamera = new THREE.OrthographicCamera(-90, 90, 90, -90, 1, 420);
	/** 설치 오버레이가 알려주는 화면 변환 (px/월드유닛, 맵 중심 화면좌표, 뷰 크기) */
	private defenseMapViewParams: {
		scale: number;
		cx: number;
		cy: number;
		viewW: number;
		viewH: number;
	} | null = null;
	private defenseMapRendering = false;
	private prevSceneBackground: THREE.Scene['background'] = null;

	private isGameOver = false;
	private isLevelUpPaused = false;
	private isEscapePaused = false;
	private playerFireTimer = 0;
	private minimapTimer = 0;

	// 킬 연속 처치
	private killStreak = 0;
	private killStreakTimer = 0;       // 연속 처치 리셋 타이머 (ms)
	private killEffects: { mesh: THREE.Mesh; life: number }[] = [];
	private missileHitEffects: { mesh: THREE.Mesh; life: number }[] = [];
	/** 하이브리드 타워 전기 연쇄 이펙트 */
	private chainEffects: { line: THREE.Line; life: number }[] = [];
	private normalMonsterKills = 0;
	private bossKillsByType: Record<BossAoeKind, number> = {
		bear: 0,
		wolf: 0,
		dragon: 0,
		tiger: 0,
		ironlord: 0
	};
	private survivalTime = 0;
	private survivalEmitTimer = 0;

	// 발판 루트: 주기적 스폰
	private platformHealthPotions: PlatformHealthPotion[] = [];
	private platformCardCaches: PlatformCardCache[] = [];
	private platformHealthSpawnAcc = 0;
	private platformHealthNextIn = 26 + Math.random() * 10;
	private platformCardSpawnAcc = 0;
	private platformCardNextIn = 28 + Math.random() * 10;

	private playerMissileColor = 0x00ccff;
	private favoredCardIds: string[] = [];

	/** 분리 연산·투사체 광역판정 등에 재사용 (프레임당 GC 감소) */
	private readonly _scratchPrevProj = new THREE.Vector3();
	private readonly _scratchTargetPt = new THREE.Vector3();
	private aliveMonsterScratch: Monster[] = [];
	private simFrame = 0;
	private separateCellBuckets = new Map<string, number[]>();
	private separateBucketPool: number[][] = [];
	private monsterProjCellBuckets = new Map<string, number[]>();
	private monsterProjBucketPool: number[][] = [];

	private projectilePool = new ProjectilePool();
	/** URL `?perf=1` — 0단계 기준선 샘플링 */
	private perfSampling = false;
	private perfFrameCounter = 0;
	private perfDtAccum = 0;
	/** 3단계: 레벨업/ESC 일시정지 중 격프레임 렌더로 GPU 부하 완화 */
	private renderSeq = 0;

	// 보스 AOE: 고정 외곽 링 + 중심에서 바깥으로 채워지는 원, 타격 시 보스별 연출
	private aoeEffects: Array<{
		rim: THREE.Mesh;
		fillDisc: THREE.Mesh;
		maxR: number;
		fillMs: number;
		damage: number;
		kind: BossAoeKind;
		elapsed: number;
		hasDamaged: boolean;
		fadeTimer: number;
	}> = [];

	private bossStrikeAnims: Array<{
		kind: BossAoeKind;
		meshes: THREE.Mesh[];
		lights: THREE.PointLight[];
		t: number;
		groundY: number;
		cx: number;
		cz: number;
		r: number;
		bearExtra?: {
			phase: 'fall' | 'impact';
			impactT: number;
			hist: THREE.Vector3[];
		};
	}> = [];

	// 동적 해상도 (모바일): 프레임 시간 이동평균으로 렌더 스케일 조절
	private renderScale = 1;
	private frameMsEma = 16.7;
	private dynResCooldownMs = 0;
	private dynResGoodWindows = 0;
	private lastFrameAt = 0;

	private animId = 0;
	private container: HTMLElement;
	private onFirstFrameRendered?: () => void;
	private firstFrameRenderedEmitted = false;
	private firstFrameNotifyRaf = 0;

	private backgroundTexture: THREE.Texture | null = null;
	private backgroundImageIndex = 0;
	private backgroundLoadingIndex = 0;
	private backgroundQuadGroup: THREE.Group | null = null;

	// 핸들러 바인딩
	private restartHandler = (): void => {
		void this.restart();
	};
	private resizeRaf = 0;
	/** resize·orientationchange·visualViewport가 회전 시 연달아 발화하므로 프레임당 1회로 합친다 */
	private resizeHandler = (): void => {
		if (this.resizeRaf) return;
		this.resizeRaf = requestAnimationFrame(() => {
			this.resizeRaf = 0;
			this.onResize();
		});
	};
	private bossDefeatedHandler = (): void => this.onBossDefeated();
	private upgradeChosenHandler = (...args: unknown[]): void => {
		const d = args[0] as { id: string };
		applyUpgrade(this.player.upgrades, d.id);
		this.player.applyMaxHpUpgrade();
		this.player.applyPendingHeal();
		this.isLevelUpPaused = false;
		this.emitExpUpdate();
		EventBus.emit('upgrade-picked', { id: d.id });
	};
	private enemyProjectileHandler = (...args: unknown[]): void => {
		const d = args[0] as { pos: THREE.Vector3; dir: THREE.Vector3; damage: number; speed: number };
		const t = Math.max(0, this.survivalTime);
		const timeScale =
			this.mode === 'defense' ? 1 : 1 + 0.55 * Math.min(t / VICTORY_SURVIVAL_SECONDS, 1);
		const brutal =
			this.mode === 'defense'
				? { enemyProjectileSpeedMul: 1 }
				: lateGameBrutality(this.levelSystem.level);
		const spd = d.speed * timeScale * brutal.enemyProjectileSpeedMul;
		this.projectiles.push(
			this.projectilePool.acquireEnemy(this.scene, d.pos.clone(), d.dir.clone(), spd, d.damage)
		);
	};
	private playerHitHandler = (): void => {
		this.camCtrl.shake(0.28, 180);
	};
	private boundaryFallShakeHandler = (): void => {
		this.camCtrl.shake(0.42, 340);
	};
	private pauseSetHandler = (...args: unknown[]): void => {
		this.isEscapePaused = !!(args[0] as { paused: boolean }).paused;
	};
	/** 설치/회수/강화/수리는 대기 상태 2D 맵에서만. 라운드 중에는 전부 금지 */
	private defenseWaitingGuard(): boolean {
		if (!this.defense || this.isGameOver || this.isEscapePaused || this.isLevelUpPaused) {
			return false;
		}
		if (this.defensePhase !== 'waiting' || this.defenseView !== 'map') {
			// 라운드 진행 중·맵 진입(3D) 모드에서는 건설/강화/제거/이동 전부 금지.
			// 오직 라운드 종료 후 대기 상태의 설치 모드에서만 가능하다.
			EventBus.emit('defense-feedback', { kind: 'waiting-only' });
			return false;
		}
		return true;
	}
	private defenseBuildAtHandler = (...args: unknown[]): void => {
		if (!this.defenseWaitingGuard()) return;
		const d = args[0] as {
			kind: DefenseBuildKind;
			x: number;
			z: number;
			orientation: DefenseWallOrientation;
		};
		this.defense!.tryBuildAt(d.kind, d.x, d.z, d.orientation, this.groundYAt);
		this.emitDefenseState();
	};
	private defenseRepairHandler = (): void => {
		if (!this.defenseWaitingGuard()) return;
		this.defense!.tryRepair();
		this.emitDefenseState();
	};
	private defenseReclaimHandler = (...args: unknown[]): void => {
		if (!this.defenseWaitingGuard()) return;
		this.defense!.tryReclaimById((args[0] as { id: number }).id);
		this.emitDefenseState();
	};
	private defenseUpgradeHandler = (...args: unknown[]): void => {
		if (!this.defenseWaitingGuard()) return;
		this.defense!.tryUpgradeById((args[0] as { id: number }).id);
		this.emitDefenseState();
	};
	private defenseEvolveHandler = (...args: unknown[]): void => {
		if (!this.defenseWaitingGuard()) return;
		const d = args[0] as { id: number; mode: 'ground' | 'air' };
		this.defense!.tryEvolveById(d.id, d.mode);
		this.emitDefenseState();
	};
	private defenseMoveHandler = (...args: unknown[]): void => {
		if (!this.defenseWaitingGuard()) return;
		const d = args[0] as {
			id: number;
			x: number;
			z: number;
			orientation: DefenseWallOrientation;
		};
		this.defense!.tryMoveById(d.id, d.x, d.z, d.orientation, this.groundYAt);
		this.emitDefenseState();
	};
	/** 설치 오버레이의 줌/팬/크기 → 탑다운 카메라 프러스텀 동기화 */
	private defenseMapViewHandler = (...args: unknown[]): void => {
		this.defenseMapViewParams = args[0] as typeof this.defenseMapViewParams;
	};
	private defenseMapHoverHandler = (...args: unknown[]): void => {
		if (!this.defense) return;
		const d = args[0] as Parameters<DefenseSystem['setGhost']>[0];
		const active =
			this.defensePhase === 'waiting' && this.defenseView === 'map' ? d : null;
		this.defense.setGhost(active, this.groundYAt);
	};
	private defenseMapSelectHandler = (...args: unknown[]): void => {
		if (!this.defense) return;
		this.defense.setGuideSelection(
			args[0] as { type: 'turret' | 'wall' | 'core'; id: number } | null
		);
		if (this.defensePhase === 'waiting' && this.defenseView === 'map') {
			this.emitDefenseState();
		}
	};
	/** 설치 모드 전체 공격범위 표시 토글 — 상태는 엔진이 보유해 모드를 오가도 유지 */
	private defenseShowRangesHandler = (...args: unknown[]): void => {
		if (!this.defense) return;
		this.defenseShowRanges = !!(args[0] as { show: boolean }).show;
		this.defense.setShowAllRanges(this.defenseShowRanges);
		this.emitDefenseState();
	};
	private defenseViewModeHandler = (...args: unknown[]): void => {
		if (!this.defense || this.isGameOver || this.defensePhase !== 'waiting') return;
		this.defenseView = (args[0] as { view: DefenseViewMode }).view;
		this.emitDefenseState();
	};
	/** 라운드 시작 — 버튼을 눌러야만 진행된다 (연타/자동 진행 방지) */
	private defenseStartRoundHandler = (): void => {
		if (
			!this.defense ||
			this.isGameOver ||
			this.isEscapePaused ||
			this.isLevelUpPaused ||
			this.defensePhase !== 'waiting'
		) {
			return;
		}
		const plan = defenseWavePlan(this.defenseWave);
		this.defensePhase = 'wave';
		this.defenseView = 'enter';
		this.defenseRoundSec = 0;
		this.spawnQueue = plan.enemyCount;
		this.defenseFlyingQueue = Array.from({ length: plan.enemyCount }, (_, i) => i < plan.flyingCount);
		this.defenseSpawnDirQueue = Array.from(
			{ length: plan.enemyCount },
			(_, i) => this.spawnDirs[i % Math.max(1, this.spawnDirs.length)] ?? 0
		);
		for (const queue of [this.defenseFlyingQueue, this.defenseSpawnDirQueue]) {
			for (let i = queue.length - 1; i > 0; i--) {
				const j = Math.floor(Math.random() * (i + 1));
				[queue[i], queue[j]] = [queue[j], queue[i]];
			}
		}
		this.defenseOvertimeStacks = 0;
		this.defenseHealthSupplySpawned = 0;
		this.defenseCardSupplySpawned = 0;
		for (const pot of this.platformHealthPotions) pot.dispose();
		for (const cache of this.platformCardCaches) cache.dispose();
		this.platformHealthPotions = [];
		this.platformCardCaches = [];
		this.spawnTimer = 0;
		this.bossPending = plan.hasBoss;
		this.bossSpawnTimer = 6;
		this.waveCoreHpAtStart = this.defense.coreHp;
		this.defense.showSpawnGuides(this.spawnDirs);
		EventBus.emit('defense-wave-start', {
			wave: this.defenseWave,
			spawnDirs: [...this.spawnDirs]
		});
		this.emitDefenseState();
	};
	private groundYAt = (_x: number, _z: number): number => 0;

	constructor(container: HTMLElement, options?: GameEngineOptions) {
		this.container = container;
		this.onFirstFrameRendered = options?.onFirstFrameRendered;
		this.mode = options?.mode ?? 'survival';
		this.defenseDifficulty = options?.difficulty ?? 'normal';

		this.renderer = new THREE.WebGLRenderer({
			antialias: this.quality.antialias,
			powerPreference: 'high-performance'
		});
		/** 레티나 과부하 방지 — 모바일 프로필은 상한이 더 낮고 동적 해상도가 추가로 조절 */
		this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, this.quality.maxPixelRatio));
		this.renderer.setSize(container.clientWidth, container.clientHeight);
		this.renderer.shadowMap.enabled = this.quality.shadowsEnabled;
		this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
		this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
		this.renderer.toneMappingExposure = 1.1;
		container.appendChild(this.renderer.domElement);

		this.scene = new THREE.Scene();
		this.scene.fog = new THREE.Fog(0x8fb0cc, 130, 220);

		this.camera = new THREE.PerspectiveCamera(62, container.clientWidth / container.clientHeight, 0.1, 260);
		this.camera.position.set(0, 26, 20);

		this.clock = new THREE.Clock();
		this.input = new InputManager();
		this.camCtrl = new CameraController(this.camera);
		this.damageNumbers = new DamageNumbers(container, this.camera, this.renderer.domElement, this.quality.maxDamageNumbers);

		this.setupLights();
		this.initGame();
		this.applyDifficultyTheme(this.waveSystem.diffTier);
		this.syncVisualThemeTextures();

		window.addEventListener('resize', this.resizeHandler);
		window.addEventListener('orientationchange', this.resizeHandler);
		window.visualViewport?.addEventListener('resize', this.resizeHandler);
		EventBus.on('restart-game', this.restartHandler);
		EventBus.on('boss-defeated', this.bossDefeatedHandler);
		EventBus.on('enemy-projectile', this.enemyProjectileHandler);
		EventBus.on('upgrade-chosen', this.upgradeChosenHandler);
		EventBus.on('player-hit', this.playerHitHandler);
		EventBus.on('player-boundary-fall', this.boundaryFallShakeHandler);
		EventBus.on('game-pause-set', this.pauseSetHandler);
		EventBus.on('defense-build-at', this.defenseBuildAtHandler);
		EventBus.on('defense-repair', this.defenseRepairHandler);
		EventBus.on('defense-reclaim', this.defenseReclaimHandler);
		EventBus.on('defense-upgrade', this.defenseUpgradeHandler);
		EventBus.on('defense-evolve', this.defenseEvolveHandler);
		EventBus.on('defense-move', this.defenseMoveHandler);
		EventBus.on('defense-map-view', this.defenseMapViewHandler);
		EventBus.on('defense-map-hover', this.defenseMapHoverHandler);
		EventBus.on('defense-map-select', this.defenseMapSelectHandler);
		EventBus.on('defense-show-ranges', this.defenseShowRangesHandler);
		EventBus.on('defense-view-mode', this.defenseViewModeHandler);
		EventBus.on('defense-start-round', this.defenseStartRoundHandler);
		if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('perf') === '1') {
			this.perfSampling = true;
		}
		this.onResize(); // 초기 세로/가로 비율에 맞는 FOV·픽셀 비율 적용
		this.animate();
	}

	private setupLights(): void {
		this.scene.add(new THREE.AmbientLight(0xffeedd, 1.6));
		this.scene.add(new THREE.HemisphereLight(0x88aadd, 0xbbaa88, 1.0));

		const dir = new THREE.DirectionalLight(0xffffff, 2.2);
		dir.position.set(15, 30, 15);
		dir.castShadow = this.quality.shadowsEnabled;
		/** 2048 대비 GPU 부하 완화 — 실루엣 품질과 트레이드오프 */
		dir.shadow.mapSize.set(1024, 1024);
		const sc = dir.shadow.camera;
		sc.left = -95;
		sc.right = 95;
		sc.top = 95;
		sc.bottom = -95;
		sc.near = 0.15;
		sc.far = 260;
		sc.updateProjectionMatrix();
		dir.shadow.bias = -0.00022;
		dir.shadow.normalBias = 0.035;
		this.scene.add(dir);
	}

	private initGame(): void {
		this.isGameOver = false;
		this.isLevelUpPaused = false;
		this.isEscapePaused = false;
		this.playerFireTimer = 0;

		this.stage = new TrainingPlanet(this.scene);

		const shop = getShopSettingsForGame();
		this.playerMissileColor = missileColorForSkin(shop.missileSkinId);
		this.favoredCardIds = [...shop.favoredCardIds];

		const emptyParts: MechParts = { head: null, body: null, arm: null, leg: null, weapon: null };
		const stats = calculateStats(shop.mechBase, emptyParts);
		this.player = new Player(
			this.scene,
			new THREE.Vector3(0, 0, this.mode === 'defense' ? 12 : 20),
			stats,
			shop.mechBase
		);

		this.monsters = [];
		this.projectiles = [];
		this.playerProjectiles = [];
		this.expShardManager = new ExpShardManager(this.scene);
		this.killEffects = [];
		this.missileHitEffects = [];
		this.killStreak = 0;
		this.killStreakTimer = 0;
		this.waveSystem = new WaveSystem(this.quality.maxAliveMonsters);
		this.levelSystem = new LevelSystem();
		this.survivalTime = 0;
		this.survivalEmitTimer = 0;
		this.platformHealthSpawnAcc = 0;
		this.platformHealthNextIn = 26 + Math.random() * 10;
		this.platformCardSpawnAcc = 0;
		this.platformCardNextIn = 28 + Math.random() * 10;

		if (this.mode === 'defense') {
			this.defense = new DefenseSystem(
				this.scene,
				(origin, target, damage, speed, kind, level, evolved) => {
					const cfg = DEFENSE.turrets[kind];
					const aimY = 1.0 + 0.5 * target.config.scale;
					const dir = new THREE.Vector3(
						target.group.position.x - origin.x,
						target.group.position.y + aimY - origin.y,
						target.group.position.z - origin.z
					).normalize();
					const proj = new Projectile(
						this.scene,
						origin.clone(),
						dir,
						speed,
						damage,
						cfg.color,
						true,
						0,
						0.9,
						target.group
					);
					// 타워 개념: 지상=범위, 대공=감속, 하이브리드=전기 연쇄
					// 강화 단계마다 개념 효과도 강해진다
					proj.splashRadius =
						cfg.splashRadius > 0
							? (cfg.splashRadius + (level - 1) * 0.6) *
								(evolved === 'ground' ? DEFENSE.evolution.groundSplashMult : 1)
							: 0;
					proj.splashDamageRatio = cfg.splashDamageRatio;
					proj.slowFactor =
						evolved === 'air'
							? DEFENSE.evolution.airSlowFactor
							: Math.max(0.3, cfg.slowFactor - (level - 1) * 0.07);
					proj.slowDurationMs = cfg.slowDurationMs + (level - 1) * 300;
					proj.chainCount = cfg.chainCount > 0 ? cfg.chainCount + (level >= 3 ? 1 : 0) : 0;
					proj.chainRange = cfg.chainRange;
					proj.chainDamageRatio = cfg.chainDamageRatio;
					proj.source = 'turret';
					proj.targetFlying = kind === 'ground' ? false : kind === 'antiair' ? true : null;
					this.playerProjectiles.push(proj);
				},
				this.stage.structureBlockers()
			);
			this.defense.coinMult = DEFENSE_DIFFICULTIES[this.defenseDifficulty].coinMult;
			this.defensePhase = 'waiting';
			this.defenseView = 'map';
			this.defenseWave = 1;
			this.defenseElapsedSec = 0;
			this.defenseRoundSec = 0;
			this.spawnQueue = 0;
			this.bossPending = false;
			this.spawnDirs = this.pickSpawnDirs(defenseWavePlan(1).directionCount);
			this.waveCoreHpAtStart = this.defense.coreHp;
			this.defenseStateTimer = 0;
			this.defenseShowRanges = false;
			this.player.upgrades.missileDamage = 12;
			this.player.upgrades.fireRateMs = 1250;
		} else {
			this.defense = null;
		}

		// 초기 웨이브 몬스터 (디펜스는 대기 상태 → 라운드 시작 버튼으로 진입)
		const initialConfigs: MonsterConfig[] = this.mode === 'defense' ? [] : [
			{ name: '베타 머신', hp: 35, attack: 10, defense: 3, speed: 3.8, detectionRange: 22, attackRange: 2.5, bodyColor: 0xcc6611, accentColor: 0xeeaa44, scale: 1.15 },
			{ name: '베타 머신', hp: 35, attack: 10, defense: 3, speed: 3.8, detectionRange: 22, attackRange: 2.5, bodyColor: 0xcc6611, accentColor: 0xeeaa44, scale: 1.15 },
			{ name: '알파 머신', hp: 30, attack: 12, defense: 2, speed: 5.0, detectionRange: 26, attackRange: 2.2, bodyColor: 0xaa1111, accentColor: 0x222222, scale: 1.1 },
		];
		for (const cfg of initialConfigs) this.spawnMonster(cfg);

		this.combat = new CombatSystem(this.player, this.monsters);

		EventBus.on('boss-aoe-request', this.onBossAoeRequest);

		EventBus.emit('survival-time-update', { seconds: 0 });
		EventBus.emit('monster-count-update', { remaining: this.monsters.length, total: 0 });
		this.normalMonsterKills = 0;
		this.bossKillsByType = { bear: 0, wolf: 0, dragon: 0, tiger: 0, ironlord: 0 };
		this.emitKillStats();
		// HUD·난이도용 levelSystem.level 과 3D 진화 단계(Player) 동기화
		this.player.setLevel(this.levelSystem.level);
		this.emitExpUpdate();
		if (this.defense) this.emitDefenseState();
	}

	/**
	 * 라운드마다 적 진입 시작 위치(방향)를 랜덤으로 정한다.
	 * 대기(설치) 상태에서 미리 확정돼 예고(마커·레이저 경로·방향 표시)에 반영되고,
	 * 라운드 시작 시점에는 바뀌지 않는다. 직전 라운드 방향과 너무 가까우면
	 * (약 50° 이내) 다시 뽑아 체감상 같은 방향 반복을 피한다.
	 */
	private pickSpawnDirs(count: number): number[] {
		const prev = this.spawnDirs;
		const angDist = (a: number, b: number) => {
			const d = Math.abs(((a - b) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
			return Math.min(d, Math.PI * 2 - d);
		};
		let dirs: number[] = [];
		for (let attempt = 0; attempt < 12; attempt++) {
			const base = Math.random() * Math.PI * 2;
			dirs = [];
			for (let i = 0; i < count; i++) {
				dirs.push(base + (i * Math.PI * 2) / count + (Math.random() - 0.5) * 0.5);
			}
			if (prev.length === 0 || dirs.every((d) => prev.every((pd) => angDist(d, pd) > 0.9))) {
				break;
			}
		}
		return dirs;
	}


	/**
	 * 설치 오버레이의 화면 변환과 탑다운 카메라를 일치시킨다.
	 * 오버레이: sx = cx + x*scale, sy = cy + z*scale (북쪽 -Z가 화면 위).
	 */
	private syncDefenseMapCamera(): void {
		const cam = this.defenseMapCamera;
		const v = this.defenseMapViewParams;
		let halfW = 90;
		let halfH = 90;
		let camX = 0;
		let camZ = 0;
		if (v && v.scale > 0 && v.viewW > 0 && v.viewH > 0) {
			halfW = v.viewW / (2 * v.scale);
			halfH = v.viewH / (2 * v.scale);
			camX = (v.viewW / 2 - v.cx) / v.scale;
			camZ = (v.viewH / 2 - v.cy) / v.scale;
		}
		cam.left = -halfW;
		cam.right = halfW;
		cam.top = halfH;
		cam.bottom = -halfH;
		cam.up.set(0, 0, -1);
		cam.position.set(camX, 180, camZ);
		cam.lookAt(camX, 0, camZ);
		cam.updateProjectionMatrix();
	}

	private emitDefenseState(): void {
		if (!this.defense) return;
		const plan = defenseWavePlan(this.defenseWave);
		if (this.defensePhase === 'waiting' && this.defenseView === 'map') {
			this.defense.refreshGuides(this.spawnDirs, plan.flyingCount);
		} else {
			this.defense.hideGuides();
		}
		EventBus.emit('defense-state', {
			...this.defense.snapshot(this.defensePhase === 'waiting' ? this.spawnDirs : null),
			wave: this.defenseWave,
			finalWave: DEFENSE.finalWave,
			phase: this.defensePhase,
			view: this.defenseView,
			elapsedSec: Math.floor(this.defenseElapsedSec),
			targetRunSec: DEFENSE.targetRunSec,
			overtime:
				this.defensePhase === 'wave' && this.defenseRoundSec >= DEFENSE.overtimeStartSec,
			remaining:
				this.defensePhase === 'wave'
					? this.spawnQueue + (this.bossPending ? 1 : 0) + this.combat.aliveCount()
					: 0,
			spawnDirs: [...this.spawnDirs],
			showRanges: this.defenseShowRanges,
			difficulty: this.defenseDifficulty,
			enemyCount: plan.enemyCount,
			flyingCount: plan.flyingCount,
			hasBoss: plan.hasBoss,
			player: { x: this.player.group.position.x, z: this.player.group.position.z }
		});
	}

	private emitKillStats(): void {
		EventBus.emit('kill-stats-update', {
			normal: this.normalMonsterKills,
			bosses: { ...this.bossKillsByType }
		});
	}

	// ─── 메인 루프 ──────────────────────────────────────────────────────────────

	private animate = (): void => {
		this.animId = requestAnimationFrame(this.animate);
		this.updateDynamicResolution();
		try {
			const dt = Math.min(this.clock.getDelta(), 0.05);
			this.renderSeq++;

			if (!this.isGameOver && !this.isLevelUpPaused && !this.isEscapePaused) {
				this.simFrame++;
				// 디펜스 대기 상태: 2D 설치 모드에서는 메카/전투를 멈추고,
				// 맵 진입 모드에서는 적 없이 돌아다니기만 한다. 라운드 시작 전 자동 진행 없음.
				const defenseWaiting = !!this.defense && this.defensePhase === 'waiting';
				const defenseMapView = defenseWaiting && this.defenseView === 'map';
				this.input.update(get(inputSettings));
				if (!defenseMapView) this.player.update(dt, this.input, this.stage);

				// 생존 시간 적산 + HUD emit (500ms 주기) — 디펜스 대기 시간은 제외
				if (!defenseWaiting) {
					this.survivalTime += dt;
					this.survivalEmitTimer += dt * 1000;
					if (this.survivalEmitTimer >= this.quality.survivalEmitIntervalMs) {
						this.survivalEmitTimer -= this.quality.survivalEmitIntervalMs;
						EventBus.emit('survival-time-update', { seconds: this.survivalTime });
					}
				}

				let mi = 0;
				for (const m of this.monsters) {
					if (!m.isDead()) {
						if (this.defense) {
							const target =
								m.defenseTarget === 'core'
									? this.defense.corePos
									: this.player.group.position;
							const waypoint = this.defense.steerWaypoint(
								m,
								target,
								m.defenseTarget === 'core'
							);
							m.update(dt, waypoint, this.stage, this.simFrame + mi, {
								attackRange:
									m.defenseTarget === 'core' && !m.config.isRanged
										? DEFENSE.coreRadius + m.config.attackRange * 0.7
										: undefined,
								stuckEscapeMode: this.defense.isAttackingWall(m) ? 'none' : 'sidestep',
								canRangedAttack: !this.defense.hasWallBetween(
									m.group.position.x,
									m.group.position.z,
									target.x,
									target.z
								),
								allowBossRangedAttack: true
							});
						} else {
							m.update(dt, this.player.group.position, this.stage, this.simFrame + mi);
						}
						mi++;
					}
				}

				if (!defenseWaiting) this.combat.update();
				if (this.defense) this.updateDefense(dt);
				if (!defenseWaiting) {
					this.updateAutoFire(dt);
					this.updatePlayerProjectiles(dt);
					this.updateEnemyProjectiles(dt);
				}
				// 경험치 조각은 맵 진입 모드에서 돌아다니며 주울 수 있다
				if (!defenseMapView) this.updateExpShards(dt);
				if (!defenseWaiting) {
					this.updatePlatformLoot(dt);
					this.handleDeaths();
				}
				if (!this.defense) this.updateWaveSystem(dt);
				this.updateKillEffects(dt);
				this.updateMissileHitEffects(dt);
				this.updateChainLightning(dt);
				this.updateKillStreak(dt);
				this.updateAoeEffects(dt);
				this.updateBossStrikeAnims(dt);
				if (!defenseWaiting) this.separateMonsters();
				this.checkEnd();
			} else if (!this.isGameOver && this.isLevelUpPaused) {
				// 레벨업 중: 입력 처리만 (플레이어/몬스터 멈춤)
				this.input.update(get(inputSettings));
			}

			this.camCtrl.update(dt, this.player.group.position);
			this.syncBackgroundQuadsToCamera();
			const uiPaused = this.isLevelUpPaused || this.isEscapePaused;
			const skipRenderForPause = uiPaused && (this.renderSeq & 1) === 1;
			// 설치 모드: 실제 3D 씬을 직교 탑다운 카메라로 렌더 (전투 카메라는 그대로 유지)
			const defenseMapView =
				!!this.defense && this.defensePhase === 'waiting' && this.defenseView === 'map';
			if (defenseMapView !== this.defenseMapRendering) {
				this.defenseMapRendering = defenseMapView;
				this.scene.fog = defenseMapView ? null : new THREE.Fog(0x8fb0cc, 130, 220);
				if (defenseMapView) {
					this.prevSceneBackground = this.scene.background;
					this.scene.background = new THREE.Color(0x0a141f);
				} else {
					this.scene.background = this.prevSceneBackground;
				}
				if (this.backgroundQuadGroup) {
					this.backgroundQuadGroup.visible = !defenseMapView;
				}
				if (!defenseMapView) this.defense?.hideGuides();
			}
			if (this.defense && !uiPaused) {
				// 레이저 펄스 애니메이션 (설치 모드 가이드 + 라운드 시작 스폰 가이드)
				this.defense.updateGuidePulses(dt);
			}
			if (!skipRenderForPause) {
				try {
					if (defenseMapView) {
						this.syncDefenseMapCamera();
						this.renderer.render(this.scene, this.defenseMapCamera);
					} else {
						this.renderer.render(this.scene, this.camera);
					}
				} catch {
					/* WebGL 컨텍스트 손실 등 */
				}
			}
			if (this.perfSampling) {
				this.perfDtAccum += dt;
				this.perfFrameCounter++;
				if (this.perfFrameCounter >= 45) {
					const avgMs = (this.perfDtAccum / this.perfFrameCounter) * 1000;
					const info = this.renderer.info.render;
					const perfMem = performance as Performance & {
						memory?: { usedJSHeapSize: number; totalJSHeapSize: number };
					};
					let jsHeapUsedMb: number | null = null;
					let jsHeapTotalMb: number | null = null;
					if (perfMem.memory) {
						jsHeapUsedMb = perfMem.memory.usedJSHeapSize / (1024 * 1024);
						jsHeapTotalMb = perfMem.memory.totalJSHeapSize / (1024 * 1024);
					}
					let aliveMonsters = 0;
					for (const m of this.monsters) {
						if (!m.isDead()) aliveMonsters++;
					}
					perfSnapshot.set({
						fps: avgMs > 1e-6 ? 1000 / avgMs : 0,
						msFrame: avgMs,
						drawCalls: info.calls,
						triangles: info.triangles,
						points: info.points,
						lines: info.lines,
						aliveMonsters,
						enemyProjectiles: this.projectiles.length,
						playerProjectiles: this.playerProjectiles.length,
						jsHeapUsedMb,
						jsHeapTotalMb
					});
					this.perfDtAccum = 0;
					this.perfFrameCounter = 0;
				}
			}
			this.damageNumbers.update(dt);
			// 2D 설치 모드에서는 전체 맵이 보이므로 미니맵 갱신 생략
			if (!(this.defense && this.defensePhase === 'waiting' && this.defenseView === 'map')) {
				this.updateMinimap(dt);
			}
		} finally {
			/* 첫 프레임에서 위 로직이 throw 해도 부트 UI는 해제 */
			this.scheduleFirstFrameRenderedNotify();
		}
	};

	/** 첫 프레임 이후 1회. 동기 스택(생성자)에서 호출돼도 다음 paint 전에 UI가 반영되도록 rAF로 넘김 */
	private scheduleFirstFrameRenderedNotify(): void {
		if (this.firstFrameRenderedEmitted || !this.onFirstFrameRendered) return;
		this.firstFrameRenderedEmitted = true;
		const cb = this.onFirstFrameRendered;
		this.onFirstFrameRendered = undefined;
		this.firstFrameNotifyRaf = requestAnimationFrame(() => {
			this.firstFrameNotifyRaf = 0;
			try {
				cb();
			} catch {
				/* noop */
			}
		});
	}

	// ─── 미니맵 ──────────────────────────────────────────────────────────────────

	private updateMinimap(dt: number): void {
		this.minimapTimer += dt * 1000;
		if (this.minimapTimer < this.quality.minimapIntervalMs) return;
		this.minimapTimer = 0;

		const pp = this.player.group.position;
		const loot: { kind: 'health' | 'card'; x: number; z: number }[] = [
			...this.platformHealthPotions.map((p) => ({
				kind: 'health' as const,
				x: p.group.position.x,
				z: p.group.position.z
			})),
			...this.platformCardCaches.map((c) => ({
				kind: 'card' as const,
				x: c.group.position.x,
				z: c.group.position.z
			}))
		];
		EventBus.emit('minimap-update', {
			player: { x: pp.x, z: pp.z, fx: this.player.facing.x, fz: this.player.facing.z },
			monsters: this.monsters
				.filter((m) => !m.isDead())
				.map((m) => ({
					x: m.group.position.x,
					z: m.group.position.z,
					isBoss: !!m.config.isBoss,
					isFlying: !!m.config.isFlying
				})),
			bounds: this.stage.bounds,
			viewport: { x: pp.x, z: pp.z, halfW: 30, halfD: 22 },
			loot,
			defense: this.defense
				? {
						core: { x: this.defense.corePos.x, z: this.defense.corePos.z },
						...this.defense.structurePositions(),
						spawnDirs: [...this.spawnDirs],
						phase: this.defensePhase
					}
				: undefined
		});
	}

	// ─── 자동 미사일 ────────────────────────────────────────────────────────────

	/** 발사에 필요한 만큼만 거리순 타겟 선택 (전체 정렬 O(n log n) 제거) */
	private pickMissileTargets(pp: THREE.Vector3, alive: Monster[], want: number): Monster[] {
		const n = Math.min(want, alive.length);
		const out: Monster[] = [];
		const used = new Set<Monster>();
		const fireY = pp.y + 1.8;
		for (let k = 0; k < n; k++) {
			let best: Monster | null = null;
			let bestD = Infinity;
			for (const m of alive) {
				if (used.has(m)) continue;
				const aimY = 1.0 + 0.5 * m.config.scale;
				const dx = m.group.position.x - pp.x;
				const dy = m.group.position.y + aimY - fireY;
				const dz = m.group.position.z - pp.z;
				const d2 = dx * dx + dy * dy + dz * dz;
				if (d2 < bestD) {
					bestD = d2;
					best = m;
				}
			}
			if (best) {
				used.add(best);
				out.push(best);
			}
		}
		return out;
	}

	private updateAutoFire(dt: number): void {
		const u = this.player.upgrades;
		const effectiveRate = u.fireRateMs;
		this.playerFireTimer += dt * 1000;
		if (this.playerFireTimer < effectiveRate) return;
		this.playerFireTimer -= effectiveRate;

		const alive = this.aliveMonsterScratch;
		alive.length = 0;
		for (const m of this.monsters) {
			if (!m.isDead()) alive.push(m);
		}
		if (alive.length === 0) return;

		const pp = this.player.group.position;
		const shotCount = u.missileCount + (u.spreadShot ? 2 : 0);
		const targets = this.pickMissileTargets(pp, alive, shotCount);
		if (targets.length === 0) return;

		// 발사할 각도 목록 (스프레드샷 포함)
		const angles: number[] = [0];
		if (u.spreadShot) angles.push(-0.44, 0.44);
		if (u.missileCount > 1) {
			const extra = u.missileCount - 1;
			for (let i = 0; i < extra; i++) {
				const a = ((i + 1) * 0.3) * (i % 2 === 0 ? 1 : -1);
				if (!angles.includes(a)) angles.push(a);
			}
		}

		const origin = new THREE.Vector3(pp.x, pp.y + 1.8, pp.z);
		const targetPt = this._scratchTargetPt;

		for (let mi = 0; mi < shotCount; mi++) {
			const target = targets[mi % targets.length];
			const aimY = 1.0 + 0.5 * target.config.scale;
			targetPt.set(target.group.position.x, target.group.position.y + aimY, target.group.position.z);

			const baseDir = new THREE.Vector3().subVectors(targetPt, origin).normalize();
			const angleOff = angles[mi] ?? 0;
			const dir = baseDir.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), angleOff);

			const homingObj = u.isHoming ? target.group : null;
			const proj = new Projectile(
				this.scene, origin, dir,
				u.missileSpeed, u.missileDamage,
				this.playerMissileColor, true, u.piercingCount, u.missileScale, homingObj
			);
			this.playerProjectiles.push(proj);
		}

		this.player.triggerFireFlash();
		playPlayerMissile();
		this.emitExpUpdate(); // 빈번한 emit 피하기 위해 fire 시 같이 갱신
	}

	// ─── 플레이어 미사일 충돌 ────────────────────────────────────────────────────

	/** 궤적 세그먼트와 구체 충돌 (고속 미사일 터널링 방지) */
	private static segmentDistSqToPoint(
		ax: number, ay: number, az: number,
		bx: number, by: number, bz: number,
		px: number, py: number, pz: number
	): number {
		const abx = bx - ax, aby = by - ay, abz = bz - az;
		const apx = px - ax, apy = py - ay, apz = pz - az;
		const abLenSq = abx * abx + aby * aby + abz * abz;
		const t = abLenSq < 1e-14 ? 0 : Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / abLenSq));
		const qx = ax + abx * t, qy = ay + aby * t, qz = az + abz * t;
		const dx = px - qx, dy = py - qy, dz = pz - qz;
		return dx * dx + dy * dy + dz * dz;
	}

	private static segmentHitsSphere(
		ax: number, ay: number, az: number,
		bx: number, by: number, bz: number,
		cx: number, cy: number, cz: number,
		r: number
	): boolean {
		return GameEngine.segmentDistSqToPoint(ax, ay, az, bx, by, bz, cx, cy, cz) <= r * r;
	}

	/** XZ 평면에서 선분–점 거리² (미사일–적 광역 탈락용) */
	private static segmentDistSqXZ(
		ax: number,
		az: number,
		bx: number,
		bz: number,
		px: number,
		pz: number
	): number {
		const abx = bx - ax,
			abz = bz - az;
		const apx = px - ax,
			apz = pz - az;
		const abLenSq = abx * abx + abz * abz;
		const t =
			abLenSq < 1e-14 ? 0 : Math.max(0, Math.min(1, (apx * abx + apz * abz) / abLenSq));
		const qx = ax + abx * t,
			qz = az + abz * t;
		const dx = px - qx,
			dz = pz - qz;
		return dx * dx + dz * dz;
	}

	/** 플레이어 투사체 광역판정용 — XZ 셀 버킷 (프레임당 1회 채움) */
	private rebuildMonsterProjBuckets(): void {
		const CELL = 5;
		const map = this.monsterProjCellBuckets;
		for (const arr of map.values()) {
			arr.length = 0;
			this.monsterProjBucketPool.push(arr);
		}
		map.clear();
		for (let mi = 0; mi < this.monsters.length; mi++) {
			const m = this.monsters[mi];
			if (m.isDead()) continue;
			const ix = Math.floor(m.group.position.x / CELL);
			const iz = Math.floor(m.group.position.z / CELL);
			const key = ix + ',' + iz;
			let bucket = map.get(key);
			if (!bucket) {
				bucket = this.monsterProjBucketPool.pop() ?? [];
				map.set(key, bucket);
			}
			bucket.push(mi);
		}
	}

	private updatePlayerProjectiles(dt: number): void {
		const u = this.player.upgrades;
		const canPierceObstacle = u.piercingCount > 0;
		const prevPos = this._scratchPrevProj;
		this.rebuildMonsterProjBuckets();
		const CELL = 5;
		// looseR 최대(대형 보스·미사일 스케일)보다 커야 셀 스킵 없이 전부 검사
		const SEG_PAD = 8.5;
		for (let i = this.playerProjectiles.length - 1; i >= 0; i--) {
			const p = this.playerProjectiles[i];
			prevPos.copy(p.mesh.position);
			p.update(dt);
			if (!p.alive) { p.dispose(this.scene); this.playerProjectiles.splice(i, 1); continue; }

			// 장애물 관통 차단 — 관통 카드는 플레이어 탄에만 적용된다.
			if (!(p.source === 'player' && canPierceObstacle)) {
				const pp = p.mesh.position;
				if (this.stage.checkLineObstacle(prevPos.x, prevPos.y, prevPos.z, pp.x, pp.y, pp.z)) {
					p.alive = false;
					p.dispose(this.scene);
					this.playerProjectiles.splice(i, 1);
					continue;
				}
			}

			const ax = prevPos.x,
				ay = prevPos.y,
				az = prevPos.z;
			const bx = p.mesh.position.x,
				by = p.mesh.position.y,
				bz = p.mesh.position.z;
			const minIx = Math.floor((Math.min(ax, bx) - SEG_PAD) / CELL);
			const maxIx = Math.floor((Math.max(ax, bx) + SEG_PAD) / CELL);
			const minIz = Math.floor((Math.min(az, bz) - SEG_PAD) / CELL);
			const maxIz = Math.floor((Math.max(az, bz) + SEG_PAD) / CELL);

			projMonsterScan: for (let cix = minIx; cix <= maxIx; cix++) {
				for (let ciz = minIz; ciz <= maxIz; ciz++) {
					const bucket = this.monsterProjCellBuckets.get(cix + ',' + ciz);
					if (!bucket) continue;
					for (const mi of bucket) {
						const m = this.monsters[mi];
						if (m.isDead() || p.hitIds.has(m.id)) continue;
						if (p.targetFlying !== null && !!m.config.isFlying !== p.targetFlying) continue;
						const cx = m.group.position.x;
						const s = m.config.scale;
						// 발~머리 중간 쪽으로 약간 낮춰, 키 큰 메시와 궤적 높이 어긋남 완화
						const cy = m.group.position.y + 1.05 + 0.58 * s;
						const cz = m.group.position.z;
						// 형체에 닿는 느낌 — 기존 0.8s 대비 피격 구 확대 (스케일·미사일 크기 반영)
						let hitRadius = (1.05 + 0.12 * Math.min(s, 2.2)) * p.hitRadiusScale * s;
						if (m.config.isBoss) hitRadius *= 1.14;
						const looseR = hitRadius + 1.85;
						if (GameEngine.segmentDistSqXZ(ax, az, bx, bz, cx, cz) > looseR * looseR) {
							continue;
						}
						if (!GameEngine.segmentHitsSphere(ax, ay, az, bx, by, bz, cx, cy, cz, hitRadius))
							continue;

						p.hitIds.add(m.id);
						const isCrit = p.source === 'player' && Math.random() < 0.15;
						const dmg = isCrit ? p.damage * 2 : p.damage;
						const knockDir = new THREE.Vector3()
							.subVectors(m.group.position, p.mesh.position)
							.setY(0)
							.normalize();
						m.takeDamage(dmg, knockDir, false);

						const toM = new THREE.Vector3().subVectors(p.mesh.position, new THREE.Vector3(cx, cy, cz));
						if (toM.lengthSq() < 1e-8) toM.set(0, 1, 0);
						else toM.normalize();
						const hitPos = new THREE.Vector3(cx, cy, cz).addScaledVector(toM, hitRadius);
						this.spawnMissileHitImpact(hitPos);

						EventBus.emit('damage-number', {
							pos: m.group.position.clone().add(new THREE.Vector3(0, 2.5, 0)),
							amount: dmg,
							type: isCrit ? 'crit' : 'deal'
						});
						if (isCrit) this.camCtrl.shake(0.18, 120);

						if (p.source === 'player' && u.isExplosive) this.triggerExplosion(p.mesh.position.clone(), u.explosionRadius, dmg);
						// 코어 디펜스 타워 개념: 범위/감속/전기 연쇄
						if (p.splashRadius > 0) {
							this.triggerExplosion(
								p.mesh.position.clone(),
								p.splashRadius,
								Math.ceil(dmg * p.splashDamageRatio),
								m.id,
								true
							);
						}
						if (p.slowDurationMs > 0) m.applySlow(p.slowFactor, p.slowDurationMs);
						if (p.chainCount > 0) {
							this.chainLightning(m, dmg, p.chainCount, p.chainRange, p.chainDamageRatio);
						}

						if (p.pierceLeft > 0) {
							p.pierceLeft--;
						} else {
							p.alive = false;
							break projMonsterScan;
						}
					}
				}
			}
		}
	}

	private triggerExplosion(
		center: THREE.Vector3,
		radius: number,
		dmg: number,
		excludeId?: string,
		groundOnly = false
	): void {
		for (const m of this.monsters) {
			if (m.isDead() || m.id === excludeId) continue;
			if (groundOnly && m.config.isFlying) continue;
			const dist = m.group.position.distanceTo(center);
			if (dist < radius) {
				const explosionDmg = Math.ceil(dmg * (1 - dist / radius));
				m.takeDamage(explosionDmg, new THREE.Vector3().subVectors(m.group.position, center).setY(0).normalize(), false);
			}
		}
		// 간단한 폭발 이펙트: 큰 데미지 숫자
		EventBus.emit('damage-number', {
			pos: center.clone().add(new THREE.Vector3(0, 1, 0)),
			amount: Math.ceil(dmg * 0.5),
			type: 'deal'
		});
	}

	/** 전기 연쇄 — 가까운 적으로 튀며 단계마다 피해 감소. 공중/지상 모두 적용 */
	private chainLightning(
		from: Monster,
		baseDmg: number,
		chainCount: number,
		range: number,
		ratio: number
	): void {
		const hit = new Set<string>([from.id]);
		let current = from;
		let dmg = baseDmg;
		for (let i = 0; i < chainCount; i++) {
			let best: Monster | null = null;
			let bestD2 = range * range;
			for (const m of this.monsters) {
				if (m.isDead() || hit.has(m.id)) continue;
				const dx = m.group.position.x - current.group.position.x;
				const dz = m.group.position.z - current.group.position.z;
				const d2 = dx * dx + dz * dz;
				if (d2 < bestD2) {
					bestD2 = d2;
					best = m;
				}
			}
			if (!best) break;
			dmg = Math.max(1, Math.ceil(dmg * ratio));
			const a = current.group.position.clone().add(new THREE.Vector3(0, 1.4, 0));
			const b = best.group.position.clone().add(new THREE.Vector3(0, 1.4, 0));
			const geo = new THREE.BufferGeometry().setFromPoints([a, b]);
			const line = new THREE.Line(
				geo,
				new THREE.LineBasicMaterial({ color: 0xd9aaff, transparent: true, opacity: 0.95 })
			);
			line.renderOrder = 50;
			this.scene.add(line);
			this.chainEffects.push({ line, life: 0.14 });
			const knock = new THREE.Vector3()
				.subVectors(best.group.position, current.group.position)
				.setY(0)
				.normalize();
			best.takeDamage(dmg, knock, false);
			hit.add(best.id);
			current = best;
		}
	}

	private updateChainLightning(dt: number): void {
		for (let i = this.chainEffects.length - 1; i >= 0; i--) {
			const ef = this.chainEffects[i];
			ef.life -= dt;
			(ef.line.material as THREE.LineBasicMaterial).opacity = Math.max(0, ef.life / 0.14);
			if (ef.life <= 0) {
				this.scene.remove(ef.line);
				ef.line.geometry.dispose();
				(ef.line.material as THREE.Material).dispose();
				this.chainEffects.splice(i, 1);
			}
		}
	}

	private clearChainLightning(): void {
		for (const ef of this.chainEffects) {
			this.scene.remove(ef.line);
			ef.line.geometry.dispose();
			(ef.line.material as THREE.Material).dispose();
		}
		this.chainEffects = [];
	}

	// ─── 적 발사체 ───────────────────────────────────────────────────────────────

	private updateEnemyProjectiles(dt: number): void {
		const prevPos = this._scratchPrevProj;
		const pp = this.player.group.position;
		for (let i = this.projectiles.length - 1; i >= 0; i--) {
			const p = this.projectiles[i];
			prevPos.copy(p.mesh.position);
			p.update(dt);
			if (p.alive) {
				// 적 미사일도 장애물에 막힘
				const ep = p.mesh.position;
				if (this.stage.checkLineObstacle(prevPos.x, prevPos.y, prevPos.z, ep.x, ep.y, ep.z)) {
					p.alive = false;
				}
			}
			if (p.alive && this.defense) {
				const wallHit = this.defense.damageWallByProjectile(prevPos, p.mesh.position, p.damage);
				if (wallHit) {
					p.alive = false;
					if (wallHit === 'destroyed') this.emitDefenseState();
				}
			}
			if (p.alive && this.defense) {
				const cx = p.mesh.position.x - this.defense.corePos.x;
				const cz = p.mesh.position.z - this.defense.corePos.z;
				if (
					cx * cx + cz * cz < (DEFENSE.coreRadius + 0.4) ** 2 &&
					p.mesh.position.y < 7.5
				) {
					p.alive = false;
					this.damageDefenseCore(p.damage);
				}
			}
			if (p.alive) {
				const ex = p.mesh.position.x - pp.x;
				const ey = p.mesh.position.y - pp.y;
				const ez = p.mesh.position.z - pp.z;
				if (ex * ex + ey * ey + ez * ez < 1.44) {
					const knockDir = new THREE.Vector3()
						.subVectors(this.player.group.position, p.mesh.position)
						.setY(0)
						.normalize();
				const hit = this.player.takeDamage(p.damage, knockDir);
				if (hit) {
					EventBus.emit('damage-number', {
						pos: this.player.group.position.clone().add(new THREE.Vector3(0, 2.5, 0)),
						amount: p.damage,
						type: 'take'
					});
					this.camCtrl.shake(0.30, 200);
				}
					p.alive = false;
				}
			}
			if (!p.alive) {
				this.projectilePool.releaseEnemy(p, this.scene);
				this.projectiles.splice(i, 1);
			}
		}
	}

	// ─── 경험치 조각 ─────────────────────────────────────────────────────────────

	private updateExpShards(dt: number): void {
		const pp = this.player.group.position;
		const u = this.player.upgrades;
		this.expShardManager.update(dt, pp, u.collectRange, u.magnetRange, (value) => {
			const leveled = this.levelSystem.addExp(value);
			this.emitExpUpdate();
			if (leveled) this.triggerLevelUp();
		});
	}

	// ─── 발판 체력 포션 / 카드 보급 ───────────────────────────────────────────────

	private updatePlatformLoot(dt: number): void {
		this.platformHealthSpawnAcc += dt;
		if (this.platformHealthSpawnAcc >= this.platformHealthNextIn) {
			this.platformHealthSpawnAcc = 0;
			this.platformHealthNextIn = 24 + Math.random() * 12;
			if (!this.defense || this.defenseHealthSupplySpawned < 1) {
				if (this.trySpawnPlatformHealth() && this.defense) this.defenseHealthSupplySpawned++;
			}
		}
		this.platformCardSpawnAcc += dt;
		if (this.platformCardSpawnAcc >= this.platformCardNextIn) {
			this.platformCardSpawnAcc = 0;
			this.platformCardNextIn = 24 + Math.random() * 12;
			if (!this.defense || this.defenseCardSupplySpawned < 1) {
				if (this.trySpawnPlatformCard() && this.defense) this.defenseCardSupplySpawned++;
			}
		}

		const pp = this.player.group.position;
		for (let i = this.platformHealthPotions.length - 1; i >= 0; i--) {
			const pot = this.platformHealthPotions[i];
			if (!pot.update(dt)) {
				pot.dispose();
				this.platformHealthPotions.splice(i, 1);
				continue;
			}
			if (pot.tryCollect(pp)) {
				const before = this.player.stats.hp;
				this.player.healByMaxHpFraction(0.24);
				const gained = this.player.stats.hp - before;
				if (gained > 0) {
					EventBus.emit('damage-number', {
						pos: pp.clone().add(new THREE.Vector3(0, 2.1, 0)),
						amount: gained,
						type: 'heal'
					});
				}
				pot.dispose();
				this.platformHealthPotions.splice(i, 1);
			}
		}

		for (let i = this.platformCardCaches.length - 1; i >= 0; i--) {
			const cache = this.platformCardCaches[i];
			if (!cache.update(dt)) {
				cache.dispose();
				this.platformCardCaches.splice(i, 1);
				continue;
			}
			if (cache.tryCollect(pp)) {
				this.isLevelUpPaused = true;
				EventBus.emit('field-card-offer', { cards: getRandomCards(3, this.favoredCardIds, this.mode === 'defense') });
				cache.dispose();
				this.platformCardCaches.splice(i, 1);
			}
		}
	}

	private trySpawnPlatformHealth(): boolean {
		if (this.platformHealthPotions.length >= 2) return false;
		const pt = this.stage.getPlatformLootPoint('health');
		if (!pt) return false;
		this.platformHealthPotions.push(new PlatformHealthPotion(this.scene, pt));
		return true;
	}

	private trySpawnPlatformCard(): boolean {
		if (this.platformCardCaches.length >= 2) return false;
		const pt = this.stage.getPlatformLootPoint('card');
		if (!pt) return false;
		this.platformCardCaches.push(new PlatformCardCache(this.scene, pt));
		return true;
	}

	private triggerLevelUp(): void {
		this.isLevelUpPaused = true;
		const cards = getRandomCards(3, this.favoredCardIds, this.mode === 'defense');
		this.player.setLevel(this.levelSystem.level); // 캐릭터 진화
		this.syncVisualThemeTextures();
		EventBus.emit('level-up', { level: this.levelSystem.level, cards });
	}

	private emitExpUpdate(): void {
		EventBus.emit('exp-update', {
			level: this.levelSystem.level,
			exp: this.levelSystem.exp,
			expToNext: this.levelSystem.expToNext,
			progress: this.levelSystem.progress
		});
	}

	// ─── 처치 처리 + EXP 드롭 ───────────────────────────────────────────────────

	private handleDeaths(): void {
		for (const m of this.monsters) {
			if (m.isDead() && m.group.visible) {
				m.group.visible = false;

				// 킬 이펙트
				this.spawnKillEffect(m.group.position.clone());
				// 킬 연속 처치
				this.killStreakTimer = 3000;
				this.killStreak++;
				if (this.killStreak >= 5) {
					this.camCtrl.shake(0.25, 250);
					EventBus.emit('kill-streak', { streak: this.killStreak });
				}
				if (m.config.isBoss) this.camCtrl.shake(0.6, 500);

				// EXP 조각 드롭. 디펜스는 적 HP 스케일(이차 곡선·난이도 배율)이
				// 경험치를 폭증시키지 않게 기준 HP로 정규화하고 난이도 보상 배율만 곱한다.
				let expHp = m.maxHp;
				if (this.defense) {
					const plan = defenseWavePlan(this.defenseWave);
					const diff = defenseDifficultyScale(this.defenseDifficulty, this.defenseWave);
					expHp = m.config.isBoss
						? (this.defenseWave >= 10 ? 820 : 520)
						: (m.maxHp / (plan.hpScale * diff.hpMult)) *
							(1 + (this.defenseWave - 1) * 0.18);
					expHp *= DEFENSE_DIFFICULTIES[this.defenseDifficulty].expMult;
				}
				const baseExp = Math.max(3, Math.floor(expHp / 8));
				const numShards = m.config.isBoss ? 8 : Math.min(3, Math.ceil(m.config.scale));
				const expPerShard = m.config.isBoss ? Math.floor(expHp * 0.5 / numShards) : baseExp;
				const px = m.group.position.x;
				const pz = m.group.position.z;
				for (let s = 0; s < numShards; s++) {
					const ox = (Math.random() - 0.5) * 2.5;
					const oz = (Math.random() - 0.5) * 2.5;
					if (!this.expShardManager.spawn(px + ox, pz + oz, expPerShard)) {
						const leveled = this.levelSystem.addExp(expPerShard);
						this.emitExpUpdate();
						if (leveled) this.triggerLevelUp();
					}
				}

				if (this.defense) this.defense.dropCoinsForKill(m);

				if (m.config.isBoss) {
					const bt = m.config.bossAnimalType;
					if (bt) this.bossKillsByType[bt]++;
					EventBus.emit('boss-defeated');
				} else {
					this.normalMonsterKills++;
				}
				this.emitKillStats();

				const ref = m;
				setTimeout(() => {
					ref.dispose(this.scene);
					const idx = this.monsters.indexOf(ref);
					if (idx >= 0) this.monsters.splice(idx, 1);
				}, 500);

				EventBus.emit('monster-count-update', {
					remaining: this.monsters.filter((x) => !x.isDead()).length,
					total: 0
				});
			}
		}
	}

	// ─── 코어 디펜스 ─────────────────────────────────────────────────────────────

	private updateDefense(dt: number): void {
		const defense = this.defense!;
		const plan = defenseWavePlan(this.defenseWave);
		const diff = defenseDifficultyScale(this.defenseDifficulty, this.defenseWave);

		if (this.defensePhase === 'waiting') {
			// 대기 상태(설치/맵 진입)에서는 경과 시간이 흐르지 않는다.
			// 시간은 라운드 진행 중에만 적산된다 (일시정지/카드 선택 중에도 멈춤).
			// 라운드 시작 버튼을 누르기 전에는 아무것도 진행되지 않는다.
			// 코어 연출만 돌리고, 맵 진입 모드에서는 남은 코인을 주울 수 있다.
			defense.update(dt, [], this.player.upgrades);
			let coinsChanged = false;
			if (this.defenseView === 'enter') {
				coinsChanged = defense.updateCoinDrops(
					dt,
					this.player.group.position,
					this.player.upgrades.collectRange,
					this.player.upgrades.magnetRange
				);
			}
			this.defenseStateTimer += dt * 1000;
			if (this.defenseStateTimer >= 250 || coinsChanged) {
				this.defenseStateTimer = 0;
				this.emitDefenseState();
			}
			return;
		}

		this.defenseRoundSec += dt;
		// 전체 경과 시간(15분 목표 표시용)도 라운드 진행 중에만 흐른다
		this.defenseElapsedSec += dt;
		// 라운드가 길어지면 압박 증가: 스폰 간격 단축 + 신규 적 강화
		const overtimeSec = Math.max(0, this.defenseRoundSec - DEFENSE.overtimeStartSec);
		const overtimeBonus = Math.min(
			DEFENSE.overtimeMaxBonus,
			Math.floor(overtimeSec / 10) * DEFENSE.overtimeBonusPer10Sec
		);
		const spawnInterval =
			DEFENSE.spawnIntervalSec *
			(overtimeSec > 0 ? DEFENSE.overtimeSpawnIntervalMult : 1);
		// 스폰이 끝난 뒤에도 압박이 작동하도록 남은 적을 10초마다 강화한다 (최대 6스택).
		const overtimeStacks = Math.min(6, Math.floor(overtimeSec / 10));
		while (this.defenseOvertimeStacks < overtimeStacks) {
			this.defenseOvertimeStacks++;
			for (const m of this.monsters) {
				if (m.isDead()) continue;
				m.config.attack = Math.ceil(m.config.attack * 1.04);
				m.config.speed = Math.min(14, m.config.speed * 1.03);
				const hpGain = Math.ceil(m.maxHp * 0.04);
				m.maxHp += hpGain;
				m.hp += hpGain;
			}
		}

		// 단계 라운드 스폰 — 동시 생존 상한(모바일 품질)에 닿으면 큐를 멈춘다
		this.spawnTimer -= dt;
		if (
			this.spawnQueue > 0 &&
			this.spawnTimer <= 0 &&
			this.combat.aliveCount() < this.quality.maxAliveMonsters
		) {
			this.spawnTimer = spawnInterval;
			this.spawnQueue--;
			const isFlyingSpawn = this.defenseFlyingQueue.shift() ?? false;
			const spawnDir = this.defenseSpawnDirQueue.shift();
			if (isFlyingSpawn) {
				// 비행 적 — 벽을 무시하고 하늘로 직행, 체력은 지상보다 낮다
				const f = DEFENSE.flying;
				this.spawnDefenseMonster(
					{
						name: '스카이 드론',
						hp: Math.round(f.baseHp * plan.hpScale * diff.hpMult * (1 + overtimeBonus)),
						attack: Math.round(f.baseAttack * plan.attackScale * diff.atkMult * (1 + overtimeBonus)),
						defense: 0,
						speed: f.speed * plan.speedScale * diff.speedMult,
						detectionRange: 999,
						attackRange: 2.6,
						bodyColor: 0x3a2a5e,
						accentColor: 0xaa66ff,
						scale: f.scale,
						isFlying: true,
						flyHeight: f.flyHeight
					},
					false,
					spawnDir
				);
			} else {
				const cfg = this.waveSystem.getDefenseSpawnConfig(
					this.defenseWave,
					plan.hpScale * diff.hpMult * (1 + overtimeBonus),
					plan.attackScale * diff.atkMult * (1 + overtimeBonus),
					plan.speedScale * diff.speedMult
				);
				this.spawnDefenseMonster(cfg, false, spawnDir);
			}
		}
		if (this.bossPending) {
			this.bossSpawnTimer -= dt;
			if (this.bossSpawnTimer <= 0) {
				this.bossPending = false;
				const bossCfg = this.waveSystem.getDefenseBossConfig(this.defenseWave);
				this.spawnDefenseMonster(
					{
						...bossCfg,
						hp: Math.round(bossCfg.hp * diff.hpMult),
						attack: Math.round(bossCfg.attack * diff.atkMult),
						speed: bossCfg.speed * diff.speedMult
					},
					true
				);
				EventBus.emit('boss-incoming');
			}
		}
		// 전멸 판정: 남은 스폰 큐 + 보스 대기 + 생존 적이 모두 0
		if (
			this.spawnQueue === 0 &&
			!this.bossPending &&
			this.combat.aliveCount() === 0 &&
			!this.isGameOver
		) {
			const noDamage = defense.coreHp >= this.waveCoreHpAtStart;
			const coinMult = DEFENSE_DIFFICULTIES[this.defenseDifficulty].coinMult;
			const noDamageReward = noDamage ? Math.round(DEFENSE.noDamageBonus * coinMult) : 0;
			const reward = Math.round(plan.clearReward * coinMult) + noDamageReward;
			defense.addCoins(reward);
			EventBus.emit('defense-wave-clear', {
				wave: this.defenseWave,
				reward,
				noDamageBonus: noDamageReward
			});
			if (this.defenseWave >= DEFENSE.finalWave) {
				this.emitDefenseState();
				this.emitGameEnd(true);
				return;
			}
			// 보상 지급 후 대기 상태로 — 2D 설치 모드를 보여주고 다음 라운드는 버튼으로만 시작
			this.defenseWave++;
			this.defensePhase = 'waiting';
			this.defenseView = 'map';
			this.defenseRoundSec = 0;
			this.spawnDirs = this.pickSpawnDirs(defenseWavePlan(this.defenseWave).directionCount);
			for (const p of this.projectiles) p.dispose(this.scene);
			for (const p of this.playerProjectiles) p.dispose(this.scene);
			this.projectiles = [];
			this.playerProjectiles = [];
			this.emitDefenseState();
			return;
		}

		// 구조물·코인
		defense.update(dt, this.monsters, this.player.upgrades);
		defense.resolveWalls(this.monsters);
		defense.resolveCoreOverlap(this.monsters);
		const wallDestroyed = defense.updateWallAttacks(dt);
		const coinsChanged = defense.updateCoinDrops(
			dt,
			this.player.group.position,
			this.player.upgrades.collectRange,
			this.player.upgrades.magnetRange
		);

		// 코어 근접 공격 (근접 적·보스)
		let coreDamaged = false;
		for (const m of this.monsters) {
			if (m.isDead() || m.defenseTarget !== 'core' || m.config.isRanged) continue;
			const dx = m.group.position.x - defense.corePos.x;
			const dz = m.group.position.z - defense.corePos.z;
			const dist = Math.hypot(dx, dz);
			const inRange = m.config.isBoss
				? dist < DEFENSE.coreRadius + 4.5
				: m.aiState === 'attack' && dist < DEFENSE.coreRadius + 3.4;
			if (!inRange) continue;
			const dps =
				m.config.attack *
				(m.config.isBoss ? DEFENSE.coreBossDpsPerAttack : DEFENSE.coreMeleeDpsPerAttack);
			coreDamaged = true;
			if (defense.damageCore(dps * dt)) {
				this.emitDefenseState();
				this.emitGameEnd(false, true);
				return;
			}
		}
		void coreDamaged;

		// HUD 상태 emit throttle (250ms) + 변화 시 즉시
		this.defenseStateTimer += dt * 1000;
		if (this.defenseStateTimer >= 250 || coinsChanged || wallDestroyed) {
			this.defenseStateTimer = 0;
			this.emitDefenseState();
		}
	}

	private spawnDefenseMonster(config: MonsterConfig, isBoss: boolean, dirOverride?: number): void {
		const dir = dirOverride ?? this.spawnDirs[Math.floor(Math.random() * this.spawnDirs.length)] ?? 0;
		const angle = dir + (Math.random() - 0.5) * 0.12;
		const radius = DEFENSE.spawnRingRadius + (Math.random() - 0.5) * 3;
		const b = this.stage.bounds;
		const pos = new THREE.Vector3(
			Math.max(b.minX + 4, Math.min(b.maxX - 4, Math.cos(angle) * radius)),
			0,
			Math.max(b.minZ + 4, Math.min(b.maxZ - 4, Math.sin(angle) * radius))
		);
		const m = new Monster(this.scene, pos, config);
		// 보스는 코어, 일반 적은 대부분 코어·일부 헌터(플레이어 추적)
		m.defenseTarget =
			isBoss || Math.random() >= DEFENSE.hunterRatio ? 'core' : 'player';
		this.monsters.push(m);
	}

	/** @returns 코어 파괴로 게임이 끝났으면 true */
	private damageDefenseCore(amount: number): boolean {
		if (!this.defense || this.isGameOver) return false;
		if (this.defense.damageCore(amount)) {
			this.emitDefenseState();
			this.emitGameEnd(false, true);
			return true;
		}
		this.emitDefenseState();
		return false;
	}

	// ─── 웨이브 시스템 ───────────────────────────────────────────────────────────

	private updateWaveSystem(dt: number): void {
		const alive = this.combat.aliveCount();
		const { spawnMonster, spawnBoss } = this.waveSystem.update(dt, alive, this.levelSystem.level);

		if (spawnMonster) this.spawnMonster(this.applyLateGameDifficulty(this.waveSystem.getSpawnConfig()));
		if (spawnBoss) {
			this.spawnBoss(this.applyLateGameDifficulty(this.waveSystem.getBossConfig()));
			EventBus.emit('boss-incoming');
		}
		EventBus.emit('monster-count-update', { remaining: this.combat.aliveCount(), total: 0 });
	}

	private onBossDefeated(): void {
		// 보스 처치 시 HP 완전 회복
		this.player.stats.hp = this.player.stats.maxHp;
		this.player.drawHeadHud(this.player.stats.hp, this.player.stats.maxHp, this.player.getCurrentLevel());
		EventBus.emit('hp-update', { hp: this.player.stats.hp, maxHp: this.player.stats.maxHp });
		this.waveSystem.onBossKilled();
		this.applyDifficultyTheme(this.waveSystem.diffTier);
		EventBus.emit('boss-cleared');
	}

	/** 난이도 티어(0~4)에 따라 씬 배경·안개·조명·구조물 테마 변경 */
	private applyDifficultyTheme(tier: number): void {
		tier = Math.min(tier, 4);
		const themes = [
			{ bg: 0x8fb0cc, fog: 0x8fb0cc, fogNear: 100, fogFar: 180, ambient: 0xffeedd, ambInt: 1.6, dir: 0xffffff, dirInt: 2.2 },
			{ bg: 0x9a5535, fog: 0x9a5535, fogNear: 85, fogFar: 160, ambient: 0xffaa66, ambInt: 1.4, dir: 0xff8833, dirInt: 2.0 },
			{ bg: 0x1a3a5a, fog: 0x1a3a5a, fogNear: 90, fogFar: 165, ambient: 0x8899ff, ambInt: 1.5, dir: 0x6699ff, dirInt: 2.2 },
			{ bg: 0x5a1020, fog: 0x5a1020, fogNear: 70, fogFar: 140, ambient: 0xff6633, ambInt: 1.3, dir: 0xff3300, dirInt: 2.5 },
			{ bg: 0x180828, fog: 0x180828, fogNear: 60, fogFar: 130, ambient: 0xaa66ff, ambInt: 1.2, dir: 0xcc44ff, dirInt: 2.8 },
		];
		const t = themes[tier];
		const fog = this.scene.fog as THREE.Fog;
		if (fog) { fog.color.setHex(t.fog); fog.near = t.fogNear; fog.far = t.fogFar; }
		// 조명 업데이트
		this.scene.traverse((obj) => {
			if (obj instanceof THREE.AmbientLight) {
				obj.color.setHex(t.ambient); obj.intensity = t.ambInt;
			}
			if (obj instanceof THREE.DirectionalLight) {
				obj.color.setHex(t.dir); obj.intensity = t.dirInt;
			}
		});
		// 진화 F 팔레트를 먼저 반영한 뒤 웨이브 티어로 바닥·파사드 틴트 (지붕·상단은 form 기준)
		this.stage.setEvolutionForm(formForLevel(this.player.getCurrentLevel()));
		this.stage.setWaveTheme(tier);
	}

	/** 현재 레벨 → 진화 form → 배경·맵·건물 `_{1..6}.png` 동기화 */
	private syncVisualThemeTextures(): void {
		this.stage.setEvolutionForm(formForLevel(this.player.getCurrentLevel()));
		const tier = Math.min(this.waveSystem.diffTier, 4);
		const themes = [
			0x8fb0cc, 0x9a5535, 0x1a3a5a, 0x5a1020, 0x180828
		];
		const fallbackHex = themes[tier];
		const form = formForLevel(this.player.getCurrentLevel());
		const imgIdx = visualThemeImageIndexFromForm(form);
		this.requestBackgroundTexture(imgIdx, fallbackHex);
		this.stage.applyVisualThemeImages(imgIdx);
		this.ensureBackgroundQuads();
	}

	/** `background_{index}.png` — index는 1..BACKGROUND_IMAGE_COUNT (진화 F 단계에서 결정). 한 면을 SUB×SUB으로 쪼개 타일 반복. */
	private requestBackgroundTexture(imageIndex: number, fallbackHex: number): void {
		const index = Math.min(Math.max(1, Math.floor(imageIndex)), BACKGROUND_IMAGE_COUNT);
		if (index === this.backgroundImageIndex && this.backgroundTexture) {
			if (this.backgroundQuadGroup?.parent === this.scene) return;
			this.backgroundLoadingIndex = 0;
			return;
		}
		if (this.backgroundLoadingIndex === index) return;

		this.backgroundImageIndex = index;
		this.backgroundLoadingIndex = index;

		if (this.backgroundTexture) {
			this.clearBackgroundQuads();
			this.backgroundTexture.dispose();
			this.backgroundTexture = null;
		}
		this.scene.background = new THREE.Color(fallbackHex);

		const url = `/images/background/background_${index}.png`;
		const loader = new THREE.TextureLoader();
		const loadIndex = index;

		loader.load(
			url,
			(tex) => {
				this.backgroundLoadingIndex = 0;
				if (loadIndex !== this.backgroundImageIndex) {
					tex.dispose();
					return;
				}
				if (this.backgroundTexture) {
					this.clearBackgroundQuads();
					this.backgroundTexture.dispose();
				}
				this.applyBackgroundTilingTextureSettings(tex);
				this.backgroundTexture = tex;
				this.buildBackgroundTiledPlane(tex);
			},
			undefined,
			() => {
				this.backgroundLoadingIndex = 0;
				if (loadIndex !== this.backgroundImageIndex) return;
				this.clearBackgroundQuads();
				this.scene.background = new THREE.Color(fallbackHex);
			}
		);
	}

	/** 한 면에 텍스처를 반복 타일링 — 이음새는 Repeat + 세그먼트 메쉬로 완화 */
	private applyBackgroundTilingTextureSettings(tex: THREE.Texture): void {
		tex.colorSpace = THREE.SRGBColorSpace;
		tex.wrapS = THREE.RepeatWrapping;
		tex.wrapT = THREE.RepeatWrapping;
		const r = BACKGROUND_TEXTURE_REPEAT;
		tex.repeat.set(r, r);
		tex.offset.set(0, 0);
		tex.generateMipmaps = true;
		tex.minFilter = THREE.LinearMipmapLinearFilter;
		tex.magFilter = THREE.LinearFilter;
		const maxA = this.renderer.capabilities.getMaxAnisotropy();
		tex.anisotropy = Math.min(16, maxA);
	}

	/** 재시작 등으로 씬에서 제거된 뒤에도 동일 티어 텍스처가 있으면 배경 면만 복구 */
	private ensureBackgroundQuads(): void {
		if (!this.backgroundTexture) return;
		if (this.backgroundQuadGroup?.parent === this.scene) return;
		this.buildBackgroundTiledPlane(this.backgroundTexture);
	}

	private syncBackgroundQuadsToCamera(): void {
		if (!this.backgroundQuadGroup) return;
		this.backgroundQuadGroup.position.copy(this.camera.position);
		this.backgroundQuadGroup.quaternion.copy(this.camera.quaternion);
	}

	private clearBackgroundQuads(): void {
		if (!this.backgroundQuadGroup) return;
		this.scene.remove(this.backgroundQuadGroup);
		for (const ch of this.backgroundQuadGroup.children) {
			const mesh = ch as THREE.Mesh;
			mesh.geometry.dispose();
			const mat = mesh.material as THREE.MeshBasicMaterial;
			mat.map = null;
			mat.dispose();
		}
		this.backgroundQuadGroup.clear();
		this.backgroundQuadGroup = null;
	}

	/**
	 * 시야에 맞는 **한 평면**을 SUB×SUB으로만 쪼개고(4개 면), UV는 0~1로 두고
	 * 텍스처 repeat로 **같은 이미지를 면 전체에 타일**한다. (아틀라스 4분할 아님)
	 */
	private buildBackgroundTiledPlane(mapTex: THREE.Texture): void {
		this.clearBackgroundQuads();
		const group = new THREE.Group();
		group.name = 'BackgroundTiledPlane';
		const d = BACKGROUND_QUAD_DISTANCE;
		const vFov = THREE.MathUtils.degToRad(this.camera.fov);
		const halfH = d * Math.tan(vFov * 0.5);
		const halfW = halfH * this.camera.aspect;
		const fullW = halfW * 2;
		const fullH = halfH * 2;
		const sub = BACKGROUND_PLANE_SUBDIV;

		const geom = new THREE.PlaneGeometry(fullW, fullH, sub, sub);
		const mat = new THREE.MeshBasicMaterial({
			map: mapTex,
			depthTest: false,
			depthWrite: false,
			fog: false,
			toneMapped: true
		});
		const mesh = new THREE.Mesh(geom, mat);
		mesh.frustumCulled = false;
		mesh.renderOrder = -1000;
		mesh.position.set(0, 0, -d);
		group.add(mesh);

		this.backgroundQuadGroup = group;
		this.scene.add(group);
		this.syncBackgroundQuadsToCamera();
	}

	// ─── 스폰 ────────────────────────────────────────────────────────────────────

	/** 레벨 15+ — 스탯·사거리 몬스터 탄속·연사·보스 AOE 압박 가속 */
	private applyLateGameDifficulty(cfg: MonsterConfig): MonsterConfig {
		if (this.mode === 'defense') return cfg;
		const b = lateGameBrutality(this.levelSystem.level);
		const mul = cfg.isBoss ? b.bossStatMul : b.statMul;
		if (mul <= 1) return cfg;
		const aoeExtraTight =
			cfg.isBoss && cfg.aoeCooldownMs != null
				? Math.max(0.55, 0.92 - b.bossAoeBurstBonus * 0.045 - b.bossAoePeriodicExtra * 0.04)
				: 1;
		return {
			...cfg,
			hp: Math.round(cfg.hp * mul),
			attack: Math.round(cfg.attack * mul),
			defense: Math.round(cfg.defense * mul),
			speed: Math.min(cfg.speed * (1 + (mul - 1) * 0.26), cfg.isBoss ? 12 : 16),
			projectileSpeed:
				cfg.projectileSpeed != null ? cfg.projectileSpeed * (1 + (mul - 1) * 0.22) : undefined,
			fireRateMs: cfg.fireRateMs != null ? Math.max(220, cfg.fireRateMs * 0.76) : undefined,
			aoeCooldownMs:
				cfg.aoeCooldownMs != null
					? Math.max(900, cfg.aoeCooldownMs * 0.86 * aoeExtraTight)
					: undefined,
			...(cfg.isBoss
				? {
						bossAoeBurstBonus: b.bossAoeBurstBonus,
						bossAoePeriodicExtra: b.bossAoePeriodicExtra
					}
				: {})
		};
	}

	private spawnMonster(config: MonsterConfig): void {
		const pos = this.getRandomSpawnPos();
		this.monsters.push(new Monster(this.scene, pos, config));
	}

	private spawnBoss(config: MonsterConfig): void {
		this.monsters.push(new Monster(this.scene, this.getBossSpawnPos(), config));
	}

	private getRandomSpawnPos(): THREE.Vector3 {
		const b = this.stage.bounds;
		const pp = this.player.group.position;
		// 넓은 맵: 플레이어 주변 25~70 유닛 범위에서 스폰 (너무 멀거나 너무 가깝지 않게)
		const minDist = 25, maxDist = 70;
		let pos!: THREE.Vector3;
		let attempts = 0;
		do {
			const angle = Math.random() * Math.PI * 2;
			const dist  = minDist + Math.random() * (maxDist - minDist);
			const x = Math.max(b.minX + 5, Math.min(b.maxX - 5, pp.x + Math.cos(angle) * dist));
			const z = Math.max(b.minZ + 5, Math.min(b.maxZ - 5, pp.z + Math.sin(angle) * dist));
			pos = new THREE.Vector3(x, 0, z);
			attempts++;
		} while (attempts < 12 && pos.distanceTo(pp) < minDist);
		return pos;
	}

	private getBossSpawnPos(): THREE.Vector3 {
		const b = this.stage.bounds;
		const pp = this.player.group.position;
		const cx = (b.minX + b.maxX) / 2;
		const cz = (b.minZ + b.maxZ) / 2;
		return new THREE.Vector3(
			Math.max(b.minX + 4, Math.min(b.maxX - 4, cx + (cx - pp.x) * 0.6)),
			0,
			Math.max(b.minZ + 4, Math.min(b.maxZ - 4, cz + (cz - pp.z) * 0.6))
		);
	}

	private emitGameEnd(victory: boolean, coreDestroyed = false): void {
		if (this.isGameOver) return;
		this.isGameOver = true;
		EventBus.emit('survival-time-update', { seconds: this.survivalTime });
		const survivalSec = Math.floor(this.survivalTime);
		const lv = this.levelSystem.level;
		const bosses = { ...this.bossKillsByType };
		const score = computeRunScore({
			level: lv,
			survivalSeconds: survivalSec,
			bossKills: bosses
		});
		const shop = getShopSettingsForGame();
		EventBus.emit('game-over', {
			victory,
			survivalTime: survivalSec,
			bossCount: this.waveSystem.bossCount,
			level: lv,
			normalKills: this.normalMonsterKills,
			bosses,
			scoreTotal: score.total,
			scoreBoss: score.partBoss,
			scoreLevel: score.partLevel,
			scoreTime: score.partTime,
			mechBase: shop.mechBase,
			mode: this.mode,
			defenseWave: this.mode === 'defense' ? this.defenseWave : undefined,
			defenseDifficulty: this.mode === 'defense' ? this.defenseDifficulty : undefined,
			coreDestroyed
		});
	}

	private checkEnd(): void {
		if (this.player.state === 'dead') {
			this.emitGameEnd(false);
			return;
		}
		// 디펜스 승리는 최종 라운드 클리어로만 판정 (15분은 목표 시간일 뿐 강제 종료 아님)
		if (this.mode === 'survival' && this.survivalTime >= VICTORY_SURVIVAL_SECONDS) {
			this.emitGameEnd(true);
		}
	}

	// ─── 킬 이펙트 (폭발 빛 구체) ────────────────────────────────────────────────

	private spawnKillEffect(pos: THREE.Vector3): void {
		const mat = new THREE.MeshBasicMaterial({ color: 0xffcc44, transparent: true, opacity: 0.9 });
		const mesh = new THREE.Mesh(KILL_EFFECT_SPHERE_SHARED, mat);
		mesh.position.copy(pos).add(new THREE.Vector3(0, 1.2, 0));
		this.scene.add(mesh);
		this.killEffects.push({ mesh, life: 1.0 });
	}

	private updateKillEffects(dt: number): void {
		for (let i = this.killEffects.length - 1; i >= 0; i--) {
			const ef = this.killEffects[i];
			ef.life -= dt * 3.5;
			if (ef.life <= 0) {
				this.scene.remove(ef.mesh);
				(ef.mesh.material as THREE.MeshBasicMaterial).dispose();
				this.killEffects.splice(i, 1);
				continue;
			}
			const t = 1 - ef.life;
			ef.mesh.scale.setScalar(1 + t * 3.5);
			(ef.mesh.material as THREE.MeshBasicMaterial).opacity = ef.life * 0.85;
		}
	}

	/** 플레이어 미사일이 적·보스에 명중한 표면 근처 좌표 */
	private spawnMissileHitImpact(pos: THREE.Vector3): void {
		const c = this.playerMissileColor;
		const col = new THREE.Color(c);

		const ring = new THREE.Mesh(
			new THREE.RingGeometry(0.14, 0.48, 22),
			new THREE.MeshBasicMaterial({
				color: col,
				transparent: true,
				opacity: 0.92,
				side: THREE.DoubleSide,
				blending: THREE.AdditiveBlending,
				depthWrite: false
			})
		);
		ring.rotation.x = -Math.PI / 2;
		ring.position.copy(pos);
		this.scene.add(ring);
		this.missileHitEffects.push({ mesh: ring, life: 1 });

		const flash = new THREE.Mesh(
			new THREE.SphereGeometry(0.24, 8, 8),
			new THREE.MeshBasicMaterial({
				color: col,
				transparent: true,
				opacity: 0.78,
				blending: THREE.AdditiveBlending,
				depthWrite: false
			})
		);
		flash.position.copy(pos);
		this.scene.add(flash);
		this.missileHitEffects.push({ mesh: flash, life: 1 });
	}

	private updateMissileHitEffects(dt: number): void {
		for (let i = this.missileHitEffects.length - 1; i >= 0; i--) {
			const ef = this.missileHitEffects[i];
			ef.life -= dt * 5.2;
			if (ef.life <= 0) {
				this.scene.remove(ef.mesh);
				ef.mesh.geometry.dispose();
				(ef.mesh.material as THREE.Material).dispose();
				this.missileHitEffects.splice(i, 1);
				continue;
			}
			const mat = ef.mesh.material as THREE.MeshBasicMaterial;
			const isSphere = ef.mesh.geometry instanceof THREE.SphereGeometry;
			mat.opacity = ef.life * (isSphere ? 0.78 : 0.92);
			const grow = 1 + (1 - ef.life) * (isSphere ? 2.2 : 3.8);
			ef.mesh.scale.setScalar(grow);
		}
	}

	private updateKillStreak(dt: number): void {
		if (this.killStreakTimer > 0) {
			this.killStreakTimer -= dt * 1000;
			if (this.killStreakTimer <= 0) {
				this.killStreak = 0;
			}
		}
	}

	// ─── 보스 AOE 범위공격 ───────────────────────────────────────────────────────

	private static readonly AOE_RIM_COLORS: Record<BossAoeKind, number> = {
		bear: 0xff6600,
		wolf: 0x88ccff,
		dragon: 0xff4400,
		tiger: 0xffee88,
		ironlord: 0xaa66ff
	};

	private static readonly AOE_FILL_COLORS: Record<BossAoeKind, number> = {
		bear: 0xff3311,
		wolf: 0x5599ee,
		dragon: 0xff7700,
		tiger: 0xffffcc,
		ironlord: 0x7744cc
	};

	private onBossAoeRequest = (...args: unknown[]): void => {
		const d = args[0] as {
			x: number; y: number; z: number; radius: number; fillMs: number; damage: number;
			aoeKind?: BossAoeKind;
		};
		const kind: BossAoeKind = d.aoeKind ?? 'bear';

		const rimGeo = new THREE.RingGeometry(d.radius * 0.93, d.radius, 52);
		const rimMat = new THREE.MeshBasicMaterial({
			color: GameEngine.AOE_RIM_COLORS[kind],
			transparent: true,
			opacity: 0.78,
			side: THREE.DoubleSide,
			depthWrite: false
		});
		const rim = new THREE.Mesh(rimGeo, rimMat);
		rim.rotation.x = -Math.PI / 2;
		rim.position.set(d.x, d.y + 0.07, d.z);
		rim.renderOrder = 4;
		this.scene.add(rim);

		// Y축 실린더 — XZ 평면에서 반지름이 모든 방향 동일한 정원(원기둥 단면)
		const fillH = 0.07;
		const fillMat = new THREE.MeshBasicMaterial({
			color: GameEngine.AOE_FILL_COLORS[kind],
			transparent: true,
			opacity: 0,
			side: THREE.DoubleSide,
			depthWrite: false
		});
		const fillDisc = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, fillH, 72, 1, false), fillMat);
		fillDisc.position.set(d.x, d.y + 0.06 + fillH * 0.5, d.z);
		fillDisc.scale.set(0.02 * d.radius, 1, 0.02 * d.radius);
		fillDisc.renderOrder = 3;
		this.scene.add(fillDisc);

		this.aoeEffects.push({
			rim,
			fillDisc,
			maxR: d.radius,
			fillMs: d.fillMs,
			damage: d.damage,
			kind,
			elapsed: 0,
			hasDamaged: false,
			fadeTimer: 0
		});
	};

	private updateAoeEffects(dt: number): void {
		const ms = dt * 1000;
		for (let i = this.aoeEffects.length - 1; i >= 0; i--) {
			const ae = this.aoeEffects[i];
			const fillMat = ae.fillDisc.material as THREE.MeshBasicMaterial;
			const rimMat  = ae.rim.material as THREE.MeshBasicMaterial;

			if (!ae.hasDamaged) {
				ae.elapsed += ms;
				const progress = Math.min(1, ae.elapsed / ae.fillMs);
				const radScale = Math.max(0.02, progress) * ae.maxR;
				ae.fillDisc.scale.set(radScale, 1, radScale);
				fillMat.opacity = progress * 0.62;
				rimMat.opacity = progress > 0.82
					? 0.45 + Math.sin(progress * Math.PI * 18) * 0.48
					: 0.78;

				if (progress >= 1) {
					ae.hasDamaged = true;
					fillMat.opacity = 0.82;
					rimMat.opacity = 1;
					const cx = ae.fillDisc.position.x;
					const cz = ae.fillDisc.position.z;
					const pp = this.player.group.position;
					const dx = pp.x - cx;
					const dz = pp.z - cz;
					if (Math.sqrt(dx * dx + dz * dz) <= ae.maxR) {
						const away = new THREE.Vector3(dx, 0, dz).normalize();
						this.player.takeDamage(ae.damage, away);
						EventBus.emit('damage-number', {
							pos: new THREE.Vector3(pp.x, pp.y + 1.5, pp.z),
							amount: ae.damage,
							type: 'take'
						});
					}
					if (this.defense) {
						const coreDist = Math.hypot(
							this.defense.corePos.x - cx,
							this.defense.corePos.z - cz
						);
						if (coreDist <= ae.maxR + DEFENSE.coreRadius) {
							this.damageDefenseCore(ae.damage * DEFENSE.coreAoeDamageRatio);
						}
					}
					this.spawnBossStrike(ae.kind, cx, ae.fillDisc.position.y, cz, ae.maxR);
				}
			} else {
				ae.fadeTimer += ms;
				const fade = 1 - Math.min(1, ae.fadeTimer / 480);
				fillMat.opacity = 0.82 * fade;
				rimMat.opacity = fade;
				if (fade <= 0) {
					this.scene.remove(ae.fillDisc, ae.rim);
					ae.fillDisc.geometry.dispose();
					ae.rim.geometry.dispose();
					fillMat.dispose();
					rimMat.dispose();
					this.aoeEffects.splice(i, 1);
				}
			}
		}
	}

	private spawnBossStrike(kind: BossAoeKind, x: number, y: number, z: number, r: number): void {
		const meshes: THREE.Mesh[] = [];
		const lights: THREE.PointLight[] = [];
		const groundY = y + 0.08;

		if (kind === 'bear') {
			const coreR = Math.max(0.52, r * 0.21);
			const coreMat = new THREE.MeshStandardMaterial({
				color: 0xff5530,
				emissive: new THREE.Color(0xff2200),
				emissiveIntensity: 1.35,
				roughness: 0.28,
				metalness: 0.55
			});
			const core = new THREE.Mesh(new THREE.IcosahedronGeometry(coreR, 1), coreMat);
			core.position.set(x, y + 17.5, z);
			core.castShadow = true;
			this.scene.add(core);
			meshes.push(core);

			for (let i = 0; i < 5; i++) {
				const ember = new THREE.Mesh(
					new THREE.SphereGeometry(Math.max(0.14, r * 0.055), 7, 6),
					new THREE.MeshBasicMaterial({
						color: i < 2 ? 0xffcc66 : 0xff5522,
						transparent: true,
						opacity: 0.78
					})
				);
				ember.position.copy(core.position);
				this.scene.add(ember);
				meshes.push(ember);
			}

			const shock = new THREE.Mesh(
				new THREE.RingGeometry(0.06, 0.22, 40),
				new THREE.MeshBasicMaterial({
					color: 0xfff0cc,
					transparent: true,
					opacity: 0,
					side: THREE.DoubleSide,
					depthWrite: false
				})
			);
			shock.rotation.x = -Math.PI / 2;
			shock.position.set(x, groundY + 0.11, z);
			this.scene.add(shock);
			meshes.push(shock);

			const Lmain = new THREE.PointLight(0xff7722, Math.min(11, r * 0.5), r * 5.5);
			const Lsub = new THREE.PointLight(0xffaa55, 5, r * 2.8);
			Lmain.position.copy(core.position);
			Lsub.position.copy(core.position);
			this.scene.add(Lmain, Lsub);
			lights.push(Lmain, Lsub);

			this.bossStrikeAnims.push({
				kind,
				meshes,
				lights,
				t: 0,
				groundY,
				cx: x,
				cz: z,
				r,
				bearExtra: { phase: 'fall', impactT: 0, hist: [] }
			});
			return;
		}

		if (kind === 'wolf') {
			const n = 7;
			for (let k = 0; k < n; k++) {
				const ang = (k / n) * Math.PI * 2;
				const blade = new THREE.Mesh(
					new THREE.BoxGeometry(r * 0.06, 0.08, r * 0.92),
					new THREE.MeshBasicMaterial({ color: 0xaaeeff, transparent: true, opacity: 0.95 })
				);
				blade.position.set(x + Math.cos(ang) * r * 0.32, groundY + 0.06, z + Math.sin(ang) * r * 0.32);
				blade.rotation.y = ang;
				this.scene.add(blade);
				meshes.push(blade);
			}
			this.bossStrikeAnims.push({ kind, meshes, lights, t: 0, groundY, cx: x, cz: z, r });
			return;
		}

		if (kind === 'dragon') {
			const ball = new THREE.Mesh(
				new THREE.SphereGeometry(r * 0.34, 16, 16),
				new THREE.MeshBasicMaterial({ color: 0xff4400, transparent: true, opacity: 0.88 })
			);
			ball.position.set(x, groundY + r * 0.14, z);
			this.scene.add(ball);
			meshes.push(ball);
			const L = new THREE.PointLight(0xff3300, 8, r * 3);
			L.position.copy(ball.position);
			this.scene.add(L);
			lights.push(L);
			this.bossStrikeAnims.push({ kind, meshes, lights, t: 0, groundY, cx: x, cz: z, r });
			return;
		}

		if (kind === 'tiger') {
			for (let b = 0; b < 5; b++) {
				const ang = (b / 5) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
				const bolt = new THREE.Mesh(
					new THREE.CylinderGeometry(0.06, 0.12, r * 1.15, 6),
					new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.96 })
				);
				bolt.position.set(x + Math.cos(ang) * r * 0.22, groundY + r * 0.52, z + Math.sin(ang) * r * 0.22);
				this.scene.add(bolt);
				meshes.push(bolt);
			}
			const L = new THREE.PointLight(0xaaccff, 12, r * 2.6);
			L.position.set(x, groundY + 1, z);
			this.scene.add(L);
			lights.push(L);
			this.bossStrikeAnims.push({ kind, meshes, lights, t: 0, groundY, cx: x, cz: z, r });
			return;
		}

		const torus = new THREE.Mesh(
			new THREE.TorusGeometry(r * 0.42, r * 0.06, 10, 32),
			new THREE.MeshBasicMaterial({ color: 0xaa66ff, transparent: true, opacity: 0.9 })
		);
		torus.rotation.x = Math.PI / 2;
		torus.position.set(x, groundY + 0.1, z);
		this.scene.add(torus);
		meshes.push(torus);
		const L2 = new THREE.PointLight(0x9966ff, 5, r * 2);
		L2.position.set(x, groundY + 0.5, z);
		this.scene.add(L2);
		lights.push(L2);
		this.bossStrikeAnims.push({ kind, meshes, lights, t: 0, groundY, cx: x, cz: z, r });
	}

	private updateBossStrikeAnims(dt: number): void {
		for (let i = this.bossStrikeAnims.length - 1; i >= 0; i--) {
			const fx = this.bossStrikeAnims[i];
			fx.t += dt;

			const disposeFx = (): void => {
				for (const m of fx.meshes) {
					this.scene.remove(m);
					m.geometry.dispose();
					(m.material as THREE.Material).dispose();
				}
				for (const L of fx.lights) {
					this.scene.remove(L);
					L.dispose();
				}
				this.bossStrikeAnims.splice(i, 1);
			};

			if (fx.kind === 'bear' && fx.bearExtra) {
				const core = fx.meshes[0];
				const shock = fx.meshes[6];
				const be = fx.bearExtra;

				if (be.phase === 'fall') {
					const accel = 1 + fx.t * 0.45;
					core.position.y -= dt * (54 * accel);
					const fallFrac = Math.min(1, (fx.groundY + 17.5 - core.position.y) / 17);
					core.position.x = fx.cx + Math.sin(fx.t * 15 + fx.r) * 0.55 * fallFrac;
					core.position.z = fx.cz + Math.cos(fx.t * 12.5) * 0.5 * fallFrac;
					core.rotation.x += dt * 6.2;
					core.rotation.y += dt * 8.5;
					core.rotation.z += dt * 3.8;

					be.hist.unshift(core.position.clone());
					if (be.hist.length > 22) be.hist.pop();

					for (let j = 1; j <= 5; j++) {
						const hi = Math.min(be.hist.length - 1, j * 3 + 1);
						const tgt = be.hist[hi] ?? core.position;
						fx.meshes[j].position.lerp(tgt, 0.62);
						const em = fx.meshes[j].material as THREE.MeshBasicMaterial;
						em.opacity = Math.max(0.2, 0.82 - j * 0.11 + Math.sin(fx.t * 22 + j) * 0.1);
					}

					fx.lights[0].position.copy(core.position);
					fx.lights[1].position.copy(core.position).add(new THREE.Vector3(0, -1.4, 0));
					fx.lights[0].intensity = Math.min(13, 6.5 + fx.t * 3.5);

					if (core.position.y <= fx.groundY + 0.38) {
						be.phase = 'impact';
						core.position.y = fx.groundY + 0.32;
						this.camCtrl.shake(0.62, 280);
						(shock.material as THREE.MeshBasicMaterial).opacity = 0.92;
					}
				} else {
					be.impactT += dt;
					const imp = be.impactT;
					shock.scale.setScalar(1 + imp * (fx.r * 4.8));
					(shock.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.92 - imp * 2.6);
					const cr = core.material as THREE.MeshStandardMaterial;
					core.scale.setScalar(Math.max(0.12, 1 - imp * 3.8));
					cr.emissiveIntensity = 1.35 + imp * 10;
					for (let j = 1; j <= 5; j++) {
						fx.meshes[j].position.y += dt * 3.2;
						(fx.meshes[j].material as THREE.MeshBasicMaterial).opacity *= 0.9;
					}
					fx.lights[0].intensity = Math.max(0, 13 - imp * 28);
					fx.lights[1].intensity = Math.max(0, 5 - imp * 14);
					if (imp > 0.48) disposeFx();
				}
				continue;
			}

			if (fx.kind === 'wolf') {
				for (const m of fx.meshes) {
					m.rotation.y += dt * 5.5;
					(m.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - fx.t / 0.52);
				}
				if (fx.t > 0.52) disposeFx();
				continue;
			}

			if (fx.kind === 'dragon') {
				const m = fx.meshes[0];
				const sc = 1 + fx.t * 2.9;
				m.scale.setScalar(sc);
				(m.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.88 - fx.t * 1.15);
				for (const L of fx.lights) L.intensity = Math.max(0, 8 - fx.t * 13);
				if (fx.t > 0.62) disposeFx();
				continue;
			}

			if (fx.kind === 'tiger') {
				for (const m of fx.meshes) {
					const mat = m.material as THREE.MeshBasicMaterial;
					mat.opacity = fx.t < 0.08 ? 1 : Math.max(0, 1 - (fx.t - 0.08) / 0.34);
				}
				for (const L of fx.lights) L.intensity = Math.max(0, 12 - fx.t * 21);
				if (fx.t > 0.48) disposeFx();
				continue;
			}

			const tor = fx.meshes[0];
			const pulse = 1 + Math.sin(fx.t * 14) * 0.12;
			tor.scale.setScalar(pulse * (1 + fx.t * 0.55));
			(tor.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.9 - fx.t * 1.05);
			for (const L of fx.lights) L.intensity = Math.max(0, 5 - fx.t * 7.5);
			if (fx.t > 0.68) disposeFx();
		}
	}

	// ─── 몬스터 분리힘 (서로 겹치지 않도록) ─────────────────────────────────────

	private resolveMonsterSeparation(a: Monster, b: Monster): void {
		const MIN = 1.1;
		if (a.isDead() || b.isDead()) return;
		if (!!a.config.isFlying !== !!b.config.isFlying) return;
		const dx = b.group.position.x - a.group.position.x;
		const dz = b.group.position.z - a.group.position.z;
		const d2 = dx * dx + dz * dz;
		const minD = MIN * ((a.config.scale + b.config.scale) * 0.5);
		if (d2 >= minD * minD || d2 <= 0.001) return;
		const d = Math.sqrt(d2);
		const push = (minD - d) * 0.5;
		const nx = dx / d,
			nz = dz / d;
		a.group.position.x -= nx * push;
		a.group.position.z -= nz * push;
		b.group.position.x += nx * push;
		b.group.position.z += nz * push;
	}

	/** 3×3 셀 이웃만 검사 + 다수일 때 격프레임으로 비용 절감 */
	private separateMonsters(): void {
		let alive = 0;
		for (const m of this.monsters) {
			if (!m.isDead()) alive++;
		}
		if (alive > 40 && (this.simFrame & 1)) return;

		const CELL = 5;
		const map = this.separateCellBuckets;
		for (const arr of map.values()) {
			arr.length = 0;
			this.separateBucketPool.push(arr);
		}
		map.clear();

		for (let i = 0; i < this.monsters.length; i++) {
			const m = this.monsters[i];
			if (m.isDead()) continue;
			const ix = Math.floor(m.group.position.x / CELL);
			const iz = Math.floor(m.group.position.z / CELL);
			const key = ix + ',' + iz;
			let bucket = map.get(key);
			if (!bucket) {
				bucket = this.separateBucketPool.pop() ?? [];
				map.set(key, bucket);
			}
			bucket.push(i);
		}

		for (let i = 0; i < this.monsters.length; i++) {
			const a = this.monsters[i];
			if (a.isDead()) continue;
			const ix = Math.floor(a.group.position.x / CELL);
			const iz = Math.floor(a.group.position.z / CELL);
			for (let dx = -1; dx <= 1; dx++) {
				for (let dz = -1; dz <= 1; dz++) {
					const key = ix + dx + ',' + (iz + dz);
					const arr = map.get(key);
					if (!arr) continue;
					for (const j of arr) {
						if (j <= i) continue;
						this.resolveMonsterSeparation(a, this.monsters[j]);
					}
				}
			}
		}
	}

	// ─── 재시작 ──────────────────────────────────────────────────────────────────

	private async restart(): Promise<void> {
		await refreshShopSettingsForGame();
		EventBus.off('boss-aoe-request', this.onBossAoeRequest);
		if (this.defense) {
			this.defense.dispose();
			this.defense = null;
		}
		this.clearChainLightning();
		for (const p of this.projectiles) p.dispose(this.scene);
		for (const p of this.playerProjectiles) p.dispose(this.scene);
		this.projectilePool.clear(this.scene);
		this.expShardManager.dispose(this.scene);
		for (const fx of this.bossStrikeAnims) {
			for (const m of fx.meshes) {
				this.scene.remove(m);
				m.geometry.dispose();
				(m.material as THREE.Material).dispose();
			}
			for (const L of fx.lights) {
				this.scene.remove(L);
				L.dispose();
			}
		}
		this.bossStrikeAnims = [];
		for (const ae of this.aoeEffects) {
			this.scene.remove(ae.fillDisc, ae.rim);
			ae.fillDisc.geometry.dispose();
			ae.rim.geometry.dispose();
			(ae.fillDisc.material as THREE.MeshBasicMaterial).dispose();
			(ae.rim.material as THREE.MeshBasicMaterial).dispose();
		}
		this.aoeEffects = [];
		for (const pot of this.platformHealthPotions) pot.dispose();
		this.platformHealthPotions = [];
		for (const cache of this.platformCardCaches) cache.dispose();
		this.platformCardCaches = [];
		this.projectiles = [];
		this.playerProjectiles = [];
		this.damageNumbers.clear();
		while (this.scene.children.length > 0) this.scene.remove(this.scene.children[0]);
		this.setupLights();
		this.initGame();
		this.applyDifficultyTheme(this.waveSystem.diffTier);
		this.syncVisualThemeTextures();
	}

	private onResize(): void {
		const w = this.container.clientWidth;
		const h = this.container.clientHeight;
		if (w < 10 || h < 10) return;
		this.camera.aspect = w / h;
		// 세로 화면에서는 수평 시야가 좁아지므로 FOV를 넓혀 적 접근을 볼 수 있게 한다.
		// 데스크톱 좁은 창까지 바꾸지 않도록 모바일 프로필에서만 적용한다.
		if (this.quality.isMobile) {
			this.camera.fov = this.camera.aspect < 1 ? 74 : this.camera.aspect < 1.4 ? 68 : 62;
		}
		this.camera.updateProjectionMatrix();
		this.applyRenderScale();
		this.relayoutBackgroundQuads();
	}

	/** 렌더 버퍼 크기만 바꾼다 (동적 해상도 단계 변경 시 배경 쿼드 재생성 방지) */
	private applyRenderScale(): void {
		const w = this.container.clientWidth;
		const h = this.container.clientHeight;
		if (w < 10 || h < 10) return;
		this.renderer.setPixelRatio(
			Math.min(window.devicePixelRatio, this.quality.maxPixelRatio) * this.renderScale
		);
		this.renderer.setSize(w, h);
	}

	/**
	 * 동적 해상도: 모바일에서만 동작한다.
	 * 프레임 시간 EMA가 목표를 넘으면 렌더 스케일을 단계적으로 낮추고,
	 * 충분히 여유가 있는 구간이 연속될 때만 천천히 되돌린다 (히스테리시스).
	 */
	private updateDynamicResolution(): void {
		if (!this.quality.isMobile) return;
		const now = performance.now();
		if (this.lastFrameAt > 0) {
			const frameMs = now - this.lastFrameAt;
			// 탭 복귀·셰이더 컴파일 같은 단발 히치는 EMA에 넣지 않는다.
			if (frameMs <= 100) {
				this.frameMsEma += (frameMs - this.frameMsEma) * 0.05;
			}
		}
		this.lastFrameAt = now;

		// 일시정지·카드 모달 중에는 스케일을 조절하지 않는다 (EMA만 수렴시켜 재개 시 튀지 않게).
		if (this.isGameOver || this.isLevelUpPaused || this.isEscapePaused) return;
		// 설치(탑다운) 모드도 조절하지 않는다. 정적인 화면에서 캔버스 리사이즈가
		// 반복되면 얇은 가이드 링이 깜빡이는 것처럼 보인다.
		if (this.defense && this.defensePhase === 'waiting' && this.defenseView === 'map') return;

		this.dynResCooldownMs -= this.frameMsEma;
		if (this.dynResCooldownMs > 0) return;
		this.dynResCooldownMs = 1200;

		// 60Hz 기기의 정상 프레임은 16.7ms다. 하향은 20ms(약 50fps 미만)부터,
		// 상향 복귀는 17.5ms 이하가 이어질 때만 — 두 임계 모두 60Hz에서 도달 가능하다.
		if (this.frameMsEma > 20 && this.renderScale > this.quality.minRenderScale) {
			this.renderScale = Math.max(this.quality.minRenderScale, this.renderScale - 0.1);
			this.dynResGoodWindows = 0;
			this.applyRenderScale();
		} else if (this.frameMsEma < 17.5 && this.renderScale < 1) {
			this.dynResGoodWindows++;
			if (this.dynResGoodWindows >= 3) {
				this.renderScale = Math.min(1, this.renderScale + 0.05);
				this.dynResGoodWindows = 0;
				this.applyRenderScale();
			}
		} else {
			this.dynResGoodWindows = 0;
		}
	}

	private lastBackgroundAspect = 0;
	private lastBackgroundFov = 0;

	private relayoutBackgroundQuads(): void {
		if (!this.backgroundQuadGroup || !this.backgroundTexture) return;
		// 화면 비율·FOV가 그대로면 지오메트리를 다시 만들 이유가 없다.
		if (
			Math.abs(this.camera.aspect - this.lastBackgroundAspect) < 0.01 &&
			this.camera.fov === this.lastBackgroundFov
		)
			return;
		this.lastBackgroundAspect = this.camera.aspect;
		this.lastBackgroundFov = this.camera.fov;
		const mesh = this.backgroundQuadGroup.children[0] as THREE.Mesh | undefined;
		if (!mesh) return;
		const d = BACKGROUND_QUAD_DISTANCE;
		const vFov = THREE.MathUtils.degToRad(this.camera.fov);
		const halfH = d * Math.tan(vFov * 0.5);
		const halfW = halfH * this.camera.aspect;
		const sub = BACKGROUND_PLANE_SUBDIV;
		mesh.geometry.dispose();
		mesh.geometry = new THREE.PlaneGeometry(halfW * 2, halfH * 2, sub, sub);
		mesh.position.set(0, 0, -d);
	}

	destroy(): void {
		cancelAnimationFrame(this.animId);
		if (this.resizeRaf) cancelAnimationFrame(this.resizeRaf);
		if (this.firstFrameNotifyRaf) cancelAnimationFrame(this.firstFrameNotifyRaf);
		window.removeEventListener('resize', this.resizeHandler);
		window.removeEventListener('orientationchange', this.resizeHandler);
		window.visualViewport?.removeEventListener('resize', this.resizeHandler);
		resetVirtualInput();
		EventBus.off('restart-game', this.restartHandler);
		EventBus.off('boss-defeated', this.bossDefeatedHandler);
		EventBus.off('enemy-projectile', this.enemyProjectileHandler);
		EventBus.off('upgrade-chosen', this.upgradeChosenHandler);
		EventBus.off('player-hit', this.playerHitHandler);
		EventBus.off('player-boundary-fall', this.boundaryFallShakeHandler);
		EventBus.off('game-pause-set', this.pauseSetHandler);
		EventBus.off('defense-build-at', this.defenseBuildAtHandler);
		EventBus.off('defense-repair', this.defenseRepairHandler);
		EventBus.off('defense-reclaim', this.defenseReclaimHandler);
		EventBus.off('defense-upgrade', this.defenseUpgradeHandler);
		EventBus.off('defense-evolve', this.defenseEvolveHandler);
		EventBus.off('defense-move', this.defenseMoveHandler);
		EventBus.off('defense-map-view', this.defenseMapViewHandler);
		EventBus.off('defense-map-hover', this.defenseMapHoverHandler);
		EventBus.off('defense-map-select', this.defenseMapSelectHandler);
		EventBus.off('defense-show-ranges', this.defenseShowRangesHandler);
		EventBus.off('defense-view-mode', this.defenseViewModeHandler);
		EventBus.off('defense-start-round', this.defenseStartRoundHandler);
		if (this.defense) {
			this.defense.dispose();
			this.defense = null;
		}
		this.clearChainLightning();
		for (const fx of this.bossStrikeAnims) {
			for (const m of fx.meshes) {
				this.scene.remove(m);
				m.geometry.dispose();
				(m.material as THREE.Material).dispose();
			}
			for (const L of fx.lights) {
				this.scene.remove(L);
				L.dispose();
			}
		}
		this.bossStrikeAnims = [];
		for (const ae of this.aoeEffects) {
			this.scene.remove(ae.fillDisc, ae.rim);
			ae.fillDisc.geometry.dispose();
			ae.rim.geometry.dispose();
			(ae.fillDisc.material as THREE.MeshBasicMaterial).dispose();
			(ae.rim.material as THREE.MeshBasicMaterial).dispose();
		}
		this.aoeEffects = [];
		for (const pot of this.platformHealthPotions) pot.dispose();
		this.platformHealthPotions = [];
		for (const cache of this.platformCardCaches) cache.dispose();
		this.platformCardCaches = [];
		this.input.destroy();
		this.damageNumbers.destroy();
		for (const p of this.projectiles) p.dispose(this.scene);
		for (const p of this.playerProjectiles) p.dispose(this.scene);
		this.projectilePool.clear(this.scene);
		this.expShardManager.dispose(this.scene);
		for (const ef of this.missileHitEffects) {
			this.scene.remove(ef.mesh);
			ef.mesh.geometry.dispose();
			(ef.mesh.material as THREE.Material).dispose();
		}
		this.missileHitEffects = [];
		this.clearBackgroundQuads();
		if (this.backgroundTexture) {
			this.backgroundTexture.dispose();
			this.backgroundTexture = null;
		}
		this.scene.background = null;
		this.renderer.dispose();
		try {
			this.renderer.forceContextLoss();
		} catch {
			/* WEBGL_lose_context 미지원 등 */
		}
		if (this.renderer.domElement.parentElement) {
			this.renderer.domElement.parentElement.removeChild(this.renderer.domElement);
		}
	}
}
