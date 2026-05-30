import React, { useEffect, useRef, useState, useCallback } from 'react';
import { WebGLRenderer } from '../renderer/WebGLRenderer';
import { GenomeRenderer } from '../renderer/GenomeRenderer';
import { initWasmWorker, alignBatchWorker, computeCoverageWorker, parseSamWorker, cancelTask, terminateWorker } from '../wasm-worker';
import { GenomeWebSocket } from '../websocket';
import { initLODWorker, precomputeNextLOD, terminateLODWorker, isLODWorkerReady } from '../lod-worker';
import { CoverageTrack, SamAlignment, Viewport, StreamChunk } from '../types';

interface GenomeViewerProps {
  width?: number;
  height?: number;
  preferWebGL?: boolean;
}

type RendererType = 'webgl' | 'canvas2d';

export const GenomeViewer: React.FC<GenomeViewerProps> = ({
  width = 1200,
  height = 700,
  preferWebGL = true,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const webGLRendererRef = useRef<WebGLRenderer | null>(null);
  const canvas2DRendererRef = useRef<GenomeRenderer | null>(null);
  const wsRef = useRef<GenomeWebSocket | null>(null);
  const viewportRef = useRef<Viewport>({ chrom: 'chr1', start: 0, end: 1000, pixelWidth: width });
  const animationFrameRef = useRef<number>(0);
  const lastViewportRef = useRef<Viewport>({ chrom: 'chr1', start: 0, end: 1000, pixelWidth: width });

  const [isLoading, setIsLoading] = useState(true);
  const [rendererType, setRendererType] = useState<RendererType>('webgl');
  const [workerReady, setWorkerReady] = useState(false);
  const [lodWorkerReady, setLodWorkerReady] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [reference, setReference] = useState('');
  const [alignments, setAlignments] = useState<SamAlignment[]>([]);
  const [coverage, setCoverage] = useState<CoverageTrack | null>(null);
  const [status, setStatus] = useState('Initializing...');
  const [streamingProgress, setStreamingProgress] = useState(0);
  const [isComputing, setIsComputing] = useState(false);
  const [fps, setFps] = useState(0);
  const [currentLOD, setCurrentLOD] = useState(0);
  const [isPrecomputingLOD, setIsPrecomputingLOD] = useState(false);

  const isDraggingRef = useRef(false);
  const lastMouseXRef = useRef(0);
  const sequenceBufferRef = useRef<ArrayBuffer | null>(null);
  const alignmentAbortRef = useRef(false);
  const fpsUpdateRef = useRef<number>(0);

  useEffect(() => {
    const init = async () => {
      try {
        setStatus('Initializing renderers...');

        if (canvasRef.current) {
          if (preferWebGL) {
            try {
              webGLRendererRef.current = new WebGLRenderer(canvasRef.current);
              webGLRendererRef.current.resize(width, height);
              webGLRendererRef.current.setViewport(viewportRef.current);
              setRendererType('webgl');
            } catch (e) {
              console.warn('WebGL not available, falling back to Canvas 2D:', e);
              canvas2DRendererRef.current = new GenomeRenderer(canvasRef.current);
              canvas2DRendererRef.current.resize(width, height);
              canvas2DRendererRef.current.setViewport(viewportRef.current);
              setRendererType('canvas2d');
            }
          } else {
            canvas2DRendererRef.current = new GenomeRenderer(canvasRef.current);
            canvas2DRendererRef.current.resize(width, height);
            canvas2DRendererRef.current.setViewport(viewportRef.current);
            setRendererType('canvas2d');
          }
        }

        setStatus('Loading Wasm Worker...');
        await initWasmWorker();
        setWorkerReady(true);

        setStatus('Loading LOD Worker...');
        await initLODWorker();
        setLodWorkerReady(true);

        setStatus('Connecting to server...');
        const ws = new GenomeWebSocket();
        await ws.connect();
        wsRef.current = ws;
        setWsConnected(true);

        setStatus('Ready');
        setIsLoading(false);

        startFpsMonitor();
      } catch (error) {
        console.error('Initialization error:', error);
        setStatus(`Error: ${error instanceof Error ? error.message : 'Unknown error'}`);
        setIsLoading(false);
      }
    };

    init();

    return () => {
      wsRef.current?.close();
      terminateWorker();
      terminateLODWorker();
      webGLRendererRef.current?.dispose();
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      if (fpsUpdateRef.current) {
        clearInterval(fpsUpdateRef.current);
      }
    };
  }, [width, height, preferWebGL]);

  const startFpsMonitor = useCallback(() => {
    fpsUpdateRef.current = window.setInterval(() => {
      if (webGLRendererRef.current) {
        setFps(webGLRendererRef.current.getFPS());
      }
    }, 500);
  }, []);

  const getActiveRenderer = useCallback(() => {
    return rendererType === 'webgl' ? webGLRendererRef.current : canvas2DRendererRef.current;
  }, [rendererType]);

  const triggerRender = useCallback(() => {
    const renderer = getActiveRenderer();
    if (!renderer) return;

    if (renderer instanceof WebGLRenderer) {
      renderer.render(coverage, alignments, reference);
    } else if (renderer instanceof GenomeRenderer) {
      renderer.render(coverage, alignments, reference);
    }
  }, [getActiveRenderer, coverage, alignments, reference]);

  useEffect(() => {
    if (!isLoading) {
      triggerRender();
    }
  }, [coverage, alignments, reference, isLoading, triggerRender]);

  const scheduleLODPrecomputation = useCallback((direction: -1 | 1) => {
    if (!lodWorkerReady || isPrecomputingLOD) return;

    setIsPrecomputingLOD(true);
    precomputeNextLOD(
      coverage,
      alignments,
      reference,
      viewportRef.current.start,
      viewportRef.current.end,
      viewportRef.current.pixelWidth,
      direction
    ).then((result) => {
      setIsPrecomputingLOD(false);
      if (result.level !== undefined) {
        setCurrentLOD(result.level);
      }
    }).catch(() => {
      setIsPrecomputingLOD(false);
    });
  }, [lodWorkerReady, isPrecomputingLOD, coverage, alignments, reference]);

  const runAlignment = useCallback(async (querySeqs: string[], refSeq: string, refStart: number) => {
    if (!workerReady) return null;
    setIsComputing(true);
    alignmentAbortRef.current = false;

    try {
      setStatus('Running alignments in Worker...');
      const alignmentRegions = await alignBatchWorker(querySeqs, refSeq, refStart, 50);

      if (alignmentAbortRef.current) {
        setStatus('Alignment cancelled');
        setIsComputing(false);
        return null;
      }

      setStatus('Computing coverage...');
      const coverageTrack = await computeCoverageWorker(alignmentRegions, refSeq, refStart, refStart + refSeq.length);

      setIsComputing(false);
      return { alignmentRegions, coverageTrack };
    } catch (error) {
      setIsComputing(false);
      setStatus(`Alignment error: ${error instanceof Error ? error.message : 'Unknown'}`);
      return null;
    }
  }, [workerReady]);

  const loadFastaFile = useCallback(async (file: File) => {
    setStatus(`Loading FASTA: ${file.name}...`);

    try {
      if (file.size > 512 * 1024 * 1024) {
        setStatus('FASTA file too large for direct loading. Use server streaming instead.');
        return;
      }

      const buffer = await file.arrayBuffer();
      sequenceBufferRef.current = buffer;

      const decoder = new TextDecoder('ascii', { fatal: false });
      const text = decoder.decode(new Uint8Array(buffer));

      const lines = text.split('\n');
      let sequence = '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('>') && trimmed.length > 0) {
          for (const ch of trimmed) {
            if ('ACGTNacgtn'.includes(ch)) {
              sequence += ch.toUpperCase();
            }
          }
        }
      }

      setReference(sequence);
      setStatus(`Loaded ${sequence.length} bases (binary buffer preserved)`);

      viewportRef.current = { ...viewportRef.current, end: Math.min(1000, sequence.length) };
      const renderer = getActiveRenderer();
      renderer?.setViewport(viewportRef.current);
    } catch (error) {
      setStatus(`Error loading FASTA: ${error instanceof Error ? error.message : 'Unknown'}`);
    }
  }, [getActiveRenderer]);

  const loadSamFile = useCallback(async (file: File) => {
    setStatus(`Loading SAM: ${file.name}...`);

    try {
      if (file.size > 512 * 1024 * 1024) {
        setStatus('SAM file too large for direct loading.');
        return;
      }

      const text = await file.text();
      const parsed = await parseSamWorker(text);
      setAlignments(parsed);
      setStatus(`Loaded ${parsed.length} alignments`);

      if (reference && parsed.length > 0) {
        const mappedReads = parsed.filter(a => a.is_mapped).slice(0, 100);
        const querySeqs = mappedReads.map(a => a.seq);
        const result = await runAlignment(querySeqs, reference, viewportRef.current.start);
        if (result) {
          setCoverage(result.coverageTrack);
        }
        setStatus('Alignment complete');
      }
    } catch (error) {
      setStatus(`Error loading SAM: ${error instanceof Error ? error.message : 'Unknown'}`);
    }
  }, [reference, runAlignment]);

  const streamFromServer = useCallback(async (fileId: string, chrom: string, start: number, end: number) => {
    if (!wsRef.current || !wsConnected) return;

    setStatus(`Streaming ${chrom}:${start}-${end}...`);
    sequenceBufferRef.current = null;

    let accumulatedSequence = '';

    const handleChunk = (chunk: StreamChunk) => {
      accumulatedSequence += chunk.sequence;
      const progress = ((chunk.chunkIndex + 1) / chunk.totalChunks) * 100;
      setStreamingProgress(progress);

      viewportRef.current = { ...viewportRef.current, chrom, start, end };
      const renderer = getActiveRenderer();
      renderer?.setViewport(viewportRef.current);
      setReference(accumulatedSequence);
    };

    const handleComplete = (fullBuffer?: ArrayBuffer) => {
      if (fullBuffer) {
        sequenceBufferRef.current = fullBuffer;
        setStatus(`Streaming complete (${fullBuffer.byteLength} bytes binary buffer)`);
      } else {
        setStatus('Streaming complete (text mode)');
      }
      setStreamingProgress(100);
    };

    const handleError = (error: Error) => {
      setStatus(`Streaming error: ${error.message}`);
    };

    wsRef.current.streamSequence(fileId, chrom, start, end, handleChunk, handleComplete, handleError);
  }, [wsConnected, getActiveRenderer]);

  const handleWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const viewport = viewportRef.current;
    const regionLength = viewport.end - viewport.start;
    const mouseX = e.clientX - (canvasRef.current?.getBoundingClientRect().left || 0);
    const renderer = getActiveRenderer();
    const mousePos = renderer?.getPositionAtPixel(mouseX) || viewport.start;

    const zoomFactor = e.deltaY > 0 ? 1.2 : 0.8;
    const direction = e.deltaY > 0 ? 1 : -1;
    const newLength = Math.max(10, Math.min(1000000, regionLength * zoomFactor));

    const leftRatio = (mousePos - viewport.start) / regionLength;
    const newStart = Math.max(0, mousePos - newLength * leftRatio);
    const newEnd = newStart + newLength;

    viewportRef.current = { ...viewport, start: Math.floor(newStart), end: Math.floor(newEnd) };
    renderer?.setViewport(viewportRef.current);

    lastViewportRef.current = viewportRef.current;

    scheduleLODPrecomputation(direction);

    if (reference.length > 0) {
      const startIdx = Math.floor(newStart);
      const endIdx = Math.floor(newEnd);
      const visibleRef = reference.slice(startIdx, endIdx);

      if (renderer instanceof WebGLRenderer) {
        renderer.render(coverage, alignments, visibleRef);
      } else if (renderer instanceof GenomeRenderer) {
        renderer.render(coverage, alignments, visibleRef);
      }
    }
  }, [getActiveRenderer, reference, coverage, alignments, scheduleLODPrecomputation]);

  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    isDraggingRef.current = true;
    lastMouseXRef.current = e.clientX;
    (e.currentTarget as HTMLElement).style.cursor = 'grabbing';
  }, []);

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!isDraggingRef.current) return;

    const deltaX = e.clientX - lastMouseXRef.current;
    const viewport = viewportRef.current;
    const regionLength = viewport.end - viewport.start;
    const baseDelta = Math.floor((deltaX / viewport.pixelWidth) * regionLength);

    if (Math.abs(baseDelta) > 0) {
      const newStart = Math.max(0, viewport.start - baseDelta);
      const newEnd = newStart + regionLength;

      viewportRef.current = { ...viewport, start: newStart, end: newEnd };
      const renderer = getActiveRenderer();
      renderer?.setViewport(viewportRef.current);

      if (reference.length > 0) {
        const visibleRef = reference.slice(newStart, newEnd);
        if (renderer instanceof WebGLRenderer) {
          renderer.render(coverage, alignments, visibleRef);
        } else if (renderer instanceof GenomeRenderer) {
          renderer.render(coverage, alignments, visibleRef);
        }
      }

      lastMouseXRef.current = e.clientX;
    }
  }, [getActiveRenderer, reference, coverage, alignments]);

  const handleMouseUp = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    isDraggingRef.current = false;
    (e.currentTarget as HTMLElement).style.cursor = 'grab';
  }, []);

  const handleMouseLeave = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    isDraggingRef.current = false;
    (e.currentTarget as HTMLElement).style.cursor = 'grab';
  }, []);

  const handleFastaUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) loadFastaFile(file);
  };

  const handleSamUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) loadSamFile(file);
  };

  const handleDemoData = async () => {
    const demoRef = 'ATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCG';
    setReference(demoRef);
    sequenceBufferRef.current = null;

    const demoAlignments: SamAlignment[] = [
      { qname: 'read1', flag: 0, rname: 'chr1', pos: 0, mapq: '60', cigar: '20M', rnext: '*', pnext: '0', tlen: '0', seq: demoRef.slice(0, 20), qual: '~~~~~~~~~~~~~~~~~~~~', is_mapped: true, is_reverse: false },
      { qname: 'read2', flag: 0, rname: 'chr1', pos: 10, mapq: '60', cigar: '20M', rnext: '*', pnext: '0', tlen: '0', seq: demoRef.slice(10, 30), qual: '~~~~~~~~~~~~~~~~~~~~', is_mapped: true, is_reverse: false },
      { qname: 'read3', flag: 16, rname: 'chr1', pos: 25, mapq: '60', cigar: '20M', rnext: '*', pnext: '0', tlen: '0', seq: demoRef.slice(25, 45), qual: '~~~~~~~~~~~~~~~~~~~~', is_mapped: true, is_reverse: true },
      { qname: 'read4', flag: 0, rname: 'chr1', pos: 35, mapq: '60', cigar: '20M', rnext: '*', pnext: '0', tlen: '0', seq: demoRef.slice(35, 55), qual: '~~~~~~~~~~~~~~~~~~~~', is_mapped: true, is_reverse: false },
    ];
    setAlignments(demoAlignments);

    if (workerReady) {
      const querySeqs = demoAlignments.map(a => a.seq);
      const result = await runAlignment(querySeqs, demoRef, 0);
      if (result) {
        setCoverage(result.coverageTrack);
      }
    }

    viewportRef.current = { chrom: 'demo', start: 0, end: demoRef.length, pixelWidth: width };
    const renderer = getActiveRenderer();
    renderer?.setViewport(viewportRef.current);
    setStatus('Demo data loaded');
  };

  const handleCancelComputation = async () => {
    alignmentAbortRef.current = true;
    await cancelTask();
    setIsComputing(false);
    setStatus('Computation cancelled');
  };

  const updateViewport = useCallback((newStart: number, newEnd: number) => {
    viewportRef.current = { ...viewportRef.current, start: newStart, end: newEnd };
    const renderer = getActiveRenderer();
    renderer?.setViewport(viewportRef.current);

    if (reference.length > 0) {
      const renderer = getActiveRenderer();
      if (renderer instanceof WebGLRenderer) {
        renderer.render(coverage, alignments, reference.slice(newStart, newEnd));
      } else if (renderer instanceof GenomeRenderer) {
        renderer.render(coverage, alignments, reference.slice(newStart, newEnd));
      }
    }
  }, [getActiveRenderer, reference, coverage, alignments]);

  const handleZoomIn = () => {
    const viewport = viewportRef.current;
    const regionLength = viewport.end - viewport.start;
    const center = viewport.start + regionLength / 2;
    const newLength = Math.max(10, regionLength * 0.5);
    const newStart = Math.max(0, Math.floor(center - newLength / 2));
    updateViewport(newStart, newStart + Math.floor(newLength));
    scheduleLODPrecomputation(-1);
  };

  const handleZoomOut = () => {
    const viewport = viewportRef.current;
    const regionLength = viewport.end - viewport.start;
    const center = viewport.start + regionLength / 2;
    const newLength = Math.min(1000000, regionLength * 2);
    const newStart = Math.max(0, Math.floor(center - newLength / 2));
    updateViewport(newStart, Math.min(reference.length, newStart + Math.floor(newLength)));
    scheduleLODPrecomputation(1);
  };

  const handlePanLeft = () => {
    const viewport = viewportRef.current;
    const regionLength = viewport.end - viewport.start;
    const shift = Math.floor(regionLength * 0.25);
    const newStart = Math.max(0, viewport.start - shift);
    updateViewport(newStart, newStart + regionLength);
  };

  const handlePanRight = () => {
    const viewport = viewportRef.current;
    const regionLength = viewport.end - viewport.start;
    const shift = Math.floor(regionLength * 0.25);
    const newStart = viewport.start + shift;
    updateViewport(newStart, newStart + regionLength);
  };

  const toggleRenderer = () => {
    const newType: RendererType = rendererType === 'webgl' ? 'canvas2d' : 'webgl';
    setRendererType(newType);

    if (canvasRef.current) {
      if (newType === 'webgl') {
        try {
          webGLRendererRef.current = new WebGLRenderer(canvasRef.current);
          webGLRendererRef.current.resize(width, height);
          webGLRendererRef.current.setViewport(viewportRef.current);
        } catch (e) {
          console.warn('WebGL init failed:', e);
        }
      } else {
        canvas2DRendererRef.current = new GenomeRenderer(canvasRef.current);
        canvas2DRendererRef.current.resize(width, height);
        canvas2DRendererRef.current.setViewport(viewportRef.current);
      }
    }
  };

  return (
    <div className="genome-viewer" style={{ width, height }}>
      <div className="viewer-controls" style={{ padding: '10px', background: '#1a1a2e', borderBottom: '1px solid #333' }}>
        <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            <span style={{ color: '#ccc', fontSize: '12px' }}>FASTA:</span>
            <input type="file" accept=".fa,.fasta" onChange={handleFastaUpload} style={{ color: '#ccc', fontSize: '12px' }} />
          </div>
          <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            <span style={{ color: '#ccc', fontSize: '12px' }}>SAM/BAM:</span>
            <input type="file" accept=".sam,.bam,.cram" onChange={handleSamUpload} style={{ color: '#ccc', fontSize: '12px' }} />
          </div>
          <button onClick={handleDemoData} style={{ padding: '5px 10px', background: '#4a90d9', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>
            Load Demo
          </button>
          {isComputing && (
            <button onClick={handleCancelComputation} style={{ padding: '5px 10px', background: '#d94a4a', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>
              Cancel
            </button>
          )}
          <button onClick={toggleRenderer} style={{ padding: '5px 10px', background: rendererType === 'webgl' ? '#4a90d9' : '#333', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '11px' }}>
            {rendererType.toUpperCase()}
          </button>
          <div style={{ display: 'flex', gap: '2px' }}>
            <button onClick={handleZoomIn} style={{ padding: '5px 10px', background: '#333', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>+</button>
            <button onClick={handleZoomOut} style={{ padding: '5px 10px', background: '#333', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>-</button>
            <button onClick={handlePanLeft} style={{ padding: '5px 10px', background: '#333', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>&#8592;</button>
            <button onClick={handlePanRight} style={{ padding: '5px 10px', background: '#333', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>&#8594;</button>
          </div>
        </div>

        <div style={{ marginTop: '10px', display: 'flex', gap: '20px', alignItems: 'center', fontSize: '11px' }}>
          <span style={{ color: workerReady ? '#4ade80' : '#f87171' }}>
            Worker: {workerReady ? 'Ready' : 'Loading...'}
          </span>
          <span style={{ color: lodWorkerReady ? '#4ade80' : '#f87171' }}>
            LOD: {lodWorkerReady ? 'Ready' : 'Loading...'}
          </span>
          <span style={{ color: wsConnected ? '#4ade80' : '#f87171' }}>
            WS: {wsConnected ? 'Binary' : 'Disconnected'}
          </span>
          <span style={{ color: '#ccc' }}>
            Region: {viewportRef.current.chrom}:{viewportRef.current.start.toLocaleString()}-{viewportRef.current.end.toLocaleString()}
          </span>
          <span style={{ color: '#888' }}>
            {status}
          </span>
          {isComputing && (
            <span style={{ color: '#fbbf24' }}>
              &#9889; Computing...
            </span>
          )}
          {isPrecomputingLOD && (
            <span style={{ color: '#a78bfa' }}>
              &#8635; Precomputing LOD...
            </span>
          )}
          {sequenceBufferRef.current && (
            <span style={{ color: '#60a5fa', fontSize: '10px' }}>
              Buffer: {(sequenceBufferRef.current.byteLength / 1024).toFixed(0)}KB
            </span>
          )}
          {rendererType === 'webgl' && (
            <span style={{ color: fps >= 50 ? '#4ade80' : fps >= 30 ? '#fbbf24' : '#f87171', fontWeight: 'bold' }}>
              {fps} FPS
            </span>
          )}
          <span style={{ color: '#9ca3af' }}>
            LOD Lv.{currentLOD}
          </span>
        </div>

        {streamingProgress > 0 && streamingProgress < 100 && (
          <div style={{ marginTop: '10px', background: '#333', height: '6px', borderRadius: '3px', overflow: 'hidden' }}>
            <div style={{ width: `${streamingProgress}%`, height: '100%', background: '#4a90d9', transition: 'width 0.1s' }} />
          </div>
        )}
      </div>

      <div style={{ position: 'relative', height: height - 80 }}>
        <canvas
          ref={canvasRef}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseLeave}
          style={{
            cursor: 'grab',
            display: 'block',
            background: '#0f0f1e',
          }}
        />

        {isLoading && (
          <div style={{
            position: 'absolute',
            top: 0, left: 0, right: 0, bottom: 0,
            background: 'rgba(15, 15, 30, 0.9)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'white',
            flexDirection: 'column',
            gap: '10px',
          }}>
            <div style={{ fontSize: '18px' }}>Loading Genome Viewer...</div>
            <div style={{ fontSize: '14px', color: '#888' }}>{status}</div>
          </div>
        )}
      </div>

      <div className="viewer-legend" style={{ padding: '10px', background: '#1a1a2e', borderTop: '1px solid #333', display: 'flex', gap: '20px', fontSize: '11px' }}>
        <span><span style={{ display: 'inline-block', width: '12px', height: '12px', background: '#00FF00', marginRight: '4px' }}></span> A</span>
        <span><span style={{ display: 'inline-block', width: '12px', height: '12px', background: '#0000FF', marginRight: '4px' }}></span> C</span>
        <span><span style={{ display: 'inline-block', width: '12px', height: '12px', background: '#FFA500', marginRight: '4px' }}></span> G</span>
        <span><span style={{ display: 'inline-block', width: '12px', height: '12px', background: '#FF0000', marginRight: '4px' }}></span> T</span>
        <span><span style={{ display: 'inline-block', width: '12px', height: '12px', background: '#6699cc', marginRight: '4px' }}></span> Fwd</span>
        <span><span style={{ display: 'inline-block', width: '12px', height: '12px', background: '#cc6666', marginRight: '4px' }}></span> Rev</span>
        <span style={{ marginLeft: 'auto', color: '#888' }}>Scroll to zoom &#8226; Drag to pan &#8226; {rendererType.toUpperCase()} acceleration</span>
      </div>
    </div>
  );
};
