import * as THREE from 'three';
import { EventBus } from '../bridge/EventBus';

interface Entry {
	el: HTMLElement;
	pos: THREE.Vector3;
	life: number;
}

const LIFETIME_MS = 1100;
const RISE_SPEED = 2.8; // world units per second
/** 동시 DOM 노드 상한 — 다수 피격 시 레이아웃·GC 부담 완화 */
const DEFAULT_MAX_ENTRIES = 48;

export class DamageNumbers {
	private overlay: HTMLElement;
	private camera: THREE.PerspectiveCamera;
	private canvas: HTMLCanvasElement;
	private entries: Entry[] = [];
	private readonly maxEntries: number;
	private readonly _ndcScratch = new THREE.Vector3();

	private listener = (...args: unknown[]): void => {
		const d = args[0] as { pos: THREE.Vector3; amount: number; type: 'deal' | 'take' | 'heal' | 'crit' };
		this.spawn(d.pos, d.amount, d.type);
	};

	constructor(
		container: HTMLElement,
		camera: THREE.PerspectiveCamera,
		canvas: HTMLCanvasElement,
		maxEntries: number = DEFAULT_MAX_ENTRIES
	) {
		this.camera = camera;
		this.canvas = canvas;
		this.maxEntries = Math.max(4, maxEntries);

		this.overlay = document.createElement('div');
		this.overlay.style.cssText =
			'position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:5;';
		container.appendChild(this.overlay);

		EventBus.on('damage-number', this.listener);
	}

	private spawn(worldPos: THREE.Vector3, amount: number, type: 'deal' | 'take' | 'heal' | 'crit'): void {
		const el = document.createElement('span');
		const isHeal = type === 'heal';
		const isCrit = type === 'crit';
		const isDeal = type === 'deal';

		el.textContent = isHeal ? `+${amount}` : isCrit ? `★${amount}` : `${amount}`;

		const color = isHeal ? '#44ff88' : isCrit ? '#ff8800' : isDeal ? '#ffe066' : '#ff4444';
		const glow  = isHeal ? '#22aa55' : isCrit ? '#ffaa00' : isDeal ? '#ffaa00' : '#ff0000';
		const size  = isCrit ? '1.6rem' : isDeal ? '1rem' : '1.4rem';

		el.style.cssText = [
			'position:absolute','left:0','top:0',
			`font-family:'Segoe UI',system-ui,sans-serif`,
			`font-size:${size}`,
			'font-weight:900',
			`color:${color}`,
			`text-shadow:1px 1px 0 #000,-1px -1px 0 #000,0 0 8px ${glow}`,
			'pointer-events:none',
			'user-select:none',
			'transform:translate(-50%,-100%)',
			'white-space:nowrap'
		].join(';');

		this.overlay.appendChild(el);
		if (this.entries.length >= this.maxEntries) {
			const victim = this.entries.shift()!;
			victim.el.remove();
		}
		// Offset position so numbers start just above the hit point
		this.entries.push({
			el,
			pos: worldPos.clone().add(new THREE.Vector3(0, 1.0, 0)),
			life: 0
		});
	}

	update(dt: number): void {
		const cw = this.canvas.clientWidth || 1024;
		const ch = this.canvas.clientHeight || 576;

		for (let i = this.entries.length - 1; i >= 0; i--) {
			const e = this.entries[i];
			e.life += dt * 1000;
			e.pos.y += RISE_SPEED * dt;

			const t = e.life / LIFETIME_MS;
			const alpha = t < 0.35 ? 1 : 1 - (t - 0.35) / 0.65;
			const scale = Math.min(1.2, t * 12); // pop-in scale

			const ndc = this._ndcScratch.copy(e.pos).project(this.camera);
			if (ndc.z <= 1) {
				const x = (ndc.x * 0.5 + 0.5) * cw;
				const y = (-ndc.y * 0.5 + 0.5) * ch;
				// left/top 대신 transform만 바꿔 레이아웃 재계산을 피한다 (모바일 DOM 비용).
				e.el.style.opacity = `${Math.max(0, alpha)}`;
				e.el.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%,-100%) scale(${scale})`;
			} else {
				e.el.style.opacity = '0';
			}

			if (e.life >= LIFETIME_MS) {
				e.el.remove();
				this.entries.splice(i, 1);
			}
		}
	}

	clear(): void {
		for (const e of this.entries) e.el.remove();
		this.entries = [];
	}

	destroy(): void {
		EventBus.off('damage-number', this.listener);
		this.clear();
		this.overlay.remove();
	}
}
