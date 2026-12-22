/**
 * 터치 가상 입력 상태.
 *
 * HUD의 TouchControls(Svelte)가 쓰고, 엔진의 InputManager가 읽는다.
 * EventBus 계약을 늘리지 않기 위한 단순 공유 상태이며,
 * 버튼 입력은 짧은 유효 시간 안에 소비되지 않으면 버려진다
 * (카드 모달·일시정지 중 눌린 입력이 재개 직후 튀어나오는 것 방지).
 */

const BUTTON_TTL_MS = 250;

let moveX = 0;
let moveZ = 0;
let jumpQueuedAt = 0;
let dashQueuedAt = 0;

/** 조이스틱 벡터. x: 오른쪽 +, z: 아래(화면 기준 뒤) + — 키보드 이동축과 동일. */
export function setVirtualMove(x: number, z: number): void {
	if (!Number.isFinite(x) || !Number.isFinite(z)) {
		moveX = 0;
		moveZ = 0;
		return;
	}
	const len = Math.hypot(x, z);
	if (len > 1) {
		moveX = x / len;
		moveZ = z / len;
	} else {
		moveX = x;
		moveZ = z;
	}
}

export function getVirtualMove(): { x: number; z: number } {
	return { x: moveX, z: moveZ };
}

export function queueVirtualJump(): void {
	jumpQueuedAt = performance.now();
}

export function queueVirtualDash(): void {
	dashQueuedAt = performance.now();
}

/** 큐에 유효한 점프 입력이 있으면 소비하고 true. */
export function consumeVirtualJump(): boolean {
	if (jumpQueuedAt === 0) return false;
	const fresh = performance.now() - jumpQueuedAt <= BUTTON_TTL_MS;
	jumpQueuedAt = 0;
	return fresh;
}

export function consumeVirtualDash(): boolean {
	if (dashQueuedAt === 0) return false;
	const fresh = performance.now() - dashQueuedAt <= BUTTON_TTL_MS;
	dashQueuedAt = 0;
	return fresh;
}

export function resetVirtualInput(): void {
	moveX = 0;
	moveZ = 0;
	jumpQueuedAt = 0;
	dashQueuedAt = 0;
}
