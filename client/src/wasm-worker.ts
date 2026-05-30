import { AlignmentResult, AlignmentRegion, CoverageTrack, SamAlignment } from './types';

export interface WorkerRequest {
  id: string;
  type: 'init' | 'align' | 'align_batch' | 'align_chunked' | 'compute_coverage' | 'parse_fasta' | 'parse_sam' | 'parse_bam_header' | 'parse_cram_header' | 'decode_sequence' | 'get_memory_stats' | 'cancel';
  payload: any;
}

export interface WorkerResponse {
  id: string;
  type: 'result' | 'error' | 'progress';
  payload: any;
}

let wasmModule: any = null;
let initPromise: Promise<void> | null = null;
let pendingTasks: Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }> = new Map();
let worker: Worker | null = null;

export async function initWasmWorker(): Promise<void> {
  if (worker) return;

  const workerCode = `
    let wasmModule = null;
    let currentTaskId = null;
    let cancelled = false;

    async function initWasm() {
      if (wasmModule) return;
      try {
        const mod = await import('./wasm/genome_aligner.js');
        await mod.default();
        mod.init();
        wasmModule = mod;
      } catch (error) {
        postMessage({ type: 'error', payload: { message: 'Wasm init failed: ' + error.message } });
        throw error;
      }
    }

    self.onmessage = async function(e) {
      const { id, type, payload } = e.data;

      try {
        switch (type) {
          case 'init': {
            await initWasm();
            postMessage({ id, type: 'result', payload: { ready: true } });
            break;
          }
          case 'align': {
            await initWasm();
            const sw = new wasmModule.SmithWaterman(
              payload.matchScore || 2,
              payload.mismatchPenalty || 2,
              payload.gapOpen || 3,
              payload.gapExtend || 1
            );
            const result = sw.align(payload.query, payload.reference);
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'align_batch': {
            await initWasm();
            cancelled = false;
            currentTaskId = id;
            const sw = new wasmModule.SmithWaterman(
              payload.matchScore || 2,
              payload.mismatchPenalty || 2,
              payload.gapOpen || 3,
              payload.gapExtend || 1
            );
            const queries = payload.queries;
            const reference = payload.reference;
            const refStart = payload.refStart || 0;
            const chunkSize = payload.chunkSize || 100;
            const totalQueries = queries.length;
            const allResults = [];

            for (let i = 0; i < totalQueries; i += chunkSize) {
              if (cancelled) {
                postMessage({ id, type: 'error', payload: { code: 'CANCELLED', message: 'Task cancelled' } });
                return;
              }
              const chunk = queries.slice(i, i + chunkSize);
              const result = sw.align_batch(chunk, reference, refStart);
              allResults.push(...result);

              if (totalQueries > chunkSize) {
                postMessage({ id, type: 'progress', payload: { completed: Math.min(i + chunkSize, totalQueries), total: totalQueries, percent: Math.round(((i + chunkSize) / totalQueries) * 100) } });
              }
            }

            postMessage({ id, type: 'result', payload: allResults });
            break;
          }
          case 'align_chunked': {
            await initWasm();
            const sw = new wasmModule.SmithWaterman(
              payload.matchScore || 2,
              payload.mismatchPenalty || 2,
              payload.gapOpen || 3,
              payload.gapExtend || 1
            );
            const result = sw.align_chunked(payload.query, payload.reference, payload.chunkSize || 50000);
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'compute_coverage': {
            await initWasm();
            const sw = new wasmModule.SmithWaterman(2, 2, 3, 1);
            const result = sw.compute_coverage(
              payload.alignments,
              payload.reference,
              payload.regionStart,
              payload.regionEnd
            );
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'parse_fasta': {
            await initWasm();
            const result = wasmModule.parse_fasta(payload.data);
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'parse_sam': {
            await initWasm();
            const result = wasmModule.parse_sam(payload.data);
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'parse_bam_header': {
            await initWasm();
            const result = wasmModule.parse_bam_header(payload.data);
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'parse_cram_header': {
            await initWasm();
            const result = wasmModule.parse_cram_header(payload.data);
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'decode_sequence': {
            await initWasm();
            const result = wasmModule.decode_sequence_from_buffer(
              payload.buffer,
              payload.offset || 0,
              payload.length || payload.buffer.byteLength
            );
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'get_memory_stats': {
            await initWasm();
            const result = wasmModule.get_memory_stats();
            postMessage({ id, type: 'result', payload: result });
            break;
          }
          case 'cancel': {
            cancelled = true;
            currentTaskId = null;
            postMessage({ id, type: 'result', payload: { cancelled: true } });
            break;
          }
          default:
            postMessage({ id, type: 'error', payload: { code: 'UNKNOWN_TYPE', message: 'Unknown task type: ' + type } });
        }
      } catch (error) {
        postMessage({ id, type: 'error', payload: { code: 'WORKER_ERROR', message: error.message || String(error) } });
      }
    };
  `;

  const blob = new Blob([workerCode], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  worker = new Worker(url, { type: 'module' });
  URL.revokeObjectURL(url);

  worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
    const { id, type, payload } = e.data;
    const task = pendingTasks.get(id);
    if (!task) return;

    switch (type) {
      case 'result':
        pendingTasks.delete(id);
        task.resolve(payload);
        break;
      case 'error':
        pendingTasks.delete(id);
        task.reject(new Error(payload.message || payload.code || 'Worker error'));
        break;
      case 'progress':
        break;
    }
  };

  worker.onerror = (error) => {
    console.error('Worker error:', error);
  };

  await sendTask('init', {});
}

function sendTask(type: string, payload: any, transferList?: Transferable[]): Promise<any> {
  if (!worker) throw new Error('Worker not initialized');

  const id = `${type}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  return new Promise((resolve, reject) => {
    pendingTasks.set(id, { resolve, reject });
    worker!.postMessage({ id, type, payload }, transferList || []);

    setTimeout(() => {
      if (pendingTasks.has(id)) {
        pendingTasks.delete(id);
        reject(new Error(`Task ${type} timed out`));
      }
    }, 120000);
  });
}

export function cancelTask(): Promise<any> {
  return sendTask('cancel', {});
}

export function alignWorker(query: string, reference: string, options?: { matchScore?: number; mismatchPenalty?: number; gapOpen?: number; gapExtend?: number }): Promise<AlignmentResult> {
  return sendTask('align', { query, reference, ...options });
}

export function alignBatchWorker(queries: string[], reference: string, refStart: number, chunkSize?: number): Promise<AlignmentRegion[]> {
  return sendTask('align_batch', { queries, reference, refStart, chunkSize: chunkSize || 50 });
}

export function alignChunkedWorker(query: string, reference: string, chunkSize?: number): Promise<AlignmentResult> {
  return sendTask('align_chunked', { query, reference, chunkSize: chunkSize || 50000 });
}

export function computeCoverageWorker(alignments: AlignmentRegion[], reference: string, regionStart: number, regionEnd: number): Promise<CoverageTrack> {
  return sendTask('compute_coverage', { alignments, reference, regionStart, regionEnd });
}

export function parseFastaWorker(data: string): Promise<[string, string][]> {
  return sendTask('parse_fasta', { data });
}

export function parseSamWorker(data: string): Promise<SamAlignment[]> {
  return sendTask('parse_sam', { data });
}

export function parseBamHeaderWorker(data: ArrayBuffer): Promise<any> {
  return sendTask('parse_bam_header', { data }, [data]);
}

export function parseCramHeaderWorker(data: ArrayBuffer): Promise<any> {
  return sendTask('parse_cram_header', { data }, [data]);
}

export function decodeSequenceWorker(buffer: ArrayBuffer, offset?: number, length?: number): Promise<{ sequence: string; raw_length: number; decoded_length: number }> {
  return sendTask('decode_sequence', { buffer, offset, length }, [buffer]);
}

export function getMemoryStatsWorker(): Promise<any> {
  return sendTask('get_memory_stats', {});
}

export function isWorkerReady(): boolean {
  return worker !== null;
}

export function terminateWorker(): void {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  pendingTasks.clear();
}
