<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import {
		queueVirtualDash,
		queueVirtualJump,
		resetVirtualInput,
		setVirtualMove
	} from '$lib/game/bridge/virtualInput';
	import { getMobileOverride, getQualityProfile } from '$lib/game/core/qualityProfile';

	interface Props {
		/** 카드 모달·일시정지·게임오버 중에는 숨긴다 */
		visible: boolean;
		onPause: () => void;
		/** 디펜스 모드에서는 상단 패널과 겹치는 세로 힌트를 숨긴다 */
		defense?: boolean;
	}

	let { visible, onPause, defense = false }: Props = $props();

	// ?mobile=1 강제 프로필에서는 데스크톱에서도 터치 UI를 확인할 수 있게 한다.
	const forceShow = getQualityProfile().isMobile;
	const forceHide = getMobileOverride() === 'off';

	const STICK_RADIUS = 44;
	const DEADZONE = 0.12;

	let stickEl: HTMLDivElement | undefined = $state(undefined);
	let knobX = $state(0);
	let knobY = $state(0);
	let activePointerId: number | null = null;
	let stickRect: DOMRect | null = null;

	function updateStick(e: PointerEvent): void {
		if (!stickRect) return;
		const rect = stickRect;
		let dx = e.clientX - (rect.left + rect.width / 2);
		let dy = e.clientY - (rect.top + rect.height / 2);
		const len = Math.hypot(dx, dy);
		if (len > STICK_RADIUS) {
			dx = (dx / len) * STICK_RADIUS;
			dy = (dy / len) * STICK_RADIUS;
		}
		knobX = dx;
		knobY = dy;
		const nx = dx / STICK_RADIUS;
		const nz = dy / STICK_RADIUS;
		const mag = Math.hypot(nx, nz);
		if (mag < DEADZONE) {
			setVirtualMove(0, 0);
		} else {
			// 데드존 경계에서 속도가 0부터 이어지도록 크기를 재스케일한다.
			const scaled = Math.min(1, (mag - DEADZONE) / (1 - DEADZONE)) / mag;
			// 화면 위쪽(dy<0)이 전진(moveZ<0) — 키보드 W와 같은 축
			setVirtualMove(nx * scaled, nz * scaled);
		}
	}

	function onStickDown(e: PointerEvent): void {
		e.preventDefault();
		if (activePointerId !== null) return;
		activePointerId = e.pointerId;
		stickRect = stickEl?.getBoundingClientRect() ?? null;
		stickEl?.setPointerCapture(e.pointerId);
		updateStick(e);
	}

	function onStickMove(e: PointerEvent): void {
		if (e.pointerId !== activePointerId) return;
		e.preventDefault();
		updateStick(e);
	}

	function resetStick(): void {
		activePointerId = null;
		stickRect = null;
		knobX = 0;
		knobY = 0;
		setVirtualMove(0, 0);
	}

	function endStick(e: PointerEvent): void {
		if (e.pointerId !== activePointerId) return;
		resetStick();
	}

	function pressJump(e: PointerEvent): void {
		e.preventDefault();
		queueVirtualJump();
	}

	function pressDash(e: PointerEvent): void {
		e.preventDefault();
		queueVirtualDash();
	}

	function pressPause(e: PointerEvent): void {
		e.preventDefault();
		onPause();
	}

	$effect(() => {
		if (!visible) {
			activePointerId = null;
			knobX = 0;
			knobY = 0;
			resetVirtualInput();
		}
	});

	onMount(() => {
		// 알림 스와이프·앱 전환으로 포인터 캡처가 비정상 해제돼도 이동이 고착되지 않게 한다.
		const onVisibility = (): void => {
			if (document.hidden) resetStick();
		};
		window.addEventListener('blur', resetStick);
		document.addEventListener('visibilitychange', onVisibility);
		return () => {
			window.removeEventListener('blur', resetStick);
			document.removeEventListener('visibilitychange', onVisibility);
		};
	});

	onDestroy(() => {
		resetVirtualInput();
	});
</script>

{#if visible}
	<div class="touch-controls" class:force-show={forceShow} class:force-hide={forceHide}>
		{#if !defense}<p class="portrait-hint">가로 모드 권장 · Landscape recommended</p>{/if}

		<div
			class="stick"
			role="application"
			aria-label="이동 조이스틱"
			bind:this={stickEl}
			onpointerdown={onStickDown}
			onpointermove={onStickMove}
			onpointerup={endStick}
			onpointercancel={endStick}
			onlostpointercapture={endStick}
			oncontextmenu={(e) => e.preventDefault()}
		>
			<div class="stick-knob" style="transform: translate({knobX}px, {knobY}px);"></div>
		</div>

		<div class="touch-buttons">
			<button
				type="button"
				class="touch-btn touch-btn--pause"
				aria-label="일시정지"
				onpointerdown={pressPause}
				onclick={(e) => e.detail === 0 && onPause()}
				oncontextmenu={(e) => e.preventDefault()}
			>
				<span class="pause-bars" aria-hidden="true"></span>
			</button>
			<button
				type="button"
				class="touch-btn touch-btn--dash"
				aria-label="대쉬"
				onpointerdown={pressDash}
				onclick={(e) => e.detail === 0 && queueVirtualDash()}
				oncontextmenu={(e) => e.preventDefault()}
			>
				DASH
			</button>
			<button
				type="button"
				class="touch-btn touch-btn--jump"
				aria-label="점프"
				onpointerdown={pressJump}
				onclick={(e) => e.detail === 0 && queueVirtualJump()}
				oncontextmenu={(e) => e.preventDefault()}
			>
				JUMP
			</button>
		</div>
	</div>
{/if}

<style>
	/* 데스크톱(마우스 주 입력)에서는 아예 보이지 않는다 */
	.touch-controls {
		display: none;
	}

	@media (pointer: coarse) {
		.touch-controls {
			display: block;
		}
	}

	.touch-controls.force-show {
		display: block;
	}

	/* ?mobile=0 강제 해제 시에는 터치 기기에서도 숨긴다 */
	.touch-controls.force-hide {
		display: none;
	}

	.touch-controls {
		position: absolute;
		inset: 0;
		z-index: 30;
		pointer-events: none;
		touch-action: none;
		-webkit-user-select: none;
		user-select: none;
		-webkit-tap-highlight-color: transparent;
		font-family: var(--g-font);
	}

	.portrait-hint {
		display: none;
	}

	@media (orientation: portrait) {
		.portrait-hint {
			display: block;
			position: absolute;
			/* 상단 HUD·디펜스 패널 구역 아래 */
			top: calc(env(safe-area-inset-top, 0px) + 214px);
			left: 50%;
			transform: translateX(-50%);
			margin: 0;
			padding: 6px 14px;
			border-radius: 999px;
			background: rgba(9, 19, 34, 0.88);
			border: 1px solid var(--g-line);
			box-shadow: var(--g-shadow);
			color: var(--g-ink);
			font-size: 0.7rem;
			font-weight: 800;
			letter-spacing: 0.04em;
			white-space: nowrap;
			pointer-events: none;
		}
	}

	/* ── 조이스틱 ── */
	.stick {
		position: absolute;
		left: calc(env(safe-area-inset-left, 0px) + 18px);
		bottom: calc(env(safe-area-inset-bottom, 0px) + 42px);
		width: 124px;
		height: 124px;
		border-radius: 50%;
		background:
			radial-gradient(circle at center, transparent 56%, rgba(25, 211, 255, 0.1) 57%, transparent 72%),
			radial-gradient(circle at center, rgba(10, 26, 48, 0.42), rgba(6, 16, 32, 0.55));
		border: 2px solid rgba(25, 211, 255, 0.45);
		box-shadow:
			0 8px 24px rgba(0, 0, 0, 0.4),
			inset 0 0 24px rgba(25, 211, 255, 0.12);
		pointer-events: auto;
		touch-action: none;
	}
	.stick::before,
	.stick::after {
		content: '';
		position: absolute;
		background: rgba(160, 220, 255, 0.35);
		border-radius: 2px;
		pointer-events: none;
	}
	.stick::before {
		left: 50%;
		top: 7px;
		width: 3px;
		height: 10px;
		transform: translateX(-50%);
		box-shadow: 0 100px 0 rgba(160, 220, 255, 0.35);
	}
	.stick::after {
		top: 50%;
		left: 7px;
		height: 3px;
		width: 10px;
		transform: translateY(-50%);
		box-shadow: 100px 0 0 rgba(160, 220, 255, 0.35);
	}

	.stick-knob {
		position: absolute;
		left: 50%;
		top: 50%;
		width: 56px;
		height: 56px;
		margin: -28px 0 0 -28px;
		border-radius: 50%;
		background: radial-gradient(
			circle at 35% 28%,
			rgba(200, 246, 255, 0.95),
			rgba(25, 160, 230, 0.85) 58%,
			rgba(8, 90, 160, 0.9)
		);
		border: 2px solid rgba(190, 242, 255, 0.9);
		box-shadow:
			0 4px 16px rgba(0, 0, 0, 0.5),
			inset 0 -4px 8px rgba(0, 40, 90, 0.45);
		pointer-events: none;
	}

	/* ── 액션 버튼 ── */
	.touch-buttons {
		position: absolute;
		right: calc(env(safe-area-inset-right, 0px) + 16px);
		bottom: calc(env(safe-area-inset-bottom, 0px) + 42px);
		display: flex;
		align-items: flex-end;
		gap: 12px;
		pointer-events: none;
	}

	.touch-btn {
		pointer-events: auto;
		touch-action: none;
		border-radius: 50%;
		border: 2px solid rgba(25, 211, 255, 0.55);
		background: radial-gradient(
			circle at 35% 28%,
			rgba(70, 140, 205, 0.62),
			rgba(10, 34, 66, 0.68) 70%
		);
		box-shadow:
			0 6px 20px rgba(0, 0, 0, 0.45),
			inset 0 1px 0 rgba(255, 255, 255, 0.3),
			inset 0 -5px 10px rgba(0, 20, 50, 0.5);
		color: #eaf6ff;
		font-family: var(--g-font);
		font-weight: 900;
		letter-spacing: 0.1em;
		text-shadow: 0 1px 3px rgba(0, 20, 50, 0.8);
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 0;
		-webkit-tap-highlight-color: transparent;
		transition:
			transform 0.07s ease,
			filter 0.1s ease;
	}

	.touch-btn:active {
		transform: scale(0.93);
		filter: brightness(1.35);
	}

	.touch-btn--jump {
		width: 86px;
		height: 86px;
		font-size: 0.8rem;
		border-color: rgba(120, 255, 170, 0.65);
		background: radial-gradient(
			circle at 35% 28%,
			rgba(80, 220, 140, 0.6),
			rgba(12, 80, 44, 0.68) 70%
		);
	}

	.touch-btn--dash {
		width: 68px;
		height: 68px;
		font-size: 0.7rem;
		margin-bottom: 6px;
		border-color: rgba(255, 211, 77, 0.65);
		background: radial-gradient(
			circle at 35% 28%,
			rgba(255, 205, 90, 0.55),
			rgba(110, 76, 8, 0.68) 70%
		);
	}

	.touch-btn--pause {
		position: absolute;
		right: 2px;
		bottom: 106px;
		width: 46px;
		height: 46px;
		border-radius: var(--g-radius-sm);
	}

	.pause-bars {
		display: block;
		width: 15px;
		height: 17px;
		border-left: 5px solid #eaf6ff;
		border-right: 5px solid #eaf6ff;
		box-sizing: border-box;
	}
</style>
