import * as THREE from 'three';
import { DefenseTurret, DefenseWall } from '$lib/game/entities/DefenseStructures';
import type { DefenseTurretKind } from '$lib/game/constants/DefenseConfig';

/**
 * 2D 설치 맵용 구조물 스프라이트.
 * 인게임 메쉬(DefenseTurret/DefenseWall)를 오프스크린 Three.js로 한 번씩만
 * 렌더해 dataURL로 캐시한다. 종류/레벨/진화별 외형이 그대로 반영된다.
 */
const cache = new Map<string, string | null>();
let renderer: THREE.WebGLRenderer | null = null;
let rendererFailed = false;

function getRenderer(): THREE.WebGLRenderer | null {
	if (renderer) return renderer;
	if (rendererFailed) return null;
	try {
		renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
		renderer.setSize(176, 176);
		renderer.setPixelRatio(1);
	} catch {
		rendererFailed = true;
		return null;
	}
	return renderer;
}

function renderSprite(build: (scene: THREE.Scene) => void, camPos: [number, number, number], lookY: number): string | null {
	const r = getRenderer();
	if (!r) return null;
	try {
		const scene = new THREE.Scene();
		scene.add(new THREE.AmbientLight(0xffffff, 1.15));
		const sun = new THREE.DirectionalLight(0xffffff, 2.2);
		sun.position.set(5, 9, 4);
		scene.add(sun);
		const fill = new THREE.DirectionalLight(0x88bbff, 0.7);
		fill.position.set(-6, 4, -5);
		scene.add(fill);
		build(scene);
		const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 60);
		camera.position.set(...camPos);
		camera.lookAt(0, lookY, 0);
		r.render(scene, camera);
		return r.domElement.toDataURL('image/png');
	} catch {
		return null;
	}
}

export function turretSpriteUrl(
	kind: DefenseTurretKind,
	level: number,
	evolved: 'ground' | 'air' | null
): string | null {
	const key = `turret-${kind}-${level}-${evolved ?? 'base'}`;
	if (cache.has(key)) return cache.get(key)!;
	const url = renderSprite(
		(scene) => {
			const t = new DefenseTurret(scene, kind, 0, 0, 0);
			t.level = level;
			t.evolved = evolved;
			t.buildVisual();
			t.group.rotation.y = -0.5;
		},
		[6.4, 6.2, 6.4],
		1.15
	);
	cache.set(key, url);
	return url;
}

export function wallSpriteUrl(level: number): string | null {
	const key = `wall-${level}`;
	if (cache.has(key)) return cache.get(key)!;
	const url = renderSprite(
		(scene) => {
			const w = new DefenseWall(scene, 0, 0, 0, 'horizontal');
			for (let i = 1; i < level; i++) w.upgrade();
		},
		[0, 7.5, 8.5],
		0.7
	);
	cache.set(key, url);
	return url;
}
