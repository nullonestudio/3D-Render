# Render App: Texture Maps Feature v0.4

> **Instructions for the AI agent:** Add texture map support to the existing app. Do not rewrite the architecture and do not break import, tiling, helper hiding, lighting modes, the material presets or undo/redo. Read this whole file, reproduce the current problem first (§1), then implement in the order given in §9. Check what already exists in the Materials panel from earlier READMEs before creating new UI. Log every assumption in `DECISIONS.md`.

## 0. Reference files (user must place these in the repo)

```
docs/reference/
├── textures_problem_screenshot.png      # the screenshot showing the file picker and the white model
└── sample/                               # a test model with textures
    ├── Circuit Board.fbx                 # the user's sample model
    └── Circuit Board_Tex/                # its texture folder
```

If the sample files are not present, ask the user to add them. Use them for tests T1 and T2.

## 1. The problem to reproduce

From the screenshot:
1. The model is rendered **pure white and flat**. The mesh detail is there, the surface detail is not.
2. The Import dialog is filtered to **"FBX File"**, and the user is browsing `Circuit Board_Tex`, which shows *"No items match your search."* The user cannot pick the texture images, so there is currently no way to supply them.
3. The Properties panel has global **Roughness 0.35** and **Metalness 0.05** sliders. These will wrongly scale or kill roughness and metalness maps once textures are attached (see §4.6).

**Root cause (verify):** an FBX file only stores *references* (file names or paths) to its textures, unless the textures are embedded. The browser cannot read sibling files from disk. The current importer feeds only the FBX file, so `FBXLoader` cannot resolve any texture and falls back to a plain white material. This is a data-supply problem first and a UI problem second.

**Interpretation I am making, and the user can correct it:** "Texture maps feature" means two things, in this priority order:
1. **Automatic:** importing the FBX together with its textures (files or folder) so the model's own texture references just work.
2. **Manual:** assigning or replacing PBR maps (base color, normal, roughness, ...) per material in the panel.

The automatic path delivers about 90% of the value. Do it first and make it solid.

## 2. Scope

**In scope:** loading textures from the user's disk, resolving FBX references, a missing-texture report, automatic slot assignment by file name, manual per-material slot UI, texture transform and strength controls, correct color spaces, memory management, support in the High and Ultra render modes and in the 8K render.

**Out of scope:** texture painting, UV editing, baking, displacement (geometry) maps, procedural textures, saving textures back into the FBX, KTX2 / DDS / TIFF / PSD formats (show a friendly "unsupported" message for them).

## 3. Supported inputs

| Format | Support |
|---|---|
| PNG, JPG/JPEG, WebP, BMP | Yes (browser-decoded) |
| TGA | Yes, through `TGALoader`, registered with `manager.addHandler(/\.tga$/i, new TGALoader())` |
| TIFF, PSD, DDS, KTX2 | No. Show "Unsupported texture format: name.ext" and keep going |

Embedded textures inside the FBX must still work as they do now.

## 4. Required changes

### 4.1 Import UI: let the user supply textures

- Change the Import button's file input to accept **multiple files** (`multiple`) with `accept=".fbx,.png,.jpg,.jpeg,.webp,.bmp,.tga"`. The user can select the FBX and all its textures in one go.
- Add an **Import folder** button (`<input type="file" webkitdirectory>`). It returns every file with a relative path.
- Support **drag-and-drop** of files *and folders* onto the viewport (use `DataTransferItem.webkitGetAsEntry()` and walk directories recursively).
- If several FBX files are supplied, load the first one and tell the user which one was used.
- Add an **Add textures...** button (same multi-file input, images only) that works *after* import, for supplying missing textures later.

### 4.2 Resolve the FBX's texture references (`TextureResolver.ts`)

- Read the FBX as an `ArrayBuffer` and use `fbxLoader.parse(buffer, '')` instead of loading from a URL, so no path assumptions are made. **Keep the ArrayBuffer in memory** for re-parsing (§4.3).
- Build a registry `Map<key, File>` from all supplied files. Keys, all **lower-case**:
  - the full relative path normalized to forward slashes
  - the base file name
  - the base file name without extension (used as a last-resort fallback)
- Create a `LoadingManager` and call `manager.setURLModifier(url => ...)`. In the modifier: decode percent-encoding, convert backslashes to `/`, strip any drive letter or absolute prefix, then look up by progressively shorter path suffixes, then by base file name, then by name without extension (this tolerates a texture saved as `.jpg` that the FBX calls `.png`). Return a **blob URL** for the match, or the original URL if not found.
- FBX files often contain absolute Windows paths such as `C:\Users\...\tex.png`. The base-name fallback is what makes those work. Test it.
- **Record every URL the loader asked for** and whether it was resolved. Surface this as the **Texture report**:
  - "Textures: 9 found, 3 missing" with the missing file names listed
  - a **Locate files...** button (opens the Add textures dialog) and an **Ignore** button
- Revoke all blob URLs and clear the registry when the model is replaced.

### 4.3 Adding textures after import without losing work

When the user supplies missing textures later:
1. Re-parse the kept FBX ArrayBuffer with the enlarged registry.
2. Re-apply the model's transform and every per-material override (keyed by **material name**) to the new scene.
3. Dispose the old model completely (geometries, materials, textures).

Do not require the user to re-import anything. This must be a single undoable step, or clearly non-undoable with a message.

### 4.4 Texture library and color spaces (`TextureLibrary.ts`)

- Central registry of decoded textures keyed by file id. Reference counting for disposal.
- **Color space is per texture object.** The same image used as base color (sRGB) and as roughness (linear) needs two `Texture` objects. Create variants on demand and cache them.
  - sRGB (`SRGBColorSpace`): base color, emissive
  - Linear (`NoColorSpace`): normal, roughness, metalness, AO, opacity, height, ORM
- Defaults for every texture: `anisotropy` from the atlas-quality setting (clamped by `renderer.capabilities.getMaxAnisotropy()`), mipmaps on, `wrapS/T = RepeatWrapping`.
- **flipY:** textures made by `FBXLoader` use the standard `TextureLoader` behavior. Use the same for manually loaded textures (`TextureLoader` on a blob URL, `flipY = true`). If you later switch to `ImageBitmap` decoding for speed, note that WebGL ignores `flipY` for `ImageBitmap`: decode with `imageOrientation: 'flipY'` and set `texture.flipY = false`. Verify orientation with the UV checker (§7).
- Respect `renderer.capabilities.maxTextureSize`: downscale anything larger on a canvas and warn.
- Dispose textures on remove, on replace, and on model change.

### 4.5 Automatic slot assignment (`TextureNaming.ts`)

When the FBX leaves a material without maps, or when the user drops a **texture set** onto a material, classify files by name, case-insensitive, matching a token delimited by `_`, `-`, `.`, space or end of name:

| Slot | Tokens |
|---|---|
| Base color | `basecolor`, `base_color`, `albedo`, `diffuse`, `diff`, `color`, `col`, `bc`, `alb` |
| Normal | `normal`, `norm`, `nrm`, `nor`, `n` (only as a final token), `normal_gl`, `normal_dx` |
| Roughness | `roughness`, `rough`, `rgh` |
| Metalness | `metallic`, `metalness`, `metal`, `mtl` |
| Ambient occlusion | `ao`, `ambientocclusion`, `occlusion` |
| ORM / ARM (packed) | `orm`, `arm`, `occlusionroughnessmetallic` |
| Emissive | `emissive`, `emission`, `emit`, `glow` |
| Opacity | `opacity`, `alpha`, `transparency`, `mask` |
| Height / bump | `height`, `bump`, `disp`, `displacement` |

Rules:
- Match a file to a material when the **material name** appears in the file name. If only one material exists, or one is selected in the panel, assign to it.
- If two files claim the same slot, or a name is ambiguous, **do not guess**: show a small chooser dialog.
- If the name contains `dx` or `directx`, preset **Flip normal Y** on. If it contains `gl` or `opengl`, preset it off.
- Keep a **preview of the assignment** ("Base color <- circuit_BaseColor.png") before applying, with an Apply button, when the match came from a multi-file drop.

### 4.6 Per-material slots and interaction with existing settings

Extend the Materials panel (create it if it does not exist). For the selected material show slots with a thumbnail, file name and resolution, plus Load, Drag-drop target, Clear:

`Base color`, `Normal`, `Roughness`, `Metalness`, `AO`, `Emissive`, `Opacity`, `Height/Bump`, and a **Packed ORM** toggle (see below).

Material selection: a dropdown of all materials, plus a **Pick from viewport** mode (a toggle button; while active, a click selects the mesh's material via raycast, and it must not conflict with the transform gizmo or orbit controls).

Slot settings (gear icon per slot):
- **Invert** (for glossiness-to-roughness, or inverted AO). Implement through a processed copy of the texture made on a canvas, not by shader hacks.
- **UV set** 0 or 1 for the AO slot (`texture.channel`). Default 0. Log which UV sets each mesh has. If UV set 1 is requested but missing, fall back to 0 with a warning.
- **Packed ORM:** one texture assigned to `aoMap` (R channel), `roughnessMap` (G) and `metalnessMap` (B). three.js already reads those channels, so assign the same linear texture object to all three.

Material-level controls:
- **Tiling** (repeat X/Y), **offset**, **rotation**, **wrap** (repeat / mirror / clamp). Apply to every texture of the material (each texture has its own transform in current three.js).
- Strengths: normal scale, AO intensity, emissive intensity, bump scale.
- **Flip normal Y** (DirectX normal maps): implement with `material.normalScale.y = -Math.abs(...)`.
- **Alpha mode:** `Opaque`, `Cutout` (`alphaTest`, default cutoff 0.5, the default for opacity maps since it avoids sorting artifacts), `Blend` (`transparent`). The alpha map reads the **green channel**.

**Interaction rules with earlier features (important):**
1. **Global Roughness/Metalness sliders ("Surface & Sheen") and the finish presets only affect materials that have no roughness/metalness map.** three.js multiplies the scalar by the map, so a global roughness 0.35 or metalness 0.05 would darken or destroy map data. When a roughness or metalness map is present, set the scalar to `1.0`, show a "map-controlled" badge, and expose a per-material **multiplier** instead.
2. **Albedo clamp (white clamp) is skipped when a base color map exists.** With a map, keep `material.color` at white so the map shows unmodified.
3. Dark-glossy rule: skip it for materials that have a roughness map.
4. If an AO map is assigned, keep the GTAO pass but show a note "baked AO map active" and offer the existing AO intensity slider to avoid double darkening.
5. The material **overrides** from the quality pass are keyed by material name and must survive re-parsing (§4.3).
6. **Undo/redo:** every assignment, clear, invert and slider change is a command on the existing stack.

### 4.7 Render pipeline integration

- **Viewport:** textures may be downscaled (default cap 2048 px per side, setting 1024 / 2048 / 4096 / Original) to save GPU memory and decode time.
- **Final render (all modes):** use **full-resolution** textures. Before an offline render, swap in the originals, then restore the viewport versions in a `finally` block (also on cancel). A render at 8K with a downscaled 2K texture would look blurry, so test T10 checks this.
- **Ultra (path tracer) mode:** the library packs textures into arrays at a fixed texture size. Set it from the largest assigned map (capped at 2048 or 4096), show a memory estimate, and warn when the cap reduces detail. Verify that normal, roughness, metalness, emissive and alpha maps are honoured by the installed library version.
- Shadows from `Cutout` materials must respect the alpha map.
- Add a **memory estimate** in the texture report: approximate GPU size per texture (width x height x 4 bytes x 1.33 for mipmaps) and the total. Warn above 1.5 GB.
- Decode off the main thread where practical, and show progress in the loading overlay: *Reading files -> Resolving references -> Decoding textures 3/12 -> Uploading to GPU*.

## 5. Settings / types

```ts
type SlotName = 'baseColor'|'normal'|'roughness'|'metalness'|'ao'|'emissive'|'opacity'|'height';

interface TextureRef { fileId: string; fileName: string; width: number; height: number; invert: boolean; uvSet: 0 | 1; }

interface MaterialTextureState {
  slots: Partial<Record<SlotName, TextureRef>>;
  packedORM?: TextureRef;                    // when set, drives ao/roughness/metalness
  repeat: [number, number]; offset: [number, number]; rotation: number;
  wrap: 'repeat' | 'mirror' | 'clamp';
  normalScale: number; flipNormalY: boolean;
  aoIntensity: number; emissiveIntensity: number; bumpScale: number;
  roughnessMultiplier: number; metalnessMultiplier: number;   // used when a map is present
  alphaMode: 'opaque' | 'cutout' | 'blend'; alphaCutoff: number;
}

textures: { viewportMaxSize: 1024 | 2048 | 4096 | 'original'; byMaterial: Record<string, MaterialTextureState> };
```

Suggested new files:

```
src/textures/
├── TextureLibrary.ts       # registry, color-space variants, ref counting, disposal
├── TextureResolver.ts      # file registry, URL modifier, missing report
├── TextureNaming.ts        # filename -> slot classifier
├── TextureSlots.ts         # apply/clear a slot on a material, packed ORM, alpha modes
└── TextureProcessing.ts    # invert, downscale, channel utilities (canvas / OffscreenCanvas)
src/ui/
├── TextureSlotUI.ts
└── TextureReport.ts
```

## 6. Acceptance tests

- [ ] **T1 Auto import:** select `Circuit Board.fbx` together with every file from `Circuit Board_Tex` (and separately via **Import folder** and via drag-and-drop of the folder). The model appears textured, the report says 0 missing, and no console errors.
- [ ] **T2 Missing then locate:** import the FBX alone. The model is white, the report lists the missing names. Use **Locate files...** with the folder. The textures appear, and the model transform and material overrides are unchanged.
- [ ] **T3 Absolute path tolerance:** an FBX that references `C:\...\name.png` resolves by base name. Mixed-case names and spaces in names work.
- [ ] **T4 Color spaces:** the debug inspector shows `SRGBColorSpace` for base color and emissive, and `NoColorSpace` for every other slot. A flat `#808080` base-color map under neutral lighting does not look washed out or too dark compared with a `#808080` solid color material.
- [ ] **T5 Orientation:** the UV checker texture reads correctly (not mirrored, not upside down) on the model. Normal map test: bumps look convex under a light from above; toggling **Flip normal Y** inverts the relief.
- [ ] **T6 Roughness/metalness maps:** with maps assigned, moving the global Roughness/Metalness sliders does not change that material; its multiplier does. Materials without maps still follow the global sliders.
- [ ] **T7 Packed ORM:** assigning one ORM file fills AO, roughness and metalness, and the result differs per channel in the map-only debug views.
- [ ] **T8 Tiling and wrap:** repeat 4 x 4 tiles all maps of the material consistently; mirror and clamp behave correctly.
- [ ] **T9 Alpha:** an opacity map produces cutouts and their shadows match, with no sorting artifacts in `Cutout` mode.
- [ ] **T10 Full-res final render:** with the viewport cap at 1024, a 4K or 8K render still shows full-resolution texture detail (compare a crop of fine texture detail between the viewport and the render). The viewport textures are restored afterwards, including after Cancel.
- [ ] **T11 Auto-classification:** a drop of `Panel_BaseColor.png, Panel_Normal.png, Panel_ORM.png, Panel_Emissive.png` assigns correctly after the preview. An ambiguous name shows the chooser, never a silent guess.
- [ ] **T12 Ultra mode:** if the path tracer is present, the same maps render, and memory warnings are shown for large sets.
- [ ] **T13 Resource safety:** replacing the model or clearing textures 5 times shows no growth in `renderer.info.memory.textures`, and all blob URLs are revoked.
- [ ] **T14 Undo/redo:** assigning, clearing, inverting and changing a slider can be undone and redone.
- [ ] **T15 Errors:** an unsupported format, a corrupt image and a texture larger than `maxTextureSize` each show a clear message and never abort the import.
- [ ] **T16 No regressions:** import without textures, gizmo, camera bookmarks, loading overlay, High/Ultra render and 8K tiling all still work.

## 7. Debug tools (extend `?debug=1`)

- **UV checker toggle:** replace every base color map with a checker/UV-grid texture to verify UV layout, flip and tiling.
- **Map-only views:** show only one channel at a time (base color, normal, roughness, metalness, AO, emissive, opacity) with lighting removed.
- **Texture inspector table:** for each material, each slot, file name, size, color space, flipY, repeat, UV set, estimated memory.
- **Resolver log:** every URL the FBX loader requested, and how it was resolved or why not.
- Print `renderer.info.memory` before and after imports and renders.

## 8. Non-goals and risks (be honest in `DECISIONS.md`)

- The browser cannot read arbitrary paths on disk, so the user **must** select or drop the files. Do not try to work around that.
- A folder of 4K PNG maps is heavy: decode time and GPU memory add up fast. The viewport cap and the memory estimate exist for this reason. Report real measurements for the sample model.
- Naming-based classification can only be as good as the user's file names. The preview and chooser are the safety net.
- Displacement/height maps only drive a bump effect here, not real geometry.

## 9. Order of work

1. Reproduce §1. Add the resolver log and texture inspector first, and record the confirmed root cause.
2. Multi-file input, folder input and drag-and-drop (§4.1) feeding the file registry.
3. `TextureResolver` with the URL modifier, the FBX `parse` path, the missing report, and the re-parse flow (§4.2, §4.3). **Stop and verify T1, T2, T3 before continuing.**
4. `TextureLibrary` with correct color spaces, anisotropy, flipY and disposal (§4.4). Verify T4, T5, T13.
5. Slot application, tiling, strengths, flip normal Y, alpha modes, packed ORM (§4.6). Verify T6 to T9.
6. Interaction rules with the Surface & Sheen sliders, albedo clamp, dark-glossy rule and AO (§4.6 rules 1 to 5).
7. Naming classifier with preview and chooser (§4.5). Verify T11.
8. Viewport cap and full-res final render swap (§4.7). Verify T10 and T12.
9. Materials panel polish, **Pick from viewport**, undo/redo, error messages, memory estimate. Run T1 to T16 and update the project README.

## 10. Definition of done

- [ ] The sample Circuit Board model displays its textures after a single import action (files, folder or drop)
- [ ] Missing textures are reported clearly and fixable without losing work
- [ ] All eight map slots plus packed ORM work per material, with correct color spaces and orientation
- [ ] Global roughness/metalness sliders no longer corrupt textured materials
- [ ] Final renders (including 8K) use full-resolution textures
- [ ] T1 to T16 pass, `npm run build` has no TypeScript errors, no console errors at runtime
- [ ] `DECISIONS.md` records the confirmed root cause, the assumptions, and measured memory/decode times for the sample model