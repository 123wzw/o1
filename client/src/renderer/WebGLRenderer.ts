import { CoverageTrack, PileupEntry, SamAlignment, Viewport } from '../types';

const BASE_COLOR_ARRAYS: Record<string, [number, number, number, number]> = {
  A: [0.0, 1.0, 0.0, 1.0],
  C: [0.0, 0.0, 1.0, 1.0],
  G: [1.0, 0.65, 0.0, 1.0],
  T: [1.0, 0.0, 0.0, 1.0],
  N: [0.5, 0.5, 0.5, 1.0],
};

function baseToColor(base: string): [number, number, number, number] {
  const upper = base.toUpperCase();
  return BASE_COLOR_ARRAYS[upper] || BASE_COLOR_ARRAYS.N;
}

function hexToRgb(hex: string): [number, number, number, number] {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (result) {
    return [
      parseInt(result[1], 16) / 255,
      parseInt(result[2], 16) / 255,
      parseInt(result[3], 16) / 255,
      1.0,
    ];
  }
  return [0.5, 0.5, 0.5, 1.0];
}

export interface LODLevel {
  level: number;
  maxBasesPerPixel: number;
  showBaseLabels: boolean;
  showIndividualBases: boolean;
  showAlignmentDetails: boolean;
  coverageSampling: number;
}

export const LOD_LEVELS: LODLevel[] = [
  { level: 0, maxBasesPerPixel: 0.5, showBaseLabels: true, showIndividualBases: true, showAlignmentDetails: true, coverageSampling: 1 },
  { level: 1, maxBasesPerPixel: 5, showBaseLabels: false, showIndividualBases: true, showAlignmentDetails: true, coverageSampling: 1 },
  { level: 2, maxBasesPerPixel: 50, showBaseLabels: false, showIndividualBases: false, showAlignmentDetails: false, coverageSampling: 4 },
  { level: 3, maxBasesPerPixel: 500, showBaseLabels: false, showIndividualBases: false, showAlignmentDetails: false, coverageSampling: 16 },
  { level: 4, maxBasesPerPixel: 5000, showBaseLabels: false, showIndividualBases: false, showAlignmentDetails: false, coverageSampling: 64 },
];

export interface CullingTile {
  x: number;
  width: number;
  start: number;
  end: number;
  visible: boolean;
}

export class SpatialIndex {
  private tiles: CullingTile[] = [];
  private tileSize: number = 100;

  build(regionStart: number, regionEnd: number, pixelWidth: number): void {
    this.tiles = [];
    const basesPerPixel = (regionEnd - regionStart) / pixelWidth;
    const basesPerTile = basesPerPixel * this.tileSize;

    for (let i = 0; i < pixelWidth; i += this.tileSize) {
      const tileStart = regionStart + (i / pixelWidth) * (regionEnd - regionStart);
      const tileEnd = regionStart + ((i + this.tileSize) / pixelWidth) * (regionEnd - regionStart);
      this.tiles.push({
        x: i,
        width: Math.min(this.tileSize, pixelWidth - i),
        start: Math.floor(tileStart),
        end: Math.ceil(tileEnd),
        visible: true,
      });
    }
  }

  queryVisible(start: number, end: number): CullingTile[] {
    return this.tiles.filter(tile =>
      tile.end >= start && tile.start <= end
    );
  }

  getTileCount(): number {
    return this.tiles.length;
  }
}

export interface BakedDrawCall {
  vertices: Float32Array;
  colors: Float32Array;
  count: number;
}

export class WebGLRenderer {
  private gl: WebGL2RenderingContext;
  private canvas: HTMLCanvasElement;
  private viewport: Viewport;
  private dpr: number;
  private program: WebGLProgram | null = null;
  private textProgram: WebGLProgram | null = null;
  private posBuffer: WebGLBuffer | null = null;
  private colorBuffer: WebGLBuffer | null = null;
  private spatialIndex: SpatialIndex = new SpatialIndex();
  private currentLOD: LODLevel = LOD_LEVELS[0];
  private frameCount: number = 0;
  private lastFpsTime: number = 0;
  private fps: number = 0;

  readonly options = {
    showCoverage: true,
    showAlignments: true,
    showReference: true,
    coverageHeight: 100,
    alignmentHeight: 12,
    referenceHeight: 20,
    gapHeight: 10,
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL 2.0 not supported');
    this.gl = gl;
    this.viewport = { chrom: 'chr1', start: 0, end: 1000, pixelWidth: 800 };
    this.dpr = window.devicePixelRatio || 1;
    this.initShaders();
    this.initBuffers();
  }

  private initShaders(): void {
    const gl = this.gl;

    const vertexShader = this.compileShader(gl.VERTEX_SHADER, `#version 300 es
      in vec2 a_position;
      in vec4 a_color;
      uniform vec2 u_resolution;
      out vec4 v_color;
      void main() {
        vec2 clipSpace = (a_position / u_resolution) * 2.0 - 1.0;
        gl_Position = vec4(clipSpace * vec2(1, -1), 0, 1);
        v_color = a_color;
      }
    `);

    const fragmentShader = this.compileShader(gl.FRAGMENT_SHADER, `#version 300 es
      precision mediump float;
      in vec4 v_color;
      out vec4 outColor;
      void main() {
        outColor = v_color;
      }
    `);

    this.program = gl.createProgram();
    if (!this.program || !vertexShader || !fragmentShader) return;
    gl.attachShader(this.program, vertexShader);
    gl.attachShader(this.program, fragmentShader);
    gl.linkProgram(this.program);
  }

  private compileShader(type: number, source: string): WebGLShader | null {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error('Shader compile error:', gl.getShaderInfoLog(shader));
      return null;
    }
    return shader;
  }

  private initBuffers(): void {
    const gl = this.gl;
    this.posBuffer = gl.createBuffer();
    this.colorBuffer = gl.createBuffer();
  }

  setViewport(viewport: Viewport): void {
    this.viewport = viewport;
    this.updateLOD();
    this.spatialIndex.build(viewport.start, viewport.end, viewport.pixelWidth);
  }

  getViewport(): Viewport {
    return { ...this.viewport };
  }

  private updateLOD(): void {
    const basesPerPixel = (this.viewport.end - this.viewport.start) / this.viewport.pixelWidth;
    for (let i = LOD_LEVELS.length - 1; i >= 0; i--) {
      if (basesPerPixel <= LOD_LEVELS[i].maxBasesPerPixel) {
        this.currentLOD = LOD_LEVELS[i];
        return;
      }
    }
    this.currentLOD = LOD_LEVELS[LOD_LEVELS.length - 1];
  }

  getCurrentLOD(): LODLevel {
    return this.currentLOD;
  }

  resize(width: number, height: number): void {
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = width * this.dpr;
    this.canvas.height = height * this.dpr;
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.viewport.pixelWidth = width;
  }

  getFPS(): number {
    return this.fps;
  }

  private beginFrame(): void {
    const gl = this.gl;
    gl.clearColor(0.06, 0.06, 0.12, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  private drawBatches(vertices: Float32Array, colors: Float32Array): void {
    if (vertices.length === 0) return;

    const gl = this.gl;
    const program = this.program;
    if (!program) return;

    gl.useProgram(program);

    const posLoc = gl.getAttribLocation(program, 'a_position');
    const colorLoc = gl.getAttribLocation(program, 'a_color');
    const resLoc = gl.getUniformLocation(program, 'u_resolution');

    gl.uniform2f(resLoc, this.canvas.width, this.canvas.height);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.colorBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(colorLoc);
    gl.vertexAttribPointer(colorLoc, 4, gl.FLOAT, false, 0, 0);

    gl.drawArrays(gl.TRIANGLES, 0, vertices.length / 2);
  }

  render(
    coverage: CoverageTrack | null,
    alignments: SamAlignment[],
    reference: string
  ): void {
    const startTime = performance.now();
    this.beginFrame();

    let y = 0;
    const allVertices: number[] = [];
    const allColors: number[] = [];

    if (this.options.showCoverage && coverage) {
      this.bakeCoverage(coverage, y, allVertices, allColors);
      y += this.options.coverageHeight + this.options.gapHeight;
    }

    if (this.options.showAlignments) {
      this.bakeAlignments(alignments, y, allVertices, allColors);
      y += this.options.alignmentHeight * Math.min(alignments.length, 50) + this.options.gapHeight;
    }

    if (this.options.showReference) {
      this.bakeReference(reference, y, allVertices, allColors);
    }

    this.drawBatches(new Float32Array(allVertices), new Float32Array(allColors));

    this.frameCount++;
    const now = performance.now();
    if (now - this.lastFpsTime > 1000) {
      this.fps = Math.round((this.frameCount * 1000) / (now - this.lastFpsTime));
      this.frameCount = 0;
      this.lastFpsTime = now;
    }

    const totalTime = performance.now() - startTime;
    if (totalTime > 16) {
      console.warn(`Frame took ${totalTime.toFixed(1)}ms (target < 16ms for 60fps)`);
    }
  }

  private bakeCoverage(
    coverage: CoverageTrack,
    y: number,
    outVertices: number[],
    outColors: number[]
  ): void {
    const { start, end, data, max_depth } = coverage;
    const width = this.viewport.pixelWidth;
    const height = this.options.coverageHeight;
    const regionLength = end - start;
    const basesPerPixel = regionLength / width;
    const maxDepth = Math.max(max_depth, 1);
    const sampling = this.currentLOD.coverageSampling;

    this.bakeRect(0, y, width, height, [0.1, 0.1, 0.18, 1], outVertices, outColors);

    const gridColor = [0.2, 0.2, 0.33, 1];
    for (let i = 0; i <= 4; i++) {
      const lineY = y + (height / 4) * i;
      this.bakeLine(0, lineY, width, lineY, gridColor, outVertices, outColors);
    }

    const visibleTiles = this.spatialIndex.queryVisible(start, end);

    for (const tile of visibleTiles) {
      if (!tile.visible) continue;

      for (let px = tile.x; px < tile.x + tile.width; px += sampling) {
        const regionStart = Math.floor((px / width) * regionLength);
        const regionEnd = Math.floor(((px + sampling) / width) * regionLength);

        let totalDepth = 0;
        let baseCounts = { a: 0, c: 0, g: 0, t: 0, n: 0 };
        let count = 0;

        for (let i = regionStart; i < regionEnd && i < data.length; i++) {
          const entry = data[i];
          if (entry) {
            totalDepth += entry.depth;
            baseCounts.a += entry.a;
            baseCounts.c += entry.c;
            baseCounts.g += entry.g;
            baseCounts.t += entry.t;
            baseCounts.n += entry.n;
            count++;
          }
        }

        if (count > 0) {
          const avgDepth = totalDepth / count;
          const barHeight = (avgDepth / maxDepth) * height;
          const barY = y + height - barHeight;
          const barWidth = Math.max(1, sampling);

          const baseTotal = baseCounts.a + baseCounts.c + baseCounts.g + baseCounts.t + baseCounts.n;
          if (baseTotal > 0) {
            let currentY = barY;
            const bases = [
              { key: 'a' as const, color: [0.0, 1.0, 0.0, 1.0] },
              { key: 'c' as const, color: [0.0, 0.0, 1.0, 1.0] },
              { key: 'g' as const, color: [1.0, 0.65, 0.0, 1.0] },
              { key: 't' as const, color: [1.0, 0.0, 0.0, 1.0] },
              { key: 'n' as const, color: [0.5, 0.5, 0.5, 1.0] },
            ];

            for (const base of bases) {
              const proportion = baseCounts[base.key] / baseTotal;
              const segmentHeight = barHeight * proportion;
              if (segmentHeight > 0.5) {
                this.bakeRect(px * this.dpr, currentY * this.dpr, barWidth * this.dpr, segmentHeight * this.dpr, base.color, outVertices, outColors);
                currentY += segmentHeight;
              }
            }
          } else {
            this.bakeRect(px * this.dpr, barY * this.dpr, barWidth * this.dpr, barHeight * this.dpr, [0.29, 0.56, 0.85, 1.0], outVertices, outColors);
          }
        }
      }
    }
  }

  private bakeAlignments(
    alignments: SamAlignment[],
    y: number,
    outVertices: number[],
    outColors: number[]
  ): void {
    const width = this.viewport.pixelWidth;
    const regionLength = this.viewport.end - this.viewport.start;
    const basesPerPixel = regionLength / width;
    const rowHeight = this.options.alignmentHeight;
    const showDetails = this.currentLOD.showAlignmentDetails;

    this.bakeRect(0, y, width, rowHeight * Math.min(alignments.length, 50), [0.06, 0.06, 0.12, 1], outVertices, outColors);

    const visibleAlignments = alignments
      .filter(al => al.is_mapped)
      .slice(0, 50);

    const bgFwd = [0.4, 0.6, 0.8, 1.0];
    const bgRev = [0.8, 0.4, 0.4, 1.0];

    for (let rowIndex = 0; rowIndex < visibleAlignments.length; rowIndex++) {
      const alignment = visibleAlignments[rowIndex];
      const alStart = alignment.pos - this.viewport.start;
      const alEnd = alStart + alignment.seq.length;

      if (alEnd < 0 || alStart > regionLength) continue;

      const pxStart = Math.max(0, (alStart / basesPerPixel) * this.dpr);
      const pxEnd = Math.min(width * this.dpr, (alEnd / basesPerPixel) * this.dpr);
      const pxWidth = pxEnd - pxStart;

      const rowY = (y + rowIndex * rowHeight + 1) * this.dpr;
      const barHeight = (rowHeight - 2) * this.dpr;

      const bgColor = alignment.is_reverse ? bgRev : bgFwd;
      this.bakeRect(pxStart, rowY, pxWidth, barHeight, bgColor, outVertices, outColors);

      if (showDetails && pxWidth > alignment.seq.length * 0.5 * this.dpr) {
        const seq = alignment.seq;
        for (let i = 0; i < seq.length; i++) {
          const basePx = pxStart + (i / basesPerPixel) * this.dpr;
          const baseWidth = Math.max(this.dpr, (1 / basesPerPixel) * this.dpr);
          const color = baseToColor(seq[i]);
          this.bakeRect(basePx, rowY, baseWidth, barHeight, color, outVertices, outColors);
        }
      }
    }
  }

  private bakeReference(
    reference: string,
    y: number,
    outVertices: number[],
    outColors: number[]
  ): void {
    const width = this.viewport.pixelWidth;
    const height = this.options.referenceHeight;
    const regionLength = this.viewport.end - this.viewport.start;
    const basesPerPixel = regionLength / width;
    const showBases = this.currentLOD.showIndividualBases;

    this.bakeRect(0, y, width, height, [0.1, 0.1, 0.18, 1], outVertices, outColors);

    if (basesPerPixel < 1 && showBases) {
      for (let i = 0; i < reference.length; i++) {
        const px = (i / basesPerPixel) * this.dpr;
        const baseWidth = Math.max(this.dpr, (1 / basesPerPixel) * this.dpr);
        if (px >= 0 && px < width * this.dpr) {
          const color = baseToColor(reference[i]);
          this.bakeRect(px, (y + 2) * this.dpr, baseWidth, (height - 4) * this.dpr, color, outVertices, outColors);
        }
      }
    } else {
      const visibleTiles = this.spatialIndex.queryVisible(0, reference.length);
      for (const tile of visibleTiles) {
        for (let px = tile.x; px < tile.x + tile.width; px++) {
          const regionStart = Math.floor((px / width) * regionLength);
          const regionEnd = Math.floor(((px + 1) / width) * regionLength);

          const baseCounts: Record<string, number> = {};
          for (let i = regionStart; i < regionEnd && i < reference.length; i++) {
            const base = reference[i].toUpperCase();
            if ('ACGTN'.includes(base)) {
              baseCounts[base] = (baseCounts[base] || 0) + 1;
            }
          }

          const maxBase = Object.entries(baseCounts).sort((a, b) => b[1] - a[1])[0];
          if (maxBase) {
            const color = baseToColor(maxBase[0]);
            this.bakeRect(px * this.dpr, (y + 2) * this.dpr, this.dpr, (height - 4) * this.dpr, color, outVertices, outColors);
          }
        }
      }
    }
  }

  private bakeRect(
    x: number, y: number, w: number, h: number,
    color: number[],
    outVertices: number[], outColors: number[]
  ): void {
    const x2 = x + w;
    const y2 = y + h;

    outVertices.push(x, y, x2, y, x, y2);
    outVertices.push(x2, y, x2, y2, x, y2);

    for (let i = 0; i < 6; i++) {
      outColors.push(...color);
    }
  }

  private bakeLine(
    x1: number, y1: number, x2: number, y2: number,
    color: number[],
    outVertices: number[], outColors: number[]
  ): void {
    const thickness = 0.5 * this.dpr;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.sqrt(dx * dx + dy * dy);
    const nx = -dy / len * thickness;
    const ny = dx / len * thickness;

    outVertices.push(x1 + nx, y1 + ny, x2 + nx, y2 + ny, x1 - nx, y1 - ny);
    outVertices.push(x2 + nx, y2 + ny, x2 - nx, y2 - ny, x1 - nx, y1 - ny);

    for (let i = 0; i < 6; i++) {
      outColors.push(...color);
    }
  }

  getPositionAtPixel(px: number): number {
    const regionLength = this.viewport.end - this.viewport.start;
    return this.viewport.start + Math.floor((px / this.viewport.pixelWidth) * regionLength);
  }

  getPixelAtPosition(pos: number): number {
    const regionLength = this.viewport.end - this.viewport.start;
    return ((pos - this.viewport.start) / regionLength) * this.viewport.pixelWidth;
  }

  dispose(): void {
    const gl = this.gl;
    if (this.program) gl.deleteProgram(this.program);
    if (this.posBuffer) gl.deleteBuffer(this.posBuffer);
    if (this.colorBuffer) gl.deleteBuffer(this.colorBuffer);
    const ext = gl.getExtension('WEBGL_lose_context');
    if (ext) ext.loseContext();
  }
}
