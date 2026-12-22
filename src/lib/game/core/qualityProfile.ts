/**
 * 모바일 품질 프로필.
 *
 * 데스크톱 기준 설정(픽셀 비율 상한 2, MSAA, PCFSoft 그림자, 동시 적 72)을
 * 그대로 쓰면 모바일 GPU가 픽셀 수와 드로우콜에 눌려 프레임이 무너진다.
 * 터치 기기에서는 해상도·그림자·엔티티 상한을 낮춘 프로필로 시작하고,
 * GameEngine의 동적 해상도가 실측 프레임 시간에 맞춰 렌더 스케일을 조절한다.
 *
 * 테스트용 오버라이드: `?mobile=1` 강제 적용, `?mobile=0` 강제 해제.
 */
export interface QualityProfile {
	/** 모바일 프로필 적용 여부 */
	isMobile: boolean;
	/** renderer.setPixelRatio 상한 (동적 해상도 스케일이 여기에 곱해진다) */
	maxPixelRatio: number;
	/** WebGLRenderer antialias — 생성 시점에만 정할 수 있다 */
	antialias: boolean;
	/** 그림자 맵 사용 여부 */
	shadowsEnabled: boolean;
	/** 동시 생존 일반 적 상한 */
	maxAliveMonsters: number;
	/** 동시 데미지 숫자 DOM 상한 */
	maxDamageNumbers: number;
	/** 미니맵 갱신 주기(ms) */
	minimapIntervalMs: number;
	/** 생존 시간 HUD emit 주기(ms) */
	survivalEmitIntervalMs: number;
	/** 동적 해상도 하한 스케일 (1 = 프로필 상한 그대로) */
	minRenderScale: number;
}

const DESKTOP_PROFILE: QualityProfile = {
	isMobile: false,
	maxPixelRatio: 2,
	antialias: true,
	shadowsEnabled: true,
	maxAliveMonsters: 72,
	maxDamageNumbers: 48,
	minimapIntervalMs: 150,
	survivalEmitIntervalMs: 500,
	minRenderScale: 1
};

const MOBILE_PROFILE: QualityProfile = {
	isMobile: true,
	// DPR 3 기기에서 상한 2면 CSS 픽셀의 4배를 그린다. 1.25로 낮추면 약 61% 절감.
	maxPixelRatio: 1.25,
	antialias: false,
	// 그림자 패스는 씬을 한 번 더 그린다. 모바일에서는 끄는 쪽이 체감이 크다.
	shadowsEnabled: false,
	maxAliveMonsters: 40,
	maxDamageNumbers: 20,
	minimapIntervalMs: 300,
	survivalEmitIntervalMs: 1000,
	minRenderScale: 0.6
};

/** 터치 중심 기기인지 — 마우스가 주 입력인 터치 노트북은 제외한다. */
export function isTouchPrimaryDevice(): boolean {
	if (typeof window === 'undefined') return false;
	// (pointer: coarse)는 '주 입력'이 터치인 기기에서만 참이다.
	// 터치 UI 표시 조건(TouchControls의 미디어 쿼리)과 같은 기준을 쓴다.
	return window.matchMedia?.('(pointer: coarse)').matches ?? false;
}

/** URL 오버라이드 상태 — 터치 UI 표시를 프로필과 같은 방향으로 강제하기 위함 */
export function getMobileOverride(): 'on' | 'off' | null {
	if (typeof window === 'undefined') return null;
	const v = new URLSearchParams(window.location.search).get('mobile');
	return v === '1' ? 'on' : v === '0' ? 'off' : null;
}

let cached: Readonly<QualityProfile> | null = null;

export function getQualityProfile(): Readonly<QualityProfile> {
	if (cached) return cached;
	if (typeof window === 'undefined') return DESKTOP_PROFILE;

	const override = new URLSearchParams(window.location.search).get('mobile');
	if (override === '1') {
		cached = Object.freeze(MOBILE_PROFILE);
	} else if (override === '0') {
		cached = Object.freeze(DESKTOP_PROFILE);
	} else {
		// 큰 태블릿도 GPU 부담은 모바일급이라 화면 크기로 거르지 않는다.
		cached = Object.freeze(isTouchPrimaryDevice() ? MOBILE_PROFILE : DESKTOP_PROFILE);
	}
	return cached;
}
