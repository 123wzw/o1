import { SamAlignment } from './types';

export interface LODWorkerRequest {
  id: string;
  type: 'init' | 'precompute_lod' | 'precompute_coverage' | 'precompute_alignments' | 'precompute_reference' | 'cancel';
  payload?: any;
}

export interface LODWorkerResponse {
  id: string;
  type: 'result' | 'progress' | 'error';
  payload: any;
}

export interface LODCoverageData {
  level: number;
  start: number;
  end: number;
  data: ArrayBuffer;
  maxDepth: number;
}

export interface LODReferenceData {
  level: number;
  start: number;
  end: number;
  dominantBases: Uint8Array;
  baseCounts: Uint32Array;
}

export interface LODAlignmentData {
  level: number;
  visible: boolean[];
  simplified: { pos: number; len: number; isReverse: boolean }[];
}

const LOD_LEVELS = [
  { level: 0, maxBasesPerPixel: 0.5, binSize: 1 },
  { level: 1, maxBasesPerPixel: 5, binSize: 4 },
  { level: 2, maxBasesPerPixel: 50, binSize: 32 },
  { level: 3, maxBasesPerPixel: 500, binSize: 256 },
  { level: 4, maxBasesPerPixel: 5000, binSize: 2048 },
];

const workerCode = `
let coverageCache = new Map();
let referenceCache = new Map();
let alignmentCache = new Map();
let isCancelled = false;

const LOD_LEVELS = [
  { level: 0, maxBasesPerPixel: 0.5, binSize: 1 },
  { level: 1, maxBasesPerPixel: 5, binSize: 4 },
  { level: 2, maxBasesPerPixel: 50, binSize: 32 },
  { level: 3, maxBasesPerPixel: 500, binSize: 256 },
  { level: 4, maxBasesPerPixel: 5000, binSize: 2048 },
];

function getLODLevelForScale(basesPerPixel) {
  for (let i = LOD_LEVELS.length - 1; i >= 0; i--) {
    if (basesPerPixel <= LOD_LEVELS[i].maxBasesPerPixel) {
      return LOD_LEVELS[i].level;
    }
  }
  return LOD_LEVELS.length - 1;
}

function precomputeCoverageLOD_Worker(coverageData, sourceStart, sourceEnd, targetLevel) {
  const levelConfig = LOD_LEVELS[targetLevel];
  const binSize = levelConfig.binSize;
  const length = sourceEnd - sourceStart;
  const numBins = Math.ceil(length / binSize);

  const result = new Float32Array(numBins * 6);
  let maxDepth = 0;

  for (let binIdx = 0; binIdx < numBins; binIdx++) {
    const binStart = sourceStart + binIdx * binSize;
    const binEnd = Math.min(sourceEnd, binStart + binSize);

    let totalDepth = 0;
    let a = 0, c = 0, g = 0, t = 0, n = 0;
    let count = 0;

    for (let i = binStart; i < binEnd; i++) {
      const dataIdx = i - sourceStart;
      if (dataIdx >= 0 && dataIdx < coverageData.length) {
        const entry = coverageData[dataIdx];
        if (entry) {
          totalDepth += entry.depth;
          a += entry.a;
          c += entry.c;
          g += entry.g;
          t += entry.t;
          n += entry.n;
          count++;
        }
      }
    }

    if (count > 0) {
      const avgDepth = totalDepth / count;
      result[binIdx * 6] = avgDepth;
      result[binIdx * 6 + 1] = a / count;
      result[binIdx * 6 + 2] = c / count;
      result[binIdx * 6 + 3] = g / count;
      result[binIdx * 6 + 4] = t / count;
      result[binIdx * 6 + 5] = n / count;
      maxDepth = Math.max(maxDepth, avgDepth);
    }
  }

  return {
    level: targetLevel,
    start: sourceStart,
    end: sourceEnd,
    data: result.buffer,
    maxDepth,
  };
}

function precomputeReferenceLOD_Worker(reference, sourceStart, sourceEnd, targetLevel) {
  const levelConfig = LOD_LEVELS[targetLevel];
  const binSize = levelConfig.binSize;
  const length = sourceEnd - sourceStart;
  const numBins = Math.ceil(length / binSize);

  const dominantBases = new Uint8Array(numBins);
  const baseCounts = new Uint32Array(numBins * 5);

  for (let binIdx = 0; binIdx < numBins; binIdx++) {
    const binStart = sourceStart + binIdx * binSize;
    const binEnd = Math.min(sourceEnd, binStart + binSize);

    const counts = { A: 0, C: 0, G: 0, T: 0, N: 0 };

    for (let i = binStart; i < binEnd; i++) {
      const dataIdx = i - sourceStart;
      if (dataIdx >= 0 && dataIdx < reference.length) {
        const base = reference[dataIdx].toUpperCase();
        if ('ACGTN'.includes(base)) {
          counts[base]++;
        }
      }
    }

    const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const dominantBase = sorted[0]?.[0] || 'N';
    dominantBases[binIdx] = dominantBase.charCodeAt(0);
    baseCounts[binIdx * 5] = counts.A;
    baseCounts[binIdx * 5 + 1] = counts.C;
    baseCounts[binIdx * 5 + 2] = counts.G;
    baseCounts[binIdx * 5 + 3] = counts.T;
    baseCounts[binIdx * 5 + 4] = counts.N;
  }

  return {
    level: targetLevel,
    start: sourceStart,
    end: sourceEnd,
    dominantBases: dominantBases.buffer,
    baseCounts: baseCounts.buffer,
    dominantBasesLength: dominantBases.length,
    baseCountsLength: baseCounts.length,
  };
}

self.onmessage = function(e) {
  const { id, type, payload } = e.data;

  try {
    switch (type) {
      case 'init':
        coverageCache.clear();
        referenceCache.clear();
        alignmentCache.clear();
        self.postMessage({ id, type: 'result', payload: { ready: true } });
        break;

      case 'precompute_lod': {
        const { coverage, alignments, reference, viewportStart, viewportEnd, pixelWidth, direction } = payload;
        const basesPerPixel = (viewportEnd - viewportStart) / pixelWidth;
        const currentLevel = getLODLevelForScale(basesPerPixel);
        const targetLevel = Math.min(LOD_LEVELS.length - 1, Math.max(0, currentLevel + direction));

        const cacheKey = \`\${viewportStart}_\${viewportEnd}_\${targetLevel}\`;

        if (coverageCache.has(cacheKey)) {
          self.postMessage({ id, type: 'result', payload: { cached: true, level: targetLevel } });
          return;
        }

        self.postMessage({ id, type: 'progress', payload: { phase: 'coverage', level: targetLevel, progress: 0 } });

        const coverageLOD = coverage ? precomputeCoverageLOD_Worker(coverage.data, coverage.start, coverage.end, targetLevel) : null;
        if (coverageLOD) coverageCache.set(cacheKey, coverageLOD);

        self.postMessage({ id, type: 'progress', payload: { phase: 'reference', level: targetLevel, progress: 50 } });

        const refLOD = reference ? precomputeReferenceLOD_Worker(reference, viewportStart, viewportEnd, targetLevel) : null;
        if (refLOD) referenceCache.set(cacheKey, refLOD);

        self.postMessage({ id, type: 'result', payload: {
          coverage: coverageLOD,
          reference: refLOD,
          level: targetLevel,
          direction,
        } });
        break;
      }

      case 'precompute_coverage': {
        const { coverageData, start, end, level } = payload;
        const result = precomputeCoverageLOD_Worker(coverageData, start, end, level);
        self.postMessage({ id, type: 'result', payload: result }, [result.data]);
        break;
      }

      case 'precompute_reference': {
        const { reference, start, end, level } = payload;
        const result = precomputeReferenceLOD_Worker(reference, start, end, level);
        self.postMessage({ id, type: 'result', payload: result }, [result.dominantBases, result.baseCounts]);
        break;
      }

      case 'cancel':
        isCancelled = true;
        self.postMessage({ id, type: 'result', payload: { cancelled: true } });
        break;

      default:
        self.postMessage({ id, type: 'error', payload: { message: 'Unknown type: ' + type } });
    }
  } catch (error) {
    self.postMessage({ id, type: 'error', payload: { message: error.message } });
  }
};
`;

let worker: Worker | null = null;
const pendingTasks: Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }> = new Map();

export async function initLODWorker(): Promise<void> {
  if (worker) return;

  const blob = new Blob([workerCode], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  worker = new Worker(url);
  URL.revokeObjectURL(url);

  worker.onmessage = (e: MessageEvent<LODWorkerResponse>) => {
    const { id, type, payload } = e.data;
    const task = pendingTasks.get(id);
    if (!task) return;

    if (type === 'result') {
      pendingTasks.delete(id);
      task.resolve(payload);
    } else if (type === 'error') {
      pendingTasks.delete(id);
      task.reject(new Error(payload.message || 'LOD Worker error'));
    }
  };

  worker.onerror = (error) => {
    console.error('LOD Worker error:', error);
  };

  await sendTask('init', {});
}

function sendTask(type: string, payload: any, transfer?: Transferable[]): Promise<any> {
  if (!worker) throw new Error('LOD Worker not initialized');

  const id = `${type}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  return new Promise((resolve, reject) => {
    pendingTasks.set(id, { resolve, reject });
    worker!.postMessage({ id, type, payload }, transfer || []);

    setTimeout(() => {
      if (pendingTasks.has(id)) {
        pendingTasks.delete(id);
        reject(new Error(`LOD Task ${type} timed out`));
      }
    }, 30000);
  });
}

export async function precomputeNextLOD(
  coverage: any,
  alignments: SamAlignment[],
  reference: string,
  viewportStart: number,
  viewportEnd: number,
  pixelWidth: number,
  direction: -1 | 1
): Promise<any> {
  return sendTask('precompute_lod', {
    coverage,
    alignments,
    reference,
    viewportStart,
    viewportEnd,
    pixelWidth,
    direction,
  });
}

export async function precomputeCoverageLOD(
  coverageData: any[],
  start: number,
  end: number,
  level: number
): Promise<LODCoverageData> {
  return sendTask('precompute_coverage', { coverageData, start, end, level });
}

export async function precomputeReferenceLOD(
  reference: string,
  start: number,
  end: number,
  level: number
): Promise<LODReferenceData> {
  return sendTask('precompute_reference', { reference, start, end, level });
}

export function terminateLODWorker(): void {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  pendingTasks.clear();
}

export function isLODWorkerReady(): boolean {
  return worker !== null;
}
