import type { MaterialGraph } from '../graph/types';

export type LightType = 'directional' | 'point' | 'spot';
export type AtlasQuality = 'low' | 'medium' | 'high' | 'ultra';
export type PixelQuality = 1 | 4 | 16 | 64;
export type Resolution = '1k' | '2k' | '4k' | '8k' | 'custom';
export type AspectRatio = '1:1' | '16:9' | '4:3' | '3:2' | 'custom';
export type ToneMapping = 'ACES' | 'AgX' | 'Neutral' | 'None';
export type CameraMode = 'perspective' | 'orthographic';

export type SlotName =
  | 'baseColor'
  | 'normal'
  | 'roughness'
  | 'metalness'
  | 'ao'
  | 'emissive'
  | 'opacity'
  | 'height';

export interface TextureRef {
  fileId: string;
  fileName: string;
  width: number;
  height: number;
  invert: boolean;
  uvSet: 0 | 1;
}

export interface MaterialTextureState {
  slots: Partial<Record<SlotName, TextureRef>>;
  packedORM?: TextureRef; // When set, drives ao, roughness, metalness
  repeat: [number, number];
  offset: [number, number];
  rotation: number;
  wrap: 'repeat' | 'mirror' | 'clamp';
  normalScale: number;
  flipNormalY: boolean;
  aoIntensity: number;
  emissiveIntensity: number;
  bumpScale: number;
  roughnessMultiplier: number;
  metalnessMultiplier: number;
  alphaMode: 'opaque' | 'cutout' | 'blend';
  alphaCutoff: number;
  /** Node graph. When present and enabled it drives the whole material instead of the slots above. */
  graph?: MaterialGraph;
  graphEnabled?: boolean;
}

export function createDefaultMaterialState(): MaterialTextureState {
  return {
    slots: {},
    repeat: [1, 1],
    offset: [0, 0],
    rotation: 0,
    wrap: 'repeat',
    normalScale: 1.0,
    flipNormalY: false,
    aoIntensity: 1.0,
    emissiveIntensity: 1.0,
    bumpScale: 0.05,
    roughnessMultiplier: 1.0,
    metalnessMultiplier: 1.0,
    alphaMode: 'opaque',
    alphaCutoff: 0.5,
  };
}

export interface RenderSettings {
  light: {
    type: LightType;
    color: string;
    intensity: number;
    azimuth: number;
    elevation: number;
    shadowSoftness: number;
    groundVisible: boolean;
  };
  environment: {
    hdri: string;
    intensity: number;
    rotation: number;
    showBackground: boolean;
  };
  material: {
    roughness: number;
    metalness: number;
  };
  textures: {
    viewportMaxSize: 1024 | 2048 | 4096 | 'original';
    byMaterial: Record<string, MaterialTextureState>;
  };
  quality: {
    atlasQuality: AtlasQuality;
    pixelQuality: PixelQuality;
    resolution: Resolution;
    aspectRatio: AspectRatio;
    customWidth: number;
    customHeight: number;
    transparentBackground: boolean;
    ambientOcclusion: boolean;
    aoIntensity: number;
  };
  pathTracer: {
    /** 'path' = physically based path tracing, 'raster' = fast real-time renderer. */
    engine: 'path' | 'raster';
    samples: number;
    bounces: number;
    transmissiveBounces: number;
    /** Blurs sharp reflections seen through rough ones; removes bright speckles. */
    filterGlossy: number;
    denoise: number;
    textureSize: 1024 | 2048 | 4096;
    previewSamples: number;
    floorColor: string;
    floorRoughness: number;
  };
  camera: {
    mode: CameraMode;
    fov: number;
    near: number;
    far: number;
    exposure: number;
    toneMapping: ToneMapping;
    depthOfField: boolean;
    fStop: number;
    autoFocus: boolean;
    focusDistance: number;
  };
}

export const DEFAULT_SETTINGS: RenderSettings = {
  light: {
    type: 'directional',
    color: '#ffffff',
    intensity: 1.5,
    azimuth: 45,
    elevation: 50,
    shadowSoftness: 3.0,
    groundVisible: true,
  },
  environment: {
    hdri: '/hdri/default.hdr',
    intensity: 1.0,
    rotation: 0,
    showBackground: true,
  },
  material: {
    roughness: 0.35,
    metalness: 0.05,
  },
  textures: {
    viewportMaxSize: 2048,
    byMaterial: {},
  },
  quality: {
    atlasQuality: 'high',
    pixelQuality: 4,
    resolution: '2k',
    aspectRatio: '16:9',
    customWidth: 1920,
    customHeight: 1080,
    transparentBackground: false,
    ambientOcclusion: true,
    aoIntensity: 1.5,
  },
  pathTracer: {
    engine: 'path',
    samples: 256,
    bounces: 6,
    transmissiveBounces: 8,
    filterGlossy: 0.5,
    denoise: 0.5,
    textureSize: 2048,
    previewSamples: 256,
    floorColor: '#8c8c8c',
    floorRoughness: 0.6,
  },
  camera: {
    mode: 'perspective',
    fov: 40,
    near: 0.01,
    far: 1000,
    exposure: 1.0,
    toneMapping: 'ACES',
    depthOfField: false,
    fStop: 1.4,
    autoFocus: true,
    focusDistance: 5,
  },
};
