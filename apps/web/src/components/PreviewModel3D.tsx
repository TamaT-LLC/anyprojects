import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { resolveSafeModel3DResourceUrl } from "../arena-preview.js";
import { t as tr } from "../i18n/index.js";
import { Button } from "./ui/index.js";

export { resolveSafeModel3DResourceUrl };

export interface Model3DLoadingManagerResult {
  readonly manager: THREE.LoadingManager;
  readonly hasBlockedResource: () => boolean;
}

export function createModel3DLoadingManager(entrySourceUrl: string): Model3DLoadingManagerResult {
  let blocked = false;
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => {
    const safe = resolveSafeModel3DResourceUrl(url, entrySourceUrl);
    if (safe === null) {
      blocked = true;
      throw new Error("External 3D model resource blocked");
    }
    return safe;
  });
  return {
    manager,
    hasBlockedResource: () => blocked,
  };
}

const TEXTURE_KEYS = [
  "map",
  "normalMap",
  "roughnessMap",
  "metalnessMap",
  "aoMap",
  "emissiveMap",
  "alphaMap",
  "bumpMap",
  "displacementMap",
] as const;

function disposeMaterial(material: THREE.Material) {
  const record = material as unknown as Record<string, unknown>;
  for (const key of TEXTURE_KEYS) {
    const tex = record[key];
    if (tex instanceof THREE.Texture) tex.dispose();
  }
  material.dispose();
}

function disposeObjectTree(root: THREE.Object3D) {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) {
      obj.geometry?.dispose();
      const mat = obj.material;
      if (Array.isArray(mat)) {
        for (const m of mat) disposeMaterial(m);
      } else if (mat) {
        disposeMaterial(mat);
      }
    }
  });
}

function applyWireframe(root: THREE.Object3D | null, enabled: boolean) {
  if (!root) return;
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if ("wireframe" in mat && typeof (mat as { wireframe?: unknown }).wireframe === "boolean") {
        (mat as THREE.MeshStandardMaterial).wireframe = enabled;
      }
    }
  });
}

export default function PreviewModel3D(props: {
  readonly url: string;
  readonly label: string;
  readonly onRetry: () => void;
}) {
  const [status, setStatus] = createSignal<"loading" | "ready" | "error">("loading");
  const [wireframe, setWireframe] = createSignal(false);
  let container!: HTMLDivElement;
  let canvas!: HTMLCanvasElement;
  let loadedModel: THREE.Object3D | null = null;
  let renderOnce: (() => void) | undefined;
  let resetCamera: (() => void) | undefined;

  createEffect(() => {
    const enabled = wireframe();
    applyWireframe(loadedModel, enabled);
    renderOnce?.();
  });

  onMount(() => {
    let disposed = false;
    let renderer: THREE.WebGLRenderer | undefined;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    } catch {
      setStatus("error");
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 500);
    camera.position.set(2.2, 1.6, 2.8);

    const hemi = new THREE.HemisphereLight(0xf4f4f5, 0x222428, 1.25);
    scene.add(hemi);
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.6);
    keyLight.position.set(4, 6, 5);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0xa2d5ff, 0.7);
    fillLight.position.set(-4, 2, -4);
    scene.add(fillLight);

    const grid = new THREE.GridHelper(10, 10, 0x3f434a, 0x272a30);
    scene.add(grid);

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = false;
    controls.screenSpacePanning = true;

    const initialPos = camera.position.clone();
    const initialTarget = new THREE.Vector3(0, 0.5, 0);

    const draw = () => {
      if (disposed || !renderer) return;
      renderer.render(scene, camera);
    };
    renderOnce = draw;
    resetCamera = () => {
      camera.position.copy(initialPos);
      controls.target.copy(initialTarget);
      controls.update();
      draw();
    };

    controls.addEventListener("change", draw);

    const resize = new ResizeObserver(([entry]) => {
      if (disposed || !renderer) return;
      const rect = entry?.contentRect;
      if (!rect || rect.width < 1 || rect.height < 1) return;
      const width = Math.floor(rect.width);
      const height = Math.floor(rect.height);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      draw();
    });
    resize.observe(container);

    const { manager, hasBlockedResource } = createModel3DLoadingManager(props.url);
    const loader = new GLTFLoader(manager);
    try {
      loader.load(
        props.url,
        (gltf) => {
          if (disposed || hasBlockedResource()) {
            disposeObjectTree(gltf.scene);
            if (!disposed) setStatus("error");
            return;
          }
          const root = gltf.scene;
          const box = new THREE.Box3().setFromObject(root);
          const size = box.getSize(new THREE.Vector3());
          const center = box.getCenter(new THREE.Vector3());
          root.position.set(-center.x, -box.min.y, -center.z);
          scene.add(root);
          loadedModel = root;
          applyWireframe(root, wireframe());

          const sphere = new THREE.Box3().setFromObject(root).getBoundingSphere(new THREE.Sphere());
          const radius = Math.max(sphere.radius, 0.25);
          const gridSize = Math.max(4, Math.ceil(radius * 4));
          grid.scale.setScalar(gridSize / 10);

          const fovRad = (camera.fov * Math.PI) / 180;
          const dist = (radius / Math.sin(fovRad / 2)) * 1.15;
          camera.near = Math.max(0.01, radius / 100);
          camera.far = Math.max(100, dist * 10);
          camera.updateProjectionMatrix();

          initialTarget.set(0, Math.max(size.y * 0.45, 0.1), 0);
          initialPos.set(
            initialTarget.x + dist * 0.65,
            initialTarget.y + dist * 0.42,
            initialTarget.z + dist * 0.72,
          );
          camera.position.copy(initialPos);
          controls.target.copy(initialTarget);
          controls.maxDistance = dist * 4;
          controls.minDistance = radius * 0.25;
          controls.update();

          setStatus("ready");
          draw();
        },
        undefined,
        () => {
          if (!disposed) setStatus("error");
        },
      );
    } catch {
      if (!disposed) setStatus("error");
    }

    onCleanup(() => {
      disposed = true;
      renderOnce = undefined;
      resetCamera = undefined;
      resize.disconnect();
      controls.removeEventListener("change", draw);
      controls.dispose();
      disposeObjectTree(scene);
      loadedModel = null;
      if (renderer) {
        renderer.dispose();
        renderer.forceContextLoss?.();
      }
    });
  });

  return (
    <div
      class="relative flex min-h-0 flex-1 flex-col overflow-hidden ap-fill-well"
      data-preview-model="true"
      ref={container}
    >
      <canvas
        ref={canvas}
        class="block h-full w-full"
        aria-label={tr("3D model preview of {p0}", { p0: props.label })}
      />
      <Show when={status() === "ready"}>
        <div class="absolute top-2 right-2 z-10 flex items-center gap-1.5">
          <Button type="button" size="sm" onClick={() => resetCamera?.()}>
            {tr("Reset view")}
          </Button>
          <Button
            type="button"
            size="sm"
            aria-pressed={wireframe()}
            onClick={() => setWireframe((v) => !v)}
          >
            {tr("Wireframe")}
          </Button>
        </div>
      </Show>
      <Show when={status() === "loading"}>
        <div class="ap-preview-progress" role="status">
          {tr("Loading 3D model…")}
        </div>
      </Show>
      <Show when={status() === "error"}>
        <div role="status" class="ap-preview-warning">
          <span>{tr("Couldn’t load this 3D model.")}</span>
          <button type="button" onClick={props.onRetry}>
            {tr("Retry")}
          </button>
        </div>
      </Show>
    </div>
  );
}
