import { AlignmentResult, AlignmentRegion, CoverageTrack, SamAlignment, FastaSequence } from './types';

let wasmModule: any = null;
let initPromise: Promise<void> | null = null;

export async function initWasm(): Promise<void> {
  if (wasmModule) return;
  if (initPromise) return initPromise;
  
  initPromise = (async () => {
    try {
      const mod = await import('./wasm/genome_aligner.js');
      await mod.default();
      mod.init();
      wasmModule = mod;
    } catch (error) {
      console.error('Failed to load Wasm module:', error);
      throw error;
    }
  })();
  
  return initPromise;
}

export function getWasmModule(): any {
  if (!wasmModule) {
    throw new Error('Wasm module not initialized. Call initWasm() first.');
  }
  return wasmModule;
}

export function createSmithWaterman(
  matchScore: number = 2,
  mismatchPenalty: number = 2,
  gapOpen: number = 3,
  gapExtend: number = 1
): any {
  const mod = getWasmModule();
  return new mod.SmithWaterman(matchScore, mismatchPenalty, gapOpen, gapExtend);
}

export function align(
  sw: any,
  query: string,
  reference: string
): AlignmentResult {
  return sw.align(query, reference);
}

export function alignBatch(
  sw: any,
  queries: string[],
  reference: string,
  refStart: number
): AlignmentRegion[] {
  return sw.align_batch(queries, reference, refStart);
}

export function computeCoverage(
  sw: any,
  alignments: AlignmentRegion[],
  reference: string,
  regionStart: number,
  regionEnd: number
): CoverageTrack {
  return sw.compute_coverage(alignments, reference, regionStart, regionEnd);
}

export function parseFasta(data: string): [string, string][] {
  const mod = getWasmModule();
  return mod.parse_fasta(data);
}

export function parseSam(data: string): SamAlignment[] {
  const mod = getWasmModule();
  return mod.parse_sam(data);
}

export function getBaseColor(base: number): number {
  const mod = getWasmModule();
  return mod.get_base_color(base);
}

export function parseFastaToSequences(data: string): FastaSequence[] {
  const pairs = parseFasta(data);
  return pairs.map(([id, sequence]) => ({ id, sequence }));
}
