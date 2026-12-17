# Roadmap: from Render App to a production renderer

## What we're aiming for

Maya is a whole DCC (digital content creation) suite: modelling, rigging, animation, simulation and rendering. That takes a large team many years to build. The realistic goal, and the one worth building, is this:

> **A browser-based look-dev and rendering tool that gives Maya + Arnold quality.** Import a model, light it, shade it with physically based materials, and output production frames with render passes.

That means reaching parity with **Arnold's** feature set (path tracing, aiStandardSurface, AOVs, denoising), not with Maya's modelling tools. We stay on the web (WebGPU) and can add a desktop shell later.

### Where we are today (v0.4)
- A three.js WebGL rasterizer with IBL from an HDRI, one directional light, and VSM soft shadows.
- FBX import with texture resolution, PBR slots, packed ORM and color-space handling.
- Offline renders are tiled (up to 16K) with jittered supersampling, plus light-position jitter to fake soft shadows.
- **Since 2026-12-17:** a progressive path tracer (global illumination, refraction, depth of field, denoiser) for final renders and live in the viewport, plus a node-based material editor. The rasterizer remains as the fast engine.

---

## Phase 0: Foundation (2–3 weeks). Do this first

Without this phase, everything later gets harder.

| # | Task | Why | Done when |
|---|---|---|---|
| 0.1 | ✅ **Done 2026-12-13.** Vitest + 59 unit tests (`TextureResolver`, `TextureNaming`, `TextureSlots`, `output.ts`, `CommandStack`, `escapeHtml`). `npm test` / `npm run check`. Still to do: run them in CI (0.8) | Fixes so far were found by reading the code. Tests stop regressions. | `npm test` runs in CI |
| 0.2 | Add **Playwright** smoke test: boot, import a sample FBX, render 1K, compare the image | The render path is the product | Golden-image diff < 1% |
| 0.3 | Put the sample model in `docs/reference/sample/` (README already expects it) | T1/T2 acceptance tests need it | Committed (Git LFS if large) |
| 0.4 | Separate the **scene document** (plain data: objects, lights, materials, cameras) from three.js objects | Needed for save/load, undo, and swapping renderers (raster ↔ path tracer) | `SceneDoc` JSON round-trips |
| 0.5 | **Project save/load** (`.rproj` = JSON + assets in a zip, or IndexedDB) | Right now all work is lost on reload | Reload restores the scene exactly |
| 0.6 | ✅ **Done 2026-12-13.** Dead Light *Type* and *Contact Shadows & AO* controls removed (they return with Phase 1 lights and Phase 3 AO) | A control that does nothing looks like a bug to users | Each control changes the image |
| 0.7 | Code-split three.js loaders (bundle is 737 KB) | Load time | Main chunk < 400 KB |
| 0.9 | ✅ **Done 2026-12-13.** Handle **WebGL context loss**: banner, cancel the running render, rebuild the environment on restore, offer reload if the GPU never returns | A driver reset used to leave a black viewport with no message | Simulated loss recovers |
| 0.8 | Set up ESLint + Prettier + `tsc --noEmit` in a pre-commit/CI step | Keeps the code consistent | CI green |

## Phase 1: Scene and DCC basics (4–6 weeks)

- **Outliner**: a tree of every object, with select, rename, hide and isolate. The gizmo works on any selected object, not only `ModelRoot`.
- **Multiple lights**: directional, point, spot, **rect area light**, sky dome, and later IES profiles. Each light gets intensity in physical units (lux or lumens) plus exposure.
- **Physical camera**: focal length in mm, sensor size, f-stop, focus distance (DoF), shutter for motion blur later. Camera objects can be saved in the scene, not only as bookmarks.
- **More import formats**: glTF/GLB (the best web format), OBJ, and later **USD** (`usdz` through three's loader, full USD through a WASM build).
- **Instancing** (`InstancedMesh`), so scenes can hold thousands of copies.
- **Animation playback** from FBX/glTF: a timeline and scrubbing. This is the base for rendering sequences.

## Phase 2: Material system, matching aiStandardSurface (4–6 weeks)

- ✅ **Done 2026-12-17.** Switch all materials to `MeshPhysicalMaterial`, which adds clearcoat, transmission/IOR, thickness, sheen, iridescence, anisotropy and specular tint.
- Model the material UI on **OpenPBR Surface** (the successor of Autodesk Standard Surface, which is what Arnold's aiStandardSurface uses). One material model will then map cleanly to both the rasterizer and the path tracer.
- ✅ **First version 2026-12-17** (12 presets, no thumbnails yet). **Material library and presets**: metal, glass, plastic, car paint, skin and fabric, with thumbnails.
- ✅ **Done 2026-12-17**, as graphs baked to textures (see D-022) so the path tracer can use them. **Node editor**. Original idea, still an option once on WebGPU: build it with three's **TSL** (Three Shading Language). TSL compiles to both WebGL and WebGPU.
- **MaterialX import**, for studio pipeline compatibility.
- Fix the known limitation that a texture shared by two materials also shares its tiling/offset (see Known Issues).

## Phase 3: High-quality real-time viewport, like Maya's Viewport 2.0 (4–6 weeks)

- Move to **`WebGPURenderer`** (three.js r170+, with automatic WebGL2 fallback).
- Post-processing stack: **GTAO** (ambient occlusion, which makes the dead AO checkbox real), SSR, bloom, DoF, **TAA**, motion blur.
- Better shadows: PCSS or cascaded shadow maps for the sun, and contact shadows.
- **Color management**: ACES 1.3 / AgX view transforms, EV exposure, white balance, and an OCIO-style config (scene-linear workflow end to end).
- Shading modes: wireframe, lookdev, clay and UV checker (`toggleUVChecker` already exists in the debug tools; expose it in the UI).

## Phase 4: Production path tracer, the "Arnold" part (8–12 weeks)

This is the step that makes it a real renderer.

**Step A: integrate, don't invent.** ✅ **Done 2026-12-17**, with our own noise-aware denoiser instead of OIDN. Still open: area/spot lights, comparison against Cycles references, shadow catcher.
Add [`three-gpu-pathtracer`](https://github.com/gkjohnson/three-gpu-pathtracer), which is built on `three-mesh-bvh`, as a new **"Ultra / Path Traced"** render mode. It already supports:
- unbiased progressive path tracing, multiple importance sampling (MIS) and next-event estimation
- physical materials (transmission, clearcoat, sheen), area and spot lights, and HDRI importance sampling
- DoF, and output to a float render target

Hook it into the existing tile/stitch exporter, then add a **denoiser**: Intel **OIDN** compiled to WASM/WebGPU (there are community ports), using albedo + normal AOVs as guides.

**Step B: own the core (6–9 weeks, optional).**
Write your own **WebGPU compute wavefront path tracer**, for full control over:
- adaptive sampling (stop pixels that have converged)
- bucket rendering with a live progressive preview (like Arnold's IPR)
- light linking, AOV-specific sampling, holdouts and shadow mattes (the existing ground "shadow catcher" becomes a real shadow matte)
- subsurface scattering (random walk), volumes (fog, smoke), hair (later)

**Acceptance:** render the Cornell box and a glass-sphere test scene, then compare them against Blender Cycles reference images (mean error under a set threshold).

## Phase 5: Output pipeline, matching Maya Render Settings (3–4 weeks)

- **AOVs / render passes**: beauty, diffuse direct/indirect, specular, transmission, emission, albedo, normal, depth (Z), position, **Cryptomatte**, motion vectors.
- **Multi-layer EXR export** (half/float), plus 16-bit PNG and TIFF. The current output is 8-bit PNG only.
- **Render layers / overrides**, for example "products only" or "shadows only".
- **Render region**: re-render only part of the frame (the tile code already supports this).
- **Sequence rendering** for animation, with a **render queue** that is resumable after a crash or tab reload.

## Phase 6: Performance and scale (ongoing)

- Decode textures in a **Web Worker** with `createImageBitmap`. Today they are decoded on the main thread, which stalls the UI on 8K maps.
- **KTX2/Basis** compressed textures, which use about 4–8× less VRAM.
- A GPU memory budget manager (the Texture Report already estimates usage), mesh LOD, and frustum culling statistics.
- BVH rebuilt in a worker so huge FBX files import without freezing the page.

## Phase 7: Pipeline and extensibility

- A **desktop build (Tauri)** for real filesystem access (no more "Locate files..."), native OIDN, and large-file handling.
- A **plugin/scripting API** (JS first; Python through Pyodide if needed).
- **USD stage** as the native scene format, for interchange with Maya, Houdini and Blender.

---

## Suggested order and milestones

| Milestone | Contains | Result |
|---|---|---|
| **M1: Solid base** | Phase 0 | Tested, saveable, no dead UI |
| **M2: Look-dev tool** | Phases 1 + 2 + Phase 3 core (WebGPU, GTAO, TAA, color mgmt) | Comparable to Marmoset / KeyShot real-time |
| **M3: Path traced stills** | Phase 4 Step A + denoiser + EXR | Arnold-like still images |
| **M4: Production** | Phase 5 + Phase 6 | Passes, sequences, big scenes |
| **M5: Own engine** | Phase 4 Step B + Phase 7 | Full control, desktop build |

---

## Known issues still open (not fixed in this pass)

1. **Point/spot lights** are not implemented. The dead Light Type selector was removed from the UI on 2026-12-13; bring it back with Phase 1 multi-light support.
2. **No AO pass yet.** The dead "Contact Shadows & AO" checkbox was removed from the UI; `quality.ambientOcclusion` / `aoIntensity` remain in settings for Phase 3 (GTAO).
3. **Shared texture transforms**: two materials using the same image share one `THREE.Texture`, so the last material's tiling/offset wins. Fix: give each material a clone of the texture (clones share the GPU `Source`, so this costs nothing extra in VRAM).
4. **Texture ref-counting** in `TextureLibrary`: `refCount` goes up but is never released. `disposeObject()` frees cached textures behind the library's back (three re-uploads them, so it works, but the bookkeeping is wrong).
5. **Bookmarks and settings aren't persisted** (covered by 0.5).
6. ~~Panel controls don't refresh when state changes from code~~ Fixed 2026-12-13: the panel now binds declaratively to `appState`.
7. **8-bit output only.** HDR data is tone-mapped before export (covered by Phase 5).
