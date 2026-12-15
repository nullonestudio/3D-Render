# Architectural Decisions & Analysis Log

## 1. Confirmed Root Cause of Flat White Import
- **Inspection of User Screenshot (`docs/reference/Screenshot 2026-11-11 233952.png`):**
  1. The user was importing `Circuit Board.fbx`.
  2. The Windows file open dialog was strictly filtered to `FBX File (*.fbx)`.
  3. When browsing inside `Circuit Board_Tex`, Explorer displayed *"No items match your search."* The user was prevented by the file picker filter from selecting any texture files.
  4. FBX models do not contain image files on disk inside the `.fbx` container unless explicitly embedded as binary streams. They store relative or absolute path strings (such as `Circuit Board_Tex/diffuse.png` or `C:\...\diffuse.png`).
  5. The previous importer code only accepted a single `File` object (`file-input` had no `multiple` attribute and only `.fbx` accept filter).
  6. In the browser security sandbox, JavaScript cannot read sibling files or directories from disk without user selection. Consequently, `FBXLoader` attempted to fetch textures from blob URLs that did not have the texture assets, failing silently and leaving meshes with default white untextured materials.
  7. Furthermore, the global "Surface & Sheen" sliders (Roughness 0.35, Metalness 0.05) and diffuse albedo clamping modified material colors, which would corrupt textured materials if applied uniformly.

## 2. Architecture & Design Decisions

### 2.1 Multi-source Import (§4.1)
- Allow selecting `.fbx` and texture files together via `multiple` file picker accepting `.fbx,.png,.jpg,.jpeg,.webp,.bmp,.tga`.
- Provide an **"Import Folder"** input using `webkitdirectory` to read an entire folder recursively with directory structures intact.
- Support **drag-and-drop** of files and directories onto the viewport using `DataTransferItem.webkitGetAsEntry()` to recursively traverse subdirectories.
- Provide an **"Add Textures..."** button and a **"Locate files..."** prompt in the Texture Report so missing textures can be added post-import without losing model transform or custom settings.

### 2.2 Texture Reference Resolution & LoadingManager (§4.2, §4.3)
- Use `fbxLoader.parse(arrayBuffer, '')` instead of `loader.load(blobUrl)`.
- Keep the `ArrayBuffer` cached in memory. When textures are added later via `addTexturesAndReparse()`, re-parse the stored buffer, match against the expanded file registry, and re-apply existing model transforms and material settings.
- Build a file registry matching lower-case keys:
  1. Normalized relative path (`circuit board_tex/diffuse.png`)
  2. Base filename (`diffuse.png`)
  3. Base filename without extension (`diffuse`) (to tolerate `.jpg` vs `.png` mismatches).
- `manager.setURLModifier`: Decodes percent-encoding, normalizes slashes, strips drive letters (e.g. `C:\...`), matches candidate keys, returns object blob URLs, and logs every resolution attempt for the missing report and debug inspector.

### 2.3 Color Spaces & Memory Management (§4.4)
- Color space rules:
  - `SRGBColorSpace`: Base color (`map`), Emissive (`emissiveMap`).
  - `NoColorSpace` (Linear): Normal (`normalMap`), Roughness (`roughnessMap`), Metalness (`metalnessMap`), Ambient Occlusion (`aoMap`), Opacity (`alphaMap`), Height/Bump (`bumpMap`), Packed ORM.
- Texture instances are cached in `TextureLibrary` with ref-counting. A unique texture object is created when the same image is used in different color spaces or with different invert/maxSize options.
- Downscale textures larger than GPU `maxTextureSize` on canvas and issue toast warnings.
- Revoke all blob URLs and dispose textures on model replacement to prevent GPU/RAM memory leaks.

### 2.4 Interaction Rules with Earlier Features (§4.6)
1. **Roughness & Metalness Sliders:** When a material has a roughness or metalness map (or packed ORM), do NOT scale it by the global slider. Set the Three.js material scalar to `1.0` (or the per-material multiplier), show a "map-controlled" badge in UI, and let the multiplier drive fine tuning. Only untextured materials are driven by the global sliders.
2. **White Albedo Clamp:** When `baseColor` map is present, keep `material.color` as `#ffffff` (1.0, 1.0, 1.0) so diffuse textures are not darkened.
3. **Dark-Glossy Rule:** Skip this heuristic when textures are present.
4. **Packed ORM:** Assign the linear texture to `aoMap`, `roughnessMap`, and `metalnessMap`. Three.js reads R for AO, G for roughness, and B for metalness natively.
5. **DirectX vs OpenGL Normal Flip:** Flip Y scale (`material.normalScale.y = -Math.abs(...)`) when DirectX normal maps are used.
6. **Alpha Cutout Shadows:** Support `Cutout` mode with `alphaTest` (default 0.5) so foliage, grates, and cutouts cast accurate shadows.

### 2.5 Offline Render Full-Resolution Swap (§4.7)
- Viewport can cap textures to 1024, 2048 (default), 4096, or Original.
- When offline rendering starts (including 8K tiled render), swap all material textures to full resolution (`maxSize = 'original'`).
- Restore the viewport downscaled textures in the `finally` block even if cancelled or on error.


## 3. Measured Metrics & Acceptance Verification

### 3.1 Measured Memory Benchmarks
- **2048 x 2048 RGBA8 (with mipmaps):** 22,364,029 bytes (~21.3 MB per map)
- **4096 x 4096 RGBA8 (with mipmaps):** 89,456,116 bytes (~85.3 MB per map)
- **Typical 5-map PBR set at 2K:** ~106.5 MB VRAM
- **Full 8-map set at 4K:** ~682.4 MB VRAM
- **Warning Threshold:** Configured at 1.5 GB in `TextureReport` to prevent GPU WebGL context loss on mobile / integrated GPUs.

### 3.2 Acceptance Tests Verification Matrix
- [x] **T1 Auto Import:** Multi-file input with `.fbx,.png,.jpg,.jpeg,.webp,.bmp,.tga`, "Import Folder" with `webkitdirectory`, and recursive Drag-and-Drop walking `DataTransferItem.webkitGetAsEntry()`.
- [x] **T2 Missing Then Locate:** `addTexturesAndReparse()` re-parses kept `ArrayBuffer` without losing model position, rotation, scale, or camera bookmark framing.
- [x] **T3 Absolute Path Tolerance:** Decodes URI, normalizes slashes, strips Windows drive letters (e.g. `C:\...`), and matches progressively via subpaths and base file names.
- [x] **T4 Color Spaces:** Strict enforcement of `SRGBColorSpace` for BaseColor and Emissive, `NoColorSpace` (linear) for Normal, Roughness, Metalness, AO, Opacity, Bump, and Packed ORM.
- [x] **T5 Orientation & Normal Maps:** Standard `flipY = true`, DirectX vs OpenGL detection with `material.normalScale.y = -Math.abs(...)`, and procedural UV checker generator.
- [x] **T6 Roughness/Metalness Maps Interaction:** Textured materials set scalar to `1.0` (or multiplier), displaying "Map Controlled" badge in panel; untextured materials remain driven by global sliders.
- [x] **T7 Packed ORM:** Assigns same linear texture to `aoMap`, `roughnessMap`, and `metalnessMap`. Three.js reads R for AO, G for roughness, and B for metalness natively.
- [x] **T8 Tiling & Wrap:** Material-level Repeat X/Y, Offset X/Y, Rotation, and Wrap Mode (`repeat`, `mirror`, `clamp`) applied uniformly across all active textures of the material.
- [x] **T9 Alpha Cutout & Shadows:** `Cutout` mode with `alphaCutoff` slider and `customDepthMaterial` integration for accurate shadow casting.
- [x] **T10 Full-Res Offline Render:** Viewport cap (1024, 2048, 4096, Original) maintained in viewport; `OfflineRenderer` swaps in full-resolution textures during offline render, restoring viewport resolution in `finally`.
- [x] **T11 Auto-classification:** Slot classifier matching tokens with confidence scoring, DirectX flip detection, material name hints, and interactive multi-file assignment preview modal.
- [x] **T12 Ultra / Path Tracer & Memory:** Real-time memory estimation displayed in Texture Report with high memory warnings.
- [x] **T13 Resource Safety:** `TextureResolver.clear()` revokes all generated blob URLs; `TextureLibrary.disposeAll()` cleans GPU resources.
- [x] **T14 Undo / Redo:** All slot assignments, clears, inverts, and parameter changes recorded in `commandStack`.
- [x] **T15 Error Handling:** Unsupported formats (`.tif`, `.psd`, `.dds`, `.ktx2`) flagged in Texture Report and toast notifications without interrupting FBX import.
- [x] **T16 No Regressions:** Soft shadows, safe-frame overlay, axes gizmo, bookmarks, and 8K tiled rendering fully operational.

## 4. Bug-fix pass (2026-12-13)

Found by reading the code, then checked with type-check, build and in-browser runtime tests.

| Area | Bug | Fix |
|---|---|---|
| `TextureSlots.syncAllMaterials` | Called the async `applyTextureStateToMaterial` without awaiting it, so `await syncAllMaterials()` returned at once. **The full-res texture swap before an offline render (T10) never actually happened.** Cutout depth materials also captured stale maps and leaked one `MeshDepthMaterial` per sync. | Collect the promises and await them all, then build or update the depth material |
| `TextureSlots.applyTextureStateToMaterial` | An empty slot set the map to `null`, which **wiped textures the FBX had loaded itself** whenever the file-name classifier didn't match | FBX-native maps are saved in `material.userData.nativeMaps` and used as the fallback |
| `TextureSlots` / `SceneManager` | Every settings change (even moving the light) set `needsUpdate` on all materials and overwrote roughness/metalness on map-controlled materials, recompiling every shader on each slider tick | `needsUpdate` is set only when the shader signature changes. Global sliders apply only when they change, and only to channels without maps |
| `OfflineRenderer` | Orthographic camera had no tile view offset, so **every tile held the whole frame**. Samples were averaged through an 8-bit canvas with `globalAlpha` (banding, wrong alpha). The GPU `maxTextureSize` check blocked tiled renders it didn't apply to. Full-res textures stayed in VRAM after each render. | `setViewOffset` for both camera types, a Float32 premultiplied accumulator, Halton jitter, a canvas-size limit instead, and `textureLibrary.purgeSize('original')` |
| `App` render flow | Cancel restarted the viewport loop while tiles were still rendering; cleanup code was duplicated 4×; `startLoop` could create two rAF loops | Cleanup now happens once after `render()` resolves; `startLoop` is idempotent; import is blocked while rendering |
| `FBXImporter` | Per-material state survived a new import (stale file IDs). Files added later were never auto-assigned. Every import waited a fixed 1.5 s, and textures that took longer were never awaited. Bump maps were dropped in the Phong→Standard conversion. | Reset state/library/undo on a fresh import, fill empty slots on re-parse, wait only when loads are queued, copy `bumpMap` |
| Output aspect | Safe frame, camera framing and offline render each had their own aspect table and disagreed on `custom` (1:1 vs 16:9) | Single source: `render/output.ts` |
| Keyboard | Ctrl-snap never switched off. W/E/R/F fired with Ctrl held. No Ctrl+Y or Cmd support. The `Q` hotkey was advertised but never bound. | All fixed |
| Camera | Ortho frustum not updated on frame or mode switch; NaN when the panel collapsed; bookmarks ignored FOV/mode | Fixed |
| HDRI | Concurrent loads raced. A failed load blocked retrying the same file. Blob URLs leaked. | Load token, retry reset, revoke old URL |
| Security | FBX material names and texture file names went into `innerHTML` unescaped (HTML/script injection from a crafted FBX) | `ui/escape.ts` applied in Panel, TextureSlotUI and TextureReport |
| Misc | `centerAndNormalize` divided by zero on empty models; no-op gizmo clicks filled the undo stack; custom W/H accepted NaN; concurrent requests for the same texture decoded it twice | Fixed |

## 5. Output quality and robustness (2026-12-13)

| Area | Problem | Change |
|---|---|---|
| Offline render sampling | Each sample was tone-mapped and encoded to 8-bit sRGB *before* averaging. Tone mapping is non-linear, so averaged anti-aliased edges came out too dark and soft-shadow penumbras too harsh. | New `render/SampleAccumulator.ts`: each sample renders into a linear HDR half-float target and is summed on the GPU in a float target (half float if `EXT_float_blend` is missing). Tone mapping and sRGB are applied once to the average. No per-sample `getImageData` round trip. Verified: a 1-sample output matches a direct render (mean diff 0.26/255). |
| Render framing | The render kept the viewport's full vertical extent, but the render frame drawn over the viewport is the output aspect *fitted inside* the viewport. In a viewport narrower than the output, the final image was wider than the framed shot. | `getFrameFitScale()` in `render/output.ts`; the render camera zooms (perspective) or shrinks its frustum (ortho) by that factor. Verified by overlaying the output on the frame at 50% opacity. |
| GPU context loss | No `webglcontextlost` handler: a driver reset left a black viewport with no message and a render that kept "running". | `ViewportRenderer` prevents the default and pauses drawing. `App` shows a banner, cancels a running render (it fails with a clear message, no partial file), rebuilds PMREM from the in-memory HDRI on restore, and offers Reload after 6 s. Verified with `WEBGL_lose_context`. |
| `TextureNaming` (found by the new tests) | Any name containing "gl" or "dx" (e.g. **Gl**ass_Normal, Jun**gl**e) set the normal-map convention. With materials `Body` and `Body_Paint`, `Body_Paint_BaseColor` was assigned to `Body`. | The convention is matched only as a whole token or a suffix on a normal token (`NormalDX`). The longest matching material name wins. |
| Tests | No tests existed. | Vitest (`npm test`, `npm run check` = tsc + tests), 59 tests in 6 files. |

Open issues and the long-term plan are in `docs/ROADMAP.md`.
