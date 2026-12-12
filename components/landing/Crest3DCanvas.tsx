'use client';

import { useEffect, useRef, type MutableRefObject } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

interface Crest3DCanvasProps {
  progressRef: MutableRefObject<number>;
  isMobile: boolean;
  staticMode?: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Sculpted 3D Textbook (hardcover + cream pages + gold bookmark strip) */
function createTextbook(coverColor: number): THREE.Group {
  const g = new THREE.Group();
  const coverMat = new THREE.MeshStandardMaterial({ color: coverColor, roughness: 0.55, metalness: 0.1 });
  const pageMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.75, metalness: 0.0 });
  const spineMat = new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.4, metalness: 0.45 });

  const pages = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.38, 0.06), pageMat);
  const frontCover = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.40, 0.014), coverMat);
  frontCover.position.set(-0.004, 0, 0.036);
  const backCover = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.40, 0.014), coverMat);
  backCover.position.set(-0.004, 0, -0.036);
  const spine = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.40, 0.086), coverMat);
  spine.position.set(-0.158, 0, 0);
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.06, 0.088), spineMat);
  stripe.position.set(-0.158, 0.09, 0);

  g.add(pages, frontCover, backCover, spine, stripe);
  return g;
}

/** Sculpted 3D Open Laptop (sleek aluminum body + tilted glowing screen) */
function createLaptop(): THREE.Group {
  const g = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.38, metalness: 0.65 });
  const keyMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.6, metalness: 0.2 });
  const screenMat = new THREE.MeshStandardMaterial({
    color: 0x0ea5e9,
    emissive: 0x0284c7,
    emissiveIntensity: 0.55,
    roughness: 0.25,
    metalness: 0.1,
  });

  const base = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.022, 0.32), bodyMat);
  const keyboard = new THREE.Mesh(new THREE.BoxGeometry(0.40, 0.006, 0.22), keyMat);
  keyboard.position.set(0, 0.013, -0.02);

  const lidGroup = new THREE.Group();
  lidGroup.position.set(0, 0.011, -0.155);
  lidGroup.rotation.x = -0.32;

  const lid = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.30, 0.016), bodyMat);
  lid.position.set(0, 0.15, 0);
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.26), screenMat);
  screen.position.set(0, 0.15, 0.009);

  lidGroup.add(lid, screen);
  g.add(base, keyboard, lidGroup);
  return g;
}

/** Sculpted 3D Smartphone (glass slab + glowing display + subtle bezel) */
function createSmartphone(): THREE.Group {
  const g = new THREE.Group();
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.32, metalness: 0.72 });
  const screenMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0369a1,
    emissiveIntensity: 0.5,
    roughness: 0.2,
  });
  const pillMat = new THREE.MeshStandardMaterial({ color: 0x020617, roughness: 0.3 });

  const body = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.34, 0.022), frameMat);
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.16, 0.31), screenMat);
  screen.position.set(0, 0, 0.012);
  const notch = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.012, 0.004), pillMat);
  notch.position.set(0, 0.135, 0.013);

  g.add(body, screen, notch);
  return g;
}

/** Sculpted 3D Graduation Cap (mortarboard + skullcap + gold tassel) */
function createGradCap(): THREE.Group {
  const g = new THREE.Group();
  const capMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.58, metalness: 0.12 });
  const goldMat = new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.35, metalness: 0.6 });

  const board = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.02, 0.38), capMat);
  board.rotation.y = Math.PI / 4;
  board.position.set(0, 0.09, 0);

  const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.15, 0.12, 24), capMat);
  crown.position.set(0, 0.02, 0);

  const button = new THREE.Mesh(new THREE.SphereGeometry(0.022, 12, 12), goldMat);
  button.position.set(0, 0.105, 0);

  const tassel = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.016, 0.16, 10), goldMat);
  tassel.position.set(0.16, 0.02, 0.04);
  tassel.rotation.z = -0.22;

  g.add(board, crown, button, tassel);
  return g;
}

/** Sculpted 3D Tablet / Notebook */
function createTablet(): THREE.Group {
  const g = new THREE.Group();
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.36, metalness: 0.65 });
  const screenMat = new THREE.MeshStandardMaterial({
    color: 0x60a5fa,
    emissive: 0x1d4ed8,
    emissiveIntensity: 0.42,
    roughness: 0.22,
  });

  const body = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.42, 0.02), frameMat);
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.28, 0.38), screenMat);
  screen.position.set(0, 0, 0.011);
  g.add(body, screen);
  return g;
}

export default function Crest3DCanvas({
  progressRef,
  isMobile,
  staticMode = false,
}: Crest3DCanvasProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const isMobileRef = useRef(isMobile);

  useEffect(() => {
    isMobileRef.current = isMobile;
  }, [isMobile]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let disposed = false;
    let rafId = 0;

    // 1. WebGL Renderer — balanced natural exposure (no blown-out glare)
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.78;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();

    // Subtle studio reflection environment (low intensity so crest colors stay rich and natural)
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.06).texture;
    scene.environment = envTex;
    scene.environmentIntensity = 0.32;

    const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 100);
    camera.position.set(0, 0, 6.2);

    // 2. Natural, Balanced Studio Lighting (clear details, zero washout)
    const ambient = new THREE.AmbientLight(0xffffff, 0.45);
    scene.add(ambient);

    const keyLight = new THREE.DirectionalLight(0xffffff, 0.95);
    keyLight.position.set(2.5, 3.2, 5.0);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xbae6fd, 0.35);
    fillLight.position.set(-3.5, -1.0, 3.0);
    scene.add(fillLight);

    const rimGold = new THREE.PointLight(0xfacc15, 2.2, 14);
    rimGold.position.set(3.2, -2.0, 2.5);
    scene.add(rimGold);

    // 3. Crest Pivot Group
    const crestGroup = new THREE.Group();
    scene.add(crestGroup);

    // 4. Floating 3D Campus Props (Textbooks, Laptop, Smartphone, Graduation Cap, Tablet)
    const floatersGroup = new THREE.Group();
    scene.add(floatersGroup);

    const propSpecs = [
      { obj: createLaptop(), x: -2.75, y: 1.25, z: -1.5, speed: 0.55, phase: 0.3, scale: 1.05 },
      { obj: createTextbook(0x1d4ed8), x: 2.65, y: 1.4, z: -1.8, speed: 0.48, phase: 1.4, scale: 1.0 },
      { obj: createSmartphone(), x: -2.2, y: -1.15, z: -1.1, speed: 0.62, phase: 2.5, scale: 1.05 },
      { obj: createGradCap(), x: 2.75, y: -1.05, z: -1.6, speed: 0.5, phase: 3.6, scale: 1.1 },
      { obj: createTextbook(0x0f766e), x: -0.6, y: 1.75, z: -2.3, speed: 0.44, phase: 4.7, scale: 0.92 },
      { obj: createTablet(), x: 0.45, y: -1.55, z: -2.0, speed: 0.52, phase: 5.3, scale: 0.9 },
    ];

    const floaters = propSpecs.map((spec) => {
      spec.obj.position.set(spec.x, spec.y, spec.z);
      spec.obj.scale.setScalar(spec.scale);
      floatersGroup.add(spec.obj);
      return spec;
    });

    // 5. Load user's exact UCST_Crest_3D.glb with normalized, crisp non-glaring materials
    const loader = new GLTFLoader();
    loader.load(
      '/models/UCST_Crest_3D.glb',
      (gltf) => {
        if (disposed) return;
        const model = gltf.scene;

        // Tame excessive metallic/specular glare so the crest reads clearly and naturally
        model.traverse((child) => {
          if (child instanceof THREE.Mesh && child.material) {
            const mats = Array.isArray(child.material) ? child.material : [child.material];
            for (const m of mats) {
              if (m instanceof THREE.MeshStandardMaterial || m instanceof THREE.MeshPhysicalMaterial) {
                m.envMapIntensity = 0.35;
                if (m.roughness < 0.42) m.roughness = 0.48;
                if (m.metalness > 0.55) m.metalness = 0.35;
                m.needsUpdate = true;
              }
            }
          }
        });

        const box = new THREE.Box3().setFromObject(model);
        const size = new THREE.Vector3();
        const center = new THREE.Vector3();
        box.getSize(size);
        box.getCenter(center);

        const maxDim = Math.max(size.x, size.y, size.z) || 1;
        const scale = 1.55 / maxDim;
        model.scale.setScalar(scale);
        model.position.set(-center.x * scale, -center.y * scale, -center.z * scale);

        crestGroup.add(model);
      },
      undefined,
      (err) => {
        console.warn('Could not load /models/UCST_Crest_3D.glb:', err);
      }
    );

    // Subtle mouse parallax
    let targetPtrX = 0;
    let targetPtrY = 0;
    let curPtrX = 0;
    let curPtrY = 0;

    const onPointerMove = (e: PointerEvent) => {
      targetPtrX = (e.clientX / window.innerWidth - 0.5) * 2;
      targetPtrY = (e.clientY / window.innerHeight - 0.5) * 2;
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });

    const resize = () => {
      if (!container) return;
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    };
    resize();
    window.addEventListener('resize', resize, { passive: true });

    const startTime = performance.now();

    const animate = (now: number) => {
      if (disposed) return;
      const t = (now - startTime) / 1000;
      const p = staticMode ? 0 : progressRef.current;
      const mobile = isMobileRef.current;

      curPtrX += (targetPtrX - curPtrX) * 0.06;
      curPtrY += (targetPtrY - curPtrY) * 0.06;

      const openExit = smoothstep(0.16, 0.34, p);
      const resolveEnter = smoothstep(0.80, 0.94, p);
      const presence = staticMode ? 1 : clamp(1 - smoothstep(0.22, 0.36, p) + resolveEnter, 0, 1);

      const targetX = mobile ? 0 : 1.18 - openExit * 0.4 + resolveEnter * 0.32;
      const targetY = mobile ? 0.58 : 0.02;
      const breatheY = Math.sin(t * 1.35) * 0.065;

      crestGroup.visible = presence > 0.015;
      if (crestGroup.visible) {
        const baseScale = mobile ? 0.68 : 0.88;
        const dynamicScale = baseScale * (0.68 + 0.32 * presence);
        crestGroup.scale.setScalar(dynamicScale);
        crestGroup.position.set(
          targetX + curPtrX * 0.08,
          targetY + breatheY - curPtrY * 0.06,
          0
        );

        const scrollSpin = p * Math.PI * 2.0;
        const idleSway = Math.sin(t * 0.65) * 0.20;
        crestGroup.rotation.y = idleSway + scrollSpin + curPtrX * 0.24;
        crestGroup.rotation.x = Math.sin(t * 0.5) * 0.06 + curPtrY * 0.15;
        crestGroup.rotation.z = Math.cos(t * 0.4) * 0.025;
      }

      // Gently float the 3D textbooks, laptop, phone, grad cap & tablet in the background
      floaters.forEach((f) => {
        const xSpread = mobile ? 0.56 : 1.0;
        f.obj.position.y =
          f.y + Math.sin(t * f.speed + f.phase) * 0.22 + (p - 0.5) * (f.z * -0.4);
        f.obj.position.x =
          f.x * xSpread + Math.cos(t * f.speed * 0.65 + f.phase) * 0.14 + curPtrX * 0.12;
        f.obj.rotation.x = 0.22 + Math.sin(t * 0.4 * f.speed + f.phase) * 0.22;
        f.obj.rotation.y = t * 0.38 * f.speed + f.phase + p * 1.8;
        f.obj.rotation.z = Math.cos(t * 0.35 * f.speed + f.phase) * 0.14;
      });

      renderer.render(scene, camera);
      rafId = window.requestAnimationFrame(animate);
    };

    rafId = window.requestAnimationFrame(animate);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      floaters.forEach((f) => {
        f.obj.traverse((child) => {
          if (child instanceof THREE.Mesh) {
            child.geometry.dispose();
            if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
            else child.material.dispose();
          }
        });
      });
      envTex.dispose();
      pmrem.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, [progressRef, staticMode]);

  return (
    <div
      ref={mountRef}
      className="pointer-events-none absolute inset-0 z-[5] w-full h-full"
      aria-hidden="true"
    />
  );
}
