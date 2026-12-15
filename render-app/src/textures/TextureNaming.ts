import { SlotName } from '../types/settings';

export type ClassifiedSlot = SlotName | 'packedORM';

export interface TextureClassification {
  slot: ClassifiedSlot | null;
  confidence: 'high' | 'medium' | 'ambiguous' | 'none';
  flipNormalY?: boolean;
  materialNameHint?: string;
  matchedToken?: string;
}

const SLOT_TOKENS: Record<ClassifiedSlot, string[]> = {
  baseColor: [
    'basecolor',
    'base_color',
    'albedo',
    'diffuse',
    'diff',
    'color',
    'col',
    'bc',
    'alb',
  ],
  normal: [
    'normal',
    'norm',
    'nrm',
    'nor',
    'normal_gl',
    'normal_dx',
    'n', // will check if final token
  ],
  roughness: ['roughness', 'rough', 'rgh'],
  metalness: ['metallic', 'metalness', 'metal', 'mtl'],
  ao: ['ao', 'ambientocclusion', 'occlusion'],
  packedORM: ['orm', 'arm', 'occlusionroughnessmetallic'],
  emissive: ['emissive', 'emission', 'emit', 'glow'],
  opacity: ['opacity', 'alpha', 'transparency', 'mask'],
  height: ['height', 'bump', 'disp', 'displacement'],
};

/**
 * Classifies a file name into a PBR slot based on tokens.
 */
export function classifyTextureFileName(
  fileName: string,
  knownMaterialNames: string[] = []
): TextureClassification {
  // Strip extension
  const dotIndex = fileName.lastIndexOf('.');
  const base = dotIndex > 0 ? fileName.substring(0, dotIndex) : fileName;
  const lowerBase = base.toLowerCase();

  // Material name hint: the longest (most specific) matching name wins, so
  // "Body_Paint_BaseColor" maps to "Body_Paint" rather than "Body".
  let materialNameHint: string | undefined;
  for (const matName of knownMaterialNames) {
    if (!matName) continue;
    if (lowerBase.includes(matName.toLowerCase()) && (!materialNameHint || matName.length > materialNameHint.length)) {
      materialNameHint = matName;
    }
  }

  // Split into tokens by _, -, ., space
  const rawTokens = lowerBase.split(/[_.\-\s]+/);
  const tokens = rawTokens.filter(t => t.length > 0);

  // Normal map convention (DirectX = green flipped). Matched as whole tokens or as a suffix
  // glued to a normal token ("NormalDX", "nor_gl"), never as a substring of a word:
  // "Glass" or "Jungle" previously counted as OpenGL markers.
  let flipNormalY: boolean | undefined;
  const conventionOf = (t: string): boolean | undefined => {
    if (t === 'dx' || t === 'directx' || /^(normal|norm|nrm|nor|n)(dx|directx)$/.test(t)) return true;
    if (t === 'gl' || t === 'ogl' || t === 'opengl' || /^(normal|norm|nrm|nor|n)(gl|ogl|opengl)$/.test(t)) return false;
    return undefined;
  };
  for (const t of tokens) {
    const c = conventionOf(t);
    if (c !== undefined) { flipNormalY = c; break; }
  }

  // Collect candidate matches
  const candidates: { slot: ClassifiedSlot; token: string; priority: number }[] = [];

  for (const [slotKey, tokenList] of Object.entries(SLOT_TOKENS) as [ClassifiedSlot, string[]][]) {
    for (const token of tokenList) {
      if (token === 'n') {
        // 'n' only counts if it's the final token in the name (e.g. model_n.png)
        if (tokens.length > 0 && tokens[tokens.length - 1] === 'n') {
          candidates.push({ slot: slotKey, token: 'n', priority: 1 });
        }
      } else {
        // Check exact token match
        const tokenIdx = tokens.indexOf(token);
        if (tokenIdx >= 0) {
          // Tokens appearing at the end of the filename have higher priority
          const priority = tokenIdx === tokens.length - 1 ? 10 : 5;
          candidates.push({ slot: slotKey, token, priority });
        } else if (lowerBase.endsWith(token)) {
          candidates.push({ slot: slotKey, token, priority: 8 });
        } else if (lowerBase.includes(`_${token}`) || lowerBase.includes(`-${token}`)) {
          candidates.push({ slot: slotKey, token, priority: 6 });
        }
      }
    }
  }

  if (candidates.length === 0) {
    return { slot: null, confidence: 'none', flipNormalY, materialNameHint };
  }

  // Sort by priority descending
  candidates.sort((a, b) => b.priority - a.priority);

  // If top candidate has higher priority than second, choose it
  if (candidates.length === 1 || candidates[0].priority > candidates[1].priority) {
    return {
      slot: candidates[0].slot,
      confidence: candidates[0].priority >= 8 ? 'high' : 'medium',
      flipNormalY,
      materialNameHint,
      matchedToken: candidates[0].token,
    };
  }

  // If different slots have equal top priority, it's ambiguous
  if (candidates[0].slot !== candidates[1].slot) {
    return {
      slot: candidates[0].slot,
      confidence: 'ambiguous',
      flipNormalY,
      materialNameHint,
      matchedToken: candidates[0].token,
    };
  }

  return {
    slot: candidates[0].slot,
    confidence: 'high',
    flipNormalY,
    materialNameHint,
    matchedToken: candidates[0].token,
  };
}

