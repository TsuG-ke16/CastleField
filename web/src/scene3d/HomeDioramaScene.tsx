import { Suspense, useEffect, useMemo, useRef } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { OrbitControls, useGLTF } from '@react-three/drei';
import * as THREE from 'three';
import type { AppTab, ModeId } from '../engine/types';
import { DRACO_PATH } from './dracoPath';

function DioramaModel({ mode }: { mode: ModeId }) {
  const { scene } = useGLTF('/assets/v2/models/home-diorama-v2.glb', DRACO_PATH);
  const cloned = useMemo(() => scene.clone(), [scene]);
  const groupRef = useRef<THREE.Group>(null);

  useFrame(({ clock }) => {
    if (!groupRef.current) return;
    // Gentle floating island bobbing
    groupRef.current.position.y = Math.sin(clock.getElapsedTime() * 0.6) * 0.14;
    if (mode === 'factions') {
      groupRef.current.rotation.y += 0.0012;
    }
  });

  return (
    <group ref={groupRef}>
      <primitive object={cloned} />
    </group>
  );
}

const TAB_CAMERA_TARGETS: Record<AppTab, { pos: [number, number, number]; target: [number, number, number] }> = {
  battle: { pos: [0, 12.5, 22.5], target: [0, 3.0, 0] },
  gacha: { pos: [-7.5, 8.2, 14.5], target: [-1.5, 3.4, -1.2] },
  shop: { pos: [9.0, 8.5, 14.5], target: [1.8, 3.2, 1.0] },
  deck: { pos: [0, 16.0, 16.5], target: [0, 3.2, 0] },
  menu: { pos: [4.5, 13.0, 21.0], target: [0, 3.0, 0] },
};

function CameraRig({ tab }: { tab: AppTab }) {
  const { camera, size } = useThree();
  const desiredPos = useMemo(() => new THREE.Vector3(), []);
  const desiredLook = useMemo(() => new THREE.Vector3(), []);
  const currentLook = useRef(new THREE.Vector3(0, 3, 0));

  useFrame((_, delta) => {
    const cfg = TAB_CAMERA_TARGETS[tab] || TAB_CAMERA_TARGETS.battle;
    const isPortrait = size.width / Math.max(1, size.height) < 0.85;
    const distScale = isPortrait ? 1.48 : 1.0;
    desiredPos.set(cfg.pos[0] * distScale, cfg.pos[1] * (isPortrait ? 1.18 : 1), cfg.pos[2] * distScale);
    desiredLook.set(cfg.target[0], cfg.target[1] - (isPortrait ? 0.6 : 0), cfg.target[2]);
    const alpha = Math.min(1, delta * 3.5);
    camera.position.lerp(desiredPos, alpha);
    currentLook.current.lerp(desiredLook, alpha);
    camera.lookAt(currentLook.current);
  });

  return null;
}

const CLOUD_DEFS = [
  { pos: [-13.5, 7.6, -13] as const, scale: 1.35, speed: 0.22, phase: 0.0 },
  { pos: [13.8, 6.4, -14] as const, scale: 1.25, speed: 0.18, phase: 1.6 },
  { pos: [-12.8, 4.0, -5.5] as const, scale: 0.95, speed: 0.26, phase: 3.1 },
  { pos: [13.2, 4.5, -5] as const, scale: 1.0, speed: 0.2, phase: 4.5 },
  { pos: [0.5, 9.4, -18.5] as const, scale: 1.5, speed: 0.14, phase: 2.3 },
];

function FloatingClouds() {
  const refs = useRef<Array<THREE.Group | null>>([]);

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    CLOUD_DEFS.forEach((c, idx) => {
      const g = refs.current[idx];
      if (!g) return;
      g.position.x = c.pos[0] + Math.sin(t * c.speed + c.phase) * 1.4;
      g.position.y = c.pos[1] + Math.cos(t * (c.speed * 1.3) + c.phase) * 0.22;
    });
  });

  return (
    <group>
      {CLOUD_DEFS.map((c, i) => (
        <group
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          position={[c.pos[0], c.pos[1], c.pos[2]]}
          scale={c.scale}
        >
          <mesh position={[0, 0.18, 0]}>
            <sphereGeometry args={[1.05, 12, 10]} />
            <meshStandardMaterial color="#fffdf7" roughness={0.95} transparent opacity={0.9} />
          </mesh>
          <mesh position={[-0.95, -0.05, 0.1]}>
            <sphereGeometry args={[0.78, 12, 10]} />
            <meshStandardMaterial color="#fffdf7" roughness={0.95} transparent opacity={0.9} />
          </mesh>
          <mesh position={[0.92, -0.08, -0.05]}>
            <sphereGeometry args={[0.82, 12, 10]} />
            <meshStandardMaterial color="#fffdf7" roughness={0.95} transparent opacity={0.9} />
          </mesh>
          <mesh position={[0.15, -0.18, 0.45]}>
            <sphereGeometry args={[0.68, 12, 10]} />
            <meshStandardMaterial color="#fffdf7" roughness={0.95} transparent opacity={0.9} />
          </mesh>
        </group>
      ))}
    </group>
  );
}

const MOTE_SEEDS = Array.from({ length: 14 }, (_, i) => ({
  angle: (i / 14) * Math.PI * 2,
  radius: 8.4 + ((i * 5) % 6),
  yBase: 1.4 + ((i * 3) % 8),
  speed: 0.9 + (i % 4) * 0.3,
}));

function SunlitMotes() {
  const orbitRef = useRef<THREE.Group>(null);

  useFrame(({ clock }, delta) => {
    if (!orbitRef.current) return;
    orbitRef.current.rotation.y += delta * 0.08;
    const t = clock.getElapsedTime();
    orbitRef.current.children.forEach((child, idx) => {
      const m = MOTE_SEEDS[idx];
      if (!m) return;
      child.position.y = m.yBase + Math.sin(t * m.speed + idx) * 0.35;
    });
  });

  return (
    <group ref={orbitRef}>
      {MOTE_SEEDS.map((m, i) => (
        <mesh
          key={i}
          position={[Math.cos(m.angle) * m.radius, m.yBase, Math.sin(m.angle) * m.radius]}
        >
          <octahedronGeometry args={[0.13, 0]} />
          <meshBasicMaterial color="#ffe89c" transparent opacity={0.72} />
        </mesh>
      ))}
    </group>
  );
}

export function HomeDioramaScene({ tab, mode, quality }: { tab: AppTab; mode: ModeId; quality: '3d' | '2d' }) {
  useEffect(() => {
    useGLTF.preload('/assets/v2/models/home-diorama-v2.glb', DRACO_PATH);
  }, []);

  if (quality === '2d') {
    return (
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: 'radial-gradient(circle at 50% 38%, #fff6d9 0%, #bfe6ff 55%, #7ec7ff 100%)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: 'none',
        }}
      >
        <img
          src="/assets/v2/renders/home-portrait.webp"
          alt="王国の城"
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            objectPosition: '50% 42%',
            filter: 'drop-shadow(0 12px 24px rgba(35,71,153,0.2))',
          }}
        />
      </div>
    );
  }

  const dirColor = mode === 'factions' ? '#ffe4b5' : mode === 'classic' ? '#fff2cc' : '#ffefc2';
  const rimColor = mode === 'factions' ? '#c4a8ff' : mode === 'classic' ? '#ffd98a' : '#82c4ff';

  return (
    <div style={{ position: 'absolute', inset: 0, zIndex: 1 }}>
      <Canvas
        dpr={[1, 1.75]}
        camera={{ position: [0, 12.5, 22.5], fov: 40, near: 0.2, far: 150 }}
        gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
      >
        <ambientLight intensity={1.15} color="#fff8ea" />
        <hemisphereLight args={['#a8dcff', '#c9a66b', 1.1]} />
        <directionalLight position={[12, 22, 14]} intensity={2.15} color={dirColor} />
        <directionalLight position={[-10, 8, -12]} intensity={0.85} color={rimColor} />
        <Suspense fallback={null}>
          <FloatingClouds />
          <SunlitMotes />
          <DioramaModel mode={mode} />
        </Suspense>
        <CameraRig tab={tab} />
        <OrbitControls
          enablePan={false}
          enableZoom={false}
          maxPolarAngle={Math.PI * 0.45}
          minPolarAngle={Math.PI * 0.18}
        />
      </Canvas>
    </div>
  );
}
