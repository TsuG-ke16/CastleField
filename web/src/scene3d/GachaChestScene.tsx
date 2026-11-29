import { Suspense, useEffect, useMemo, useRef } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import { useAnimations, useGLTF } from '@react-three/drei';
import * as THREE from 'three';
import { DRACO_PATH } from './dracoPath';

function ChestMesh({ opening }: { opening: boolean }) {
  const { scene, animations } = useGLTF('/assets/v2/models/gacha-chest-v2.glb', DRACO_PATH);
  const cloned = useMemo(() => scene.clone(), [scene]);
  const group = useRef<THREE.Group>(null);
  const { actions } = useAnimations(animations, group);

  useEffect(() => {
    const action = actions['ChestOpen'] || Object.values(actions)[0];
    if (!action) return;
    action.reset();
    action.setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
    if (opening) {
      action.timeScale = 1.4;
      action.play();
    } else {
      action.paused = true;
      action.time = 0;
    }
  }, [actions, opening]);

  useFrame(({ clock }) => {
    if (!group.current) return;
    const t = clock.getElapsedTime();
    group.current.rotation.y = Math.sin(t * 0.9) * 0.25 - 0.35;
    if (opening) {
      group.current.position.y = -0.28 + Math.sin(t * 24) * 0.05;
    } else {
      group.current.position.y = -0.28 + Math.sin(t * 2.0) * 0.05;
    }
  });

  return (
    <group ref={group} scale={0.86} position={[0, -0.28, 0]}>
      <primitive object={cloned} />
    </group>
  );
}

const SPARKLE_SEEDS = Array.from({ length: 12 }, (_, i) => ({
  angle: (i / 12) * Math.PI * 2,
  radius: 1.45 + (i % 3) * 0.28,
  yBase: -0.55 + ((i * 7) % 11) * 0.14,
  speed: 1.6 + (i % 4) * 0.45,
  scale: 0.8 + (i % 3) * 0.25,
}));

function RoyalVaultPedestal({ opening }: { opening: boolean }) {
  const ringRef = useRef<THREE.MeshBasicMaterial>(null);

  useFrame(({ clock }) => {
    if (!ringRef.current) return;
    ringRef.current.opacity = opening
      ? 0.92
      : 0.42 + 0.22 * (0.5 + 0.5 * Math.sin(clock.getElapsedTime() * 2.6));
  });

  return (
    <group position={[0, -1.32, 0]}>
      <mesh>
        <cylinderGeometry args={[1.65, 1.88, 0.26, 32]} />
        <meshStandardMaterial color="#8c7254" roughness={0.82} />
      </mesh>
      <mesh position={[0, 0.03, 0]}>
        <cylinderGeometry args={[1.48, 1.54, 0.3, 32]} />
        <meshStandardMaterial
          color="#e5b33d"
          metalness={0.55}
          roughness={0.32}
          emissive={opening ? '#ffae24' : '#3d2800'}
          emissiveIntensity={opening ? 0.65 : 0.15}
        />
      </mesh>
      <mesh position={[0, 0.05, 0]}>
        <cylinderGeometry args={[1.34, 1.38, 0.33, 32]} />
        <meshStandardMaterial color="#8f1e2c" roughness={0.88} />
      </mesh>
      <mesh position={[0, 0.14, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[1.7, 1.94, 36]} />
        <meshBasicMaterial
          ref={ringRef}
          color="#ffe073"
          transparent
          opacity={0.55}
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>
    </group>
  );
}

function VaultSparkles({ opening }: { opening: boolean }) {
  const orbitRef = useRef<THREE.Group>(null);

  useFrame(({ clock }, delta) => {
    if (!orbitRef.current) return;
    orbitRef.current.rotation.y += delta * (opening ? 1.8 : 0.38);
    const t = clock.getElapsedTime();
    orbitRef.current.children.forEach((child, idx) => {
      const seed = SPARKLE_SEEDS[idx];
      if (!seed) return;
      child.position.y = seed.yBase + Math.sin(t * seed.speed + idx) * 0.14;
      child.rotation.y = t * 1.4 + idx;
    });
  });

  return (
    <group ref={orbitRef}>
      {SPARKLE_SEEDS.map((s, i) => (
        <mesh
          key={i}
          position={[Math.cos(s.angle) * s.radius, s.yBase, Math.sin(s.angle) * s.radius]}
          scale={s.scale}
        >
          <octahedronGeometry args={[0.065, 0]} />
          <meshBasicMaterial
            color={opening ? '#fff7b8' : '#ffd866'}
            transparent
            opacity={opening ? 0.95 : 0.78}
          />
        </mesh>
      ))}
    </group>
  );
}

export function GachaChestScene({ opening, quality }: { opening: boolean; quality: '3d' | '2d' }) {
  if (quality === '2d') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
        <img
          src="/assets/v2/icons/gacha.webp"
          alt="王国の宝箱"
          style={{ width: 160, height: 160, objectFit: 'contain', filter: 'drop-shadow(0 10px 18px rgba(74,46,26,0.3))' }}
        />
      </div>
    );
  }

  return (
    <div style={{ width: '100%', height: '100%' }}>
      <Canvas
        dpr={[1, 1.75]}
        camera={{ position: [2.8, 2.4, 5.6], fov: 40 }}
        gl={{ antialias: true, alpha: true }}
      >
        <ambientLight intensity={1.2} color="#fff7e2" />
        <directionalLight position={[4, 7, 5]} intensity={2.2} color="#fff2c8" />
        <pointLight position={[-2.5, 2.2, -2]} intensity={1.4} color="#8ab8ff" />
        <pointLight position={[0, 1.6, 0.8]} intensity={opening ? 8 : 2.2} color="#ffd966" />
        <Suspense fallback={null}>
          <RoyalVaultPedestal opening={opening} />
          <ChestMesh opening={opening} />
          <VaultSparkles opening={opening} />
        </Suspense>
      </Canvas>
    </div>
  );
}
