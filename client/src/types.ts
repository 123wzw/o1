export interface AlignmentResult {
  score: number;
  query_start: number;
  query_end: number;
  ref_start: number;
  ref_end: number;
  identity: number;
}

export interface AlignmentRegion {
  query_pos: number;
  ref_pos: number;
  matches: number;
  mismatches: number;
  insertions: number;
  deletions: number;
}

export interface PileupEntry {
  position: number;
  depth: number;
  matches: number;
  mismatches: number;
  a: number;
  c: number;
  g: number;
  t: number;
  n: number;
  deletions: number;
  insertions: number;
}

export interface CoverageTrack {
  start: number;
  end: number;
  data: PileupEntry[];
  max_depth: number;
}

export interface SamAlignment {
  qname: string;
  flag: number;
  rname: string;
  pos: number;
  mapq: string;
  cigar: string;
  rnext: string;
  pnext: string;
  tlen: string;
  seq: string;
  qual: string;
  is_mapped: boolean;
  is_reverse: boolean;
}

export interface FastaSequence {
  id: string;
  sequence: string;
}

export interface Viewport {
  chrom: string;
  start: number;
  end: number;
  pixelWidth: number;
}

export interface BaseColor {
  A: string;
  C: string;
  G: string;
  T: string;
  N: string;
  [key: string]: string;
}

export const BASE_COLORS: BaseColor = {
  A: '#00FF00',
  C: '#0000FF',
  G: '#FFA500',
  T: '#FF0000',
  N: '#808080',
};

export interface WebSocketMessage {
  type: string;
  payload?: any;
}

export interface StreamChunk {
  chrom: string;
  start: number;
  end: number;
  sequence: string;
  chunkIndex: number;
  totalChunks: number;
}
