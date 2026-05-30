import express from 'express';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import cors from 'cors';
import path from 'path';
import fs from 'fs';

const BINARY_FRAME_MAGIC = 0x474E4F4D;
const FRAME_TYPE_STREAM_START = 0x01;
const FRAME_TYPE_STREAM_CHUNK = 0x02;
const FRAME_TYPE_STREAM_END = 0x03;
const FRAME_TYPE_BINARY_COMPLETE = 0x04;

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

app.use('/wasm', express.static(path.join(__dirname, '../wasm')));
app.use(express.static(path.join(__dirname, '../client/dist')));

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

interface FastaIndex {
  name: string;
  length: number;
  offset: number;
  lineBases: number;
  lineWidth: number;
}

interface GenomeFile {
  path: string;
  index?: FastaIndex[];
}

const genomeFiles = new Map<string, GenomeFile>();
const CHUNK_SIZE = 64 * 1024;

function buildBinaryFrame(
  frameType: number,
  chrom: string,
  start: number,
  end: number,
  chunkIndex: number,
  totalChunks: number,
  payload: Buffer
): Buffer {
  const chromBuf = Buffer.from(chrom, 'ascii');
  const chromLen = chromBuf.length;
  const payloadLen = chromLen + payload.length;
  const headerSize = 36;

  const frame = Buffer.alloc(headerSize + payloadLen);
  frame.writeUInt32BE(BINARY_FRAME_MAGIC, 0);
  frame.writeUInt8(frameType, 4);
  frame.writeUInt32LE(chromLen, 5);
  frame.writeUInt32LE(start, 9);
  frame.writeUInt32LE(end, 13);
  frame.writeUInt32LE(chunkIndex, 17);
  frame.writeUInt32LE(totalChunks, 21);
  frame.writeUInt32LE(payloadLen, 25);

  chromBuf.copy(frame, headerSize);
  payload.copy(frame, headerSize + chromLen);

  return frame;
}

function parseFai(faiPath: string): FastaIndex[] | undefined {
  try {
    const content = fs.readFileSync(faiPath, 'utf-8');
    return content.split('\n')
      .filter(line => line.trim())
      .map(line => {
        const [name, length, offset, lineBases, lineWidth] = line.split('\t');
        return {
          name,
          length: parseInt(length),
          offset: parseInt(offset),
          lineBases: parseInt(lineBases),
          lineWidth: parseInt(lineWidth),
        };
      });
  } catch {
    return undefined;
  }
}

function extractSequenceBuffer(
  filePath: string,
  index: FastaIndex,
  start: number,
  end: number
): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const startLine = Math.floor(start / index.lineBases);
    const startOffset = start % index.lineBases;
    const endLine = Math.floor(end / index.lineBases);
    const endOffset = end % index.lineBases;

    const fileStart = index.offset + startLine * index.lineWidth + startOffset;
    const fileEnd = index.offset + endLine * index.lineWidth + endOffset;
    const length = fileEnd - fileStart;

    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, fileStart);

    const filtered = Buffer.alloc(length);
    let writePos = 0;
    for (let i = 0; i < length; i++) {
      const byte = buffer[i];
      if (byte !== 0x0A && byte !== 0x0D) {
        filtered[writePos++] = byte;
      }
    }

    return filtered.subarray(0, writePos);
  } finally {
    fs.closeSync(fd);
  }
}

interface WSMessage {
  type: string;
  payload?: any;
}

interface RegionRequest {
  fileId: string;
  chrom: string;
  start: number;
  end: number;
}

function sendJson(ws: WebSocket, type: string, payload: any): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, payload }));
  }
}

wss.on('connection', (ws: WebSocket) => {
  console.log('Client connected');

  ws.on('message', (data, isBinary) => {
    try {
      const message: WSMessage = JSON.parse(data.toString());

      switch (message.type) {
        case 'register_file':
          handleRegisterFile(ws, message.payload);
          break;
        case 'get_sequence':
          handleGetSequence(ws, message.payload);
          break;
        case 'get_sequence_stream':
          handleGetSequenceStream(ws, message.payload);
          break;
        case 'list_files':
          handleListFiles(ws);
          break;
        default:
          sendJson(ws, 'error', { message: 'Unknown message type' });
      }
    } catch (error) {
      sendJson(ws, 'error', { message: 'Invalid message format' });
    }
  });

  ws.on('close', () => {
    console.log('Client disconnected');
  });
});

function handleRegisterFile(ws: WebSocket, payload: { path: string; faiPath?: string }) {
  const { path: filePath, faiPath } = payload;

  if (!fs.existsSync(filePath)) {
    sendJson(ws, 'error', { message: 'File not found' });
    return;
  }

  const fileId = Buffer.from(filePath).toString('base64');
  const index = faiPath ? parseFai(faiPath) : undefined;

  genomeFiles.set(fileId, { path: filePath, index });

  sendJson(ws, 'file_registered', { fileId, index });
}

function handleGetSequence(ws: WebSocket, payload: RegionRequest) {
  const { fileId, chrom, start, end } = payload;
  const file = genomeFiles.get(fileId);

  if (!file || !file.index) {
    sendJson(ws, 'error', { message: 'File not available' });
    return;
  }

  const chromIndex = file.index.find(i => i.name === chrom);
  if (!chromIndex) {
    sendJson(ws, 'error', { message: 'Chromosome not found' });
    return;
  }

  const actualStart = Math.max(0, start);
  const actualEnd = Math.min(chromIndex.length, end);

  try {
    const seqBuf = extractSequenceBuffer(file.path, chromIndex, actualStart, actualEnd);
    const sequence = seqBuf.toString('ascii');

    sendJson(ws, 'sequence', {
      chrom,
      start: actualStart,
      end: actualEnd,
      sequence,
      length: sequence.length
    });
  } catch (error) {
    sendJson(ws, 'error', { message: 'Error reading sequence' });
  }
}

function handleGetSequenceStream(ws: WebSocket, payload: RegionRequest) {
  const { fileId, chrom, start, end } = payload;
  const file = genomeFiles.get(fileId);

  if (!file || !file.index) {
    sendJson(ws, 'error', { message: 'File not available' });
    return;
  }

  const chromIndex = file.index.find(i => i.name === chrom);
  if (!chromIndex) {
    sendJson(ws, 'error', { message: 'Chromosome not found' });
    return;
  }

  const actualStart = Math.max(0, start);
  const actualEnd = Math.min(chromIndex.length, end);
  const totalLength = actualEnd - actualStart;

  const startFrame = buildBinaryFrame(
    FRAME_TYPE_STREAM_START,
    chrom,
    actualStart,
    actualEnd,
    0,
    Math.ceil(totalLength / CHUNK_SIZE),
    Buffer.alloc(0)
  );
  ws.send(startFrame);

  let currentPos = actualStart;
  let chunkIndex = 0;
  const totalChunks = Math.ceil(totalLength / CHUNK_SIZE);

  const chunks: Buffer[] = [];

  const sendNextChunk = () => {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (currentPos >= actualEnd) {
      const endFrame = buildBinaryFrame(
        FRAME_TYPE_STREAM_END,
        chrom,
        actualStart,
        actualEnd,
        chunkIndex,
        totalChunks,
        Buffer.alloc(0)
      );
      ws.send(endFrame);

      if (chunks.length > 0) {
        const fullPayload = Buffer.concat(chunks);
        const completeFrame = buildBinaryFrame(
          FRAME_TYPE_BINARY_COMPLETE,
          chrom,
          actualStart,
          actualEnd,
          0,
          totalChunks,
          fullPayload
        );
        ws.send(completeFrame);
      }
      return;
    }

    const chunkEnd = Math.min(currentPos + CHUNK_SIZE, actualEnd);

    try {
      const seqBuf = extractSequenceBuffer(file.path, chromIndex, currentPos, chunkEnd);
      chunks.push(seqBuf);

      const chunkFrame = buildBinaryFrame(
        FRAME_TYPE_STREAM_CHUNK,
        chrom,
        currentPos,
        chunkEnd,
        chunkIndex,
        totalChunks,
        seqBuf
      );
      ws.send(chunkFrame);

      currentPos = chunkEnd;
      chunkIndex++;

      setImmediate(sendNextChunk);
    } catch (error) {
      sendJson(ws, 'error', { message: 'Error streaming sequence' });
    }
  };

  setImmediate(sendNextChunk);
}

function handleListFiles(ws: WebSocket) {
  const dataDir = path.join(__dirname, '../data');
  let files: string[] = [];

  if (fs.existsSync(dataDir)) {
    files = fs.readdirSync(dataDir)
      .filter(f => f.endsWith('.fa') || f.endsWith('.fasta') || f.endsWith('.sam') || f.endsWith('.bam') || f.endsWith('.cram'));
  }

  sendJson(ws, 'file_list', { files, dataDir });
}

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Genome server is running', binaryProtocol: true });
});

app.get('/api/files', (req, res) => {
  const dataDir = path.join(__dirname, '../data');
  if (!fs.existsSync(dataDir)) {
    res.json({ files: [] });
    return;
  }

  const files = fs.readdirSync(dataDir)
    .filter(f => f.endsWith('.fa') || f.endsWith('.fasta') || f.endsWith('.sam') || f.endsWith('.bam') || f.endsWith('.cram'));

  res.json({ files, dataDir });
});

app.post('/api/upload', (req, res) => {
  const dataDir = path.join(__dirname, '../data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  res.json({ status: 'ok', message: 'Upload endpoint ready' });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`Genome server running on port ${PORT}`);
  console.log(`WebSocket endpoint: ws://localhost:${PORT}/ws`);
  console.log(`Binary streaming protocol enabled`);
});
