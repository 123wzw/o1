import { CoverageTrack, PileupEntry, BASE_COLORS, Viewport, SamAlignment } from '../types';

const VALID_BASES = /^[ACGTNacgtn]$/;

function sanitizeSequence(seq: string): string {
  let result = '';
  for (let i = 0; i < seq.length; i++) {
    const ch = seq[i];
    if (VALID_BASES.test(ch)) {
      result += ch.toUpperCase();
    } else if (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) {
      continue;
    } else {
      const code = ch.charCodeAt(0);
      if (code > 127) {
        continue;
      }
      result += 'N';
    }
  }
  return result;
}

function safeBaseColor(base: string): string {
  const upper = base.toUpperCase();
  if (upper in BASE_COLORS) {
    return BASE_COLORS[upper];
  }
  return BASE_COLORS.N;
}

export interface RenderOptions {
  showCoverage: boolean;
  showAlignments: boolean;
  showReference: boolean;
  coverageHeight: number;
  alignmentHeight: number;
  referenceHeight: number;
  gapHeight: number;
}

const DEFAULT_OPTIONS: RenderOptions = {
  showCoverage: true,
  showAlignments: true,
  showReference: true,
  coverageHeight: 100,
  alignmentHeight: 12,
  referenceHeight: 20,
  gapHeight: 10,
};

export class GenomeRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private options: RenderOptions;
  private viewport: Viewport;
  private dpr: number;
  private sanitizedRefCache: string = '';

  constructor(canvas: HTMLCanvasElement, options?: Partial<RenderOptions>) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to get 2D context');
    this.ctx = ctx;
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.viewport = { chrom: 'chr1', start: 0, end: 1000, pixelWidth: 800 };
    this.dpr = window.devicePixelRatio || 1;
  }

  setViewport(viewport: Viewport): void {
    this.viewport = viewport;
  }

  getViewport(): Viewport {
    return { ...this.viewport };
  }

  setOptions(options: Partial<RenderOptions>): void {
    this.options = { ...this.options, ...options };
  }

  resize(width: number, height: number): void {
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = width * this.dpr;
    this.canvas.height = height * this.dpr;
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.viewport.pixelWidth = width;
  }

  getTotalHeight(): number {
    let height = 0;
    if (this.options.showCoverage) height += this.options.coverageHeight + this.options.gapHeight;
    if (this.options.showAlignments) height += this.options.alignmentHeight * 50 + this.options.gapHeight;
    if (this.options.showReference) height += this.options.referenceHeight;
    return height;
  }

  clear(): void {
    this.ctx.clearRect(0, 0, this.canvas.width / this.dpr, this.canvas.height / this.dpr);
  }

  render(
    coverage: CoverageTrack | null,
    alignments: SamAlignment[],
    reference: string
  ): void {
    this.clear();
    this.sanitizedRefCache = sanitizeSequence(reference);

    let y = 0;

    if (this.options.showCoverage && coverage) {
      this.renderCoverage(coverage, y);
      y += this.options.coverageHeight + this.options.gapHeight;
    }

    if (this.options.showAlignments) {
      this.renderAlignments(alignments, y);
      y += this.options.alignmentHeight * Math.min(alignments.length, 50) + this.options.gapHeight;
    }

    if (this.options.showReference) {
      this.renderReference(this.sanitizedRefCache, y);
    }
  }

  renderFromBuffer(
    coverage: CoverageTrack | null,
    alignments: SamAlignment[],
    sequenceBuffer: ArrayBuffer
  ): void {
    const decoder = new TextDecoder('ascii', { fatal: false });
    const rawSeq = decoder.decode(new Uint8Array(sequenceBuffer));
    const sanitized = sanitizeSequence(rawSeq);
    this.render(coverage, alignments, sanitized);
  }

  private renderCoverage(coverage: CoverageTrack, y: number): void {
    const { start, end, data, max_depth } = coverage;
    const width = this.viewport.pixelWidth;
    const height = this.options.coverageHeight;
    const regionLength = end - start;
    const basePerPixel = regionLength / width;

    this.ctx.fillStyle = '#1a1a2e';
    this.ctx.fillRect(0, y, width, height);

    this.ctx.strokeStyle = '#333355';
    this.ctx.lineWidth = 0.5;
    for (let i = 0; i <= 4; i++) {
      const lineY = y + (height / 4) * i;
      this.ctx.beginPath();
      this.ctx.moveTo(0, lineY);
      this.ctx.lineTo(width, lineY);
      this.ctx.stroke();
    }

    const maxDepth = Math.max(max_depth, 1);

    for (let px = 0; px < width; px++) {
      const regionStart = Math.floor(px * basePerPixel);
      const regionEnd = Math.floor((px + 1) * basePerPixel);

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

        const baseTotal = baseCounts.a + baseCounts.c + baseCounts.g + baseCounts.t + baseCounts.n;
        if (baseTotal > 0) {
          let currentY = barY;

          const bases = ['a', 'c', 'g', 't', 'n'] as const;
          for (const base of bases) {
            const proportion = baseCounts[base] / baseTotal;
            const segmentHeight = barHeight * proportion;
            if (segmentHeight > 0) {
              this.ctx.fillStyle = BASE_COLORS[base.toUpperCase()];
              this.ctx.fillRect(px, currentY, 1, segmentHeight);
              currentY += segmentHeight;
            }
          }
        } else {
          this.ctx.fillStyle = '#4a90d9';
          this.ctx.fillRect(px, barY, 1, barHeight);
        }
      }
    }

    this.ctx.fillStyle = '#ffffff';
    this.ctx.font = '10px monospace';
    this.ctx.fillText(`Max: ${maxDepth}`, 5, y + 15);
    this.ctx.fillText(`Coverage`, 5, y + height - 5);
  }

  private renderAlignments(alignments: SamAlignment[], y: number): void {
    const width = this.viewport.pixelWidth;
    const regionLength = this.viewport.end - this.viewport.start;
    const basePerPixel = regionLength / width;
    const rowHeight = this.options.alignmentHeight;

    this.ctx.fillStyle = '#0f0f1e';
    this.ctx.fillRect(0, y, width, rowHeight * Math.min(alignments.length, 50));

    const visibleAlignments = alignments
      .filter(al => al.is_mapped)
      .slice(0, 50);

    visibleAlignments.forEach((alignment, rowIndex) => {
      const sanitizedSeq = sanitizeSequence(alignment.seq);
      const alStart = alignment.pos - this.viewport.start;
      const alEnd = alStart + sanitizedSeq.length;

      const pxStart = Math.max(0, alStart / basePerPixel);
      const pxEnd = Math.min(width, alEnd / basePerPixel);
      const pxWidth = pxEnd - pxStart;

      const rowY = y + rowIndex * rowHeight + 1;

      this.ctx.fillStyle = alignment.is_reverse ? '#cc6666' : '#6699cc';
      this.ctx.fillRect(pxStart, rowY, pxWidth, rowHeight - 2);

      if (pxWidth > sanitizedSeq.length * 0.5) {
        for (let i = 0; i < sanitizedSeq.length; i++) {
          const base = sanitizedSeq[i];
          const basePx = pxStart + (i / basePerPixel);
          const baseWidth = 1 / basePerPixel;

          if (basePx >= 0 && basePx + baseWidth <= width) {
            this.ctx.fillStyle = safeBaseColor(base);
            this.ctx.fillRect(basePx, rowY, Math.max(1, baseWidth), rowHeight - 2);
          }
        }
      }

      const arrowX = alignment.is_reverse ? pxStart + 2 : pxEnd - 6;
      this.ctx.fillStyle = '#ffffff';
      this.ctx.beginPath();
      if (alignment.is_reverse) {
        this.ctx.moveTo(arrowX, rowY + rowHeight / 2 - 3);
        this.ctx.lineTo(arrowX - 4, rowY + rowHeight / 2);
        this.ctx.lineTo(arrowX, rowY + rowHeight / 2 + 3);
      } else {
        this.ctx.moveTo(arrowX, rowY + rowHeight / 2 - 3);
        this.ctx.lineTo(arrowX + 4, rowY + rowHeight / 2);
        this.ctx.lineTo(arrowX, rowY + rowHeight / 2 + 3);
      }
      this.ctx.fill();
    });

    this.ctx.fillStyle = '#ffffff';
    this.ctx.font = '10px monospace';
    this.ctx.fillText(`Alignments: ${visibleAlignments.length}`, 5, y + rowHeight * Math.min(visibleAlignments.length, 50) - 5);
  }

  private renderReference(reference: string, y: number): void {
    const width = this.viewport.pixelWidth;
    const height = this.options.referenceHeight;
    const regionLength = this.viewport.end - this.viewport.start;
    const basePerPixel = regionLength / width;

    this.ctx.fillStyle = '#1a1a2e';
    this.ctx.fillRect(0, y, width, height);

    if (basePerPixel < 1) {
      for (let i = 0; i < reference.length; i++) {
        const base = reference[i];
        const px = i / basePerPixel;
        const baseWidth = 1 / basePerPixel;

        if (px >= 0 && px < width) {
          this.ctx.fillStyle = safeBaseColor(base);
          this.ctx.fillRect(px, y + 2, Math.max(1, baseWidth), height - 4);

          if (baseWidth >= 8) {
            this.ctx.fillStyle = '#ffffff';
            this.ctx.font = '10px monospace';
            this.ctx.textAlign = 'center';
            this.ctx.fillText(base, px + baseWidth / 2, y + height - 5);
            this.ctx.textAlign = 'left';
          }
        }
      }
    } else {
      for (let px = 0; px < width; px++) {
        const regionStart = Math.floor(px * basePerPixel);
        const regionEnd = Math.floor((px + 1) * basePerPixel);

        const baseCounts: Record<string, number> = {};
        for (let i = regionStart; i < regionEnd && i < reference.length; i++) {
          const base = reference[i];
          if (VALID_BASES.test(base)) {
            const upper = base.toUpperCase();
            baseCounts[upper] = (baseCounts[upper] || 0) + 1;
          }
        }

        const maxBase = Object.entries(baseCounts).sort((a, b) => b[1] - a[1])[0];
        if (maxBase) {
          this.ctx.fillStyle = BASE_COLORS[maxBase[0]] || BASE_COLORS.N;
          this.ctx.fillRect(px, y + 2, 1, height - 4);
        }
      }
    }

    this.ctx.fillStyle = '#ffffff';
    this.ctx.font = '10px monospace';
    this.ctx.fillText(`Reference: ${this.viewport.chrom}:${this.viewport.start}-${this.viewport.end}`, 5, y + height - 5);
  }

  getPositionAtPixel(px: number): number {
    const regionLength = this.viewport.end - this.viewport.start;
    return this.viewport.start + Math.floor((px / this.viewport.pixelWidth) * regionLength);
  }

  getPixelAtPosition(pos: number): number {
    const regionLength = this.viewport.end - this.viewport.start;
    return ((pos - this.viewport.start) / regionLength) * this.viewport.pixelWidth;
  }

  renderRuler(y: number = 0): void {
    const width = this.viewport.pixelWidth;
    const regionLength = this.viewport.end - this.viewport.start;

    this.ctx.fillStyle = '#2a2a4e';
    this.ctx.fillRect(0, y, width, 20);

    const targetTicks = 10;
    const rawInterval = regionLength / targetTicks;
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawInterval)));
    const normalized = rawInterval / magnitude;
    let interval: number;
    if (normalized < 2) interval = magnitude;
    else if (normalized < 5) interval = 2 * magnitude;
    else interval = 5 * magnitude;

    const firstTick = Math.ceil(this.viewport.start / interval) * interval;

    this.ctx.strokeStyle = '#666688';
    this.ctx.lineWidth = 1;
    this.ctx.fillStyle = '#cccccc';
    this.ctx.font = '9px monospace';

    for (let pos = firstTick; pos < this.viewport.end; pos += interval) {
      const px = this.getPixelAtPosition(pos);

      this.ctx.beginPath();
      this.ctx.moveTo(px, y + 15);
      this.ctx.lineTo(px, y + 20);
      this.ctx.stroke();

      const label = this.formatPosition(pos);
      this.ctx.fillText(label, px + 2, y + 12);
    }

    this.ctx.strokeStyle = '#444466';
    this.ctx.beginPath();
    this.ctx.moveTo(0, y + 20);
    this.ctx.lineTo(width, y + 20);
    this.ctx.stroke();
  }

  private formatPosition(pos: number): string {
    if (pos >= 1000000) {
      return (pos / 1000000).toFixed(2) + 'M';
    } else if (pos >= 1000) {
      return (pos / 1000).toFixed(1) + 'K';
    }
    return pos.toString();
  }
}
