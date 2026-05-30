import { WebSocketMessage, StreamChunk } from './types';

const BINARY_FRAME_MAGIC = 0x474E4F4D;

interface BinaryFrameHeader {
  magic: number;
  frameType: number;
  chromLen: number;
  start: number;
  end: number;
  chunkIndex: number;
  totalChunks: number;
  payloadLen: number;
}

function readBinaryFrameHeader(buf: ArrayBuffer): { header: BinaryFrameHeader; payloadOffset: number } | null {
  if (buf.byteLength < 36) return null;

  const view = new DataView(buf, 0, 36);
  const magic = view.getUint32(0, false);

  if (magic !== BINARY_FRAME_MAGIC) return null;

  return {
    header: {
      magic,
      frameType: view.getUint8(4),
      chromLen: view.getUint32(5, true),
      start: view.getUint32(9, true),
      end: view.getUint32(13, true),
      chunkIndex: view.getUint32(17, true),
      totalChunks: view.getUint32(21, true),
      payloadLen: view.getUint32(25, true),
    },
    payloadOffset: 36,
  };
}

function decodeUtf8Sequence(buffer: ArrayBuffer, offset: number, length: number): string {
  const bytes = new Uint8Array(buffer, offset, length);
  const validChars: string[] = [];
  let i = 0;

  while (i < bytes.length) {
    const byte = bytes[i];

    if (byte < 0x80) {
      const ch = String.fromCharCode(byte);
      if (ch === 'A' || ch === 'a' || ch === 'C' || ch === 'c' ||
          ch === 'G' || ch === 'g' || ch === 'T' || ch === 't' ||
          ch === 'N' || ch === 'n' || ch === '\n' || ch === '\r') {
        if (ch !== '\n' && ch !== '\r') {
          validChars.push(ch.toUpperCase());
        }
      } else if (byte >= 32 && byte < 127) {
        validChars.push(ch);
      } else {
        validChars.push('N');
      }
      i += 1;
    } else if ((byte & 0xE0) === 0xC0) {
      if (i + 1 < bytes.length) {
        const codePoint = ((byte & 0x1F) << 6) | (bytes[i + 1] & 0x3F);
        const ch = String.fromCharCode(codePoint);
        if ('ACGTNacgtn'.includes(ch)) {
          validChars.push(ch.toUpperCase());
        } else {
          validChars.push('N');
        }
        i += 2;
      } else {
        validChars.push('N');
        i += 1;
      }
    } else if ((byte & 0xF0) === 0xE0) {
      i += 3;
      validChars.push('N');
    } else if ((byte & 0xF8) === 0xF0) {
      i += 4;
      validChars.push('N');
    } else {
      validChars.push('N');
      i += 1;
    }
  }

  return validChars.join('');
}

function concatenateArrayBuffers(buffers: ArrayBuffer[]): ArrayBuffer {
  let totalLength = 0;
  for (const buf of buffers) {
    totalLength += buf.byteLength;
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const buf of buffers) {
    result.set(new Uint8Array(buf), offset);
    offset += buf.byteLength;
  }

  return result.buffer;
}

export class GenomeWebSocket {
  private ws: WebSocket | null = null;
  private url: string;
  private listeners: Map<string, Set<(data: any) => void>> = new Map();
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private binaryChunks: ArrayBuffer[] = [];
  private streamingSequenceId: string | null = null;

  constructor(url: string = 'ws://localhost:3001/ws') {
    this.url = url;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.ws = new WebSocket(this.url);
        this.ws.binaryType = 'arraybuffer';

        this.ws.onopen = () => {
          console.log('WebSocket connected (binary mode)');
          this.reconnectAttempts = 0;
          resolve();
        };

        this.ws.onmessage = (event: MessageEvent) => {
          try {
            if (event.data instanceof ArrayBuffer) {
              this.handleBinaryMessage(event.data);
            } else {
              const message: WebSocketMessage = JSON.parse(event.data);
              this.emit(message.type, message.payload);
            }
          } catch (error) {
            console.error('Failed to handle WebSocket message:', error);
          }
        };

        this.ws.onerror = (error) => {
          console.error('WebSocket error:', error);
          reject(error);
        };

        this.ws.onclose = () => {
          console.log('WebSocket disconnected');
          this.tryReconnect();
        };
      } catch (error) {
        reject(error);
      }
    });
  }

  private handleBinaryMessage(data: ArrayBuffer): void {
    const parsed = readBinaryFrameHeader(data);
    if (!parsed) {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(data);
      try {
        const message: WebSocketMessage = JSON.parse(text);
        this.emit(message.type, message.payload);
      } catch {
        console.warn('Received unparseable binary frame, size:', data.byteLength);
      }
      return;
    }

    const { header, payloadOffset } = parsed;
    const payloadEnd = payloadOffset + header.payloadLen;

    if (payloadEnd > data.byteLength) {
      console.error('Binary frame truncated: expected', payloadEnd, 'got', data.byteLength);
      return;
    }

    let chrom = '';
    if (header.chromLen > 0 && payloadOffset + header.chromLen <= data.byteLength) {
      chrom = new TextDecoder('ascii').decode(
        new Uint8Array(data, payloadOffset, header.chromLen)
      );
    }

    const seqOffset = payloadOffset + header.chromLen;
    const seqLen = header.payloadLen - header.chromLen;
    const sequence = seqLen > 0
      ? decodeUtf8Sequence(data, seqOffset, seqLen)
      : '';

    switch (header.frameType) {
      case 0x01: {
        this.emit('stream_start', {
          chrom,
          start: header.start,
          end: header.end,
          totalLength: header.end - header.start,
        });
        break;
      }
      case 0x02: {
        this.binaryChunks.push(data.slice(seqOffset, seqOffset + seqLen));

        const chunk: StreamChunk = {
          chrom,
          start: header.start,
          end: header.end,
          sequence,
          chunkIndex: header.chunkIndex,
          totalChunks: header.totalChunks,
        };
        this.emit('stream_chunk', chunk);
        break;
      }
      case 0x03: {
        this.emit('stream_end', {
          chrom,
          start: header.start,
          end: header.end,
        });
        this.binaryChunks = [];
        break;
      }
      case 0x04: {
        const fullBuffer = concatenateArrayBuffers(this.binaryChunks);
        this.emit('binary_sequence', {
          chrom,
          start: header.start,
          end: header.end,
          buffer: fullBuffer,
          length: fullBuffer.byteLength,
        });
        this.binaryChunks = [];
        break;
      }
    }
  }

  private tryReconnect(): void {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      console.error('Max reconnect attempts reached');
      return;
    }

    this.reconnectAttempts++;
    console.log(`Reconnecting... attempt ${this.reconnectAttempts}`);

    setTimeout(() => {
      this.connect().catch(() => {});
    }, 1000 * this.reconnectAttempts);
  }

  send(type: string, payload?: any): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket not connected');
    }
    this.ws.send(JSON.stringify({ type, payload }));
  }

  on(type: string, callback: (data: any) => void): () => void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(callback);

    return () => {
      this.listeners.get(type)?.delete(callback);
    };
  }

  private emit(type: string, data: any): void {
    this.listeners.get(type)?.forEach(callback => callback(data));
  }

  off(type: string, callback: (data: any) => void): void {
    this.listeners.get(type)?.delete(callback);
  }

  registerFile(path: string, faiPath?: string): Promise<{ fileId: string; index?: any }> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.off('file_registered', onRegistered);
        this.off('error', onError);
      };

      const onRegistered = (data: { fileId: string; index?: any }) => {
        cleanup();
        resolve(data);
      };

      const onError = (error: { message: string }) => {
        cleanup();
        reject(new Error(error.message));
      };

      this.on('file_registered', onRegistered);
      this.on('error', onError);

      this.send('register_file', { path, faiPath });
    });
  }

  getSequence(fileId: string, chrom: string, start: number, end: number): Promise<{
    chrom: string;
    start: number;
    end: number;
    sequence: string;
    length: number;
  }> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.off('sequence', onSequence);
        this.off('error', onError);
      };

      const onSequence = (data: any) => {
        if (data.chrom === chrom && data.start === Math.max(0, start)) {
          cleanup();
          resolve(data);
        }
      };

      const onError = (error: { message: string }) => {
        cleanup();
        reject(new Error(error.message));
      };

      this.on('sequence', onSequence);
      this.on('error', onError);

      this.send('get_sequence', { fileId, chrom, start, end });
    });
  }

  streamSequence(
    fileId: string,
    chrom: string,
    start: number,
    end: number,
    onChunk: (chunk: StreamChunk) => void,
    onComplete: (fullBuffer?: ArrayBuffer) => void,
    onError: (error: Error) => void
  ): () => void {
    this.binaryChunks = [];
    this.streamingSequenceId = `${chrom}:${start}-${end}`;

    const cleanup = () => {
      this.off('stream_start', onStart);
      this.off('stream_chunk', onChunkHandler);
      this.off('stream_end', onEnd);
      this.off('binary_sequence', onBinaryComplete);
      this.off('error', onErrorHandler);
      this.streamingSequenceId = null;
    };

    const onStart = (data: any) => {
      console.log(`Binary streaming started: ${data.totalLength} bases`);
    };

    const onChunkHandler = (chunk: StreamChunk) => {
      if (chunk.chrom === chrom) {
        onChunk(chunk);
      }
    };

    const onEnd = (data: any) => {
      if (data.chrom === chrom) {
        cleanup();
        onComplete();
      }
    };

    const onBinaryComplete = (data: any) => {
      if (data.chrom === chrom) {
        cleanup();
        onComplete(data.buffer);
      }
    };

    const onErrorHandler = (error: { message: string }) => {
      cleanup();
      onError(new Error(error.message));
    };

    this.on('stream_start', onStart);
    this.on('stream_chunk', onChunkHandler);
    this.on('stream_end', onEnd);
    this.on('binary_sequence', onBinaryComplete);
    this.on('error', onErrorHandler);

    this.send('get_sequence_stream', { fileId, chrom, start, end });

    return cleanup;
  }

  listFiles(): Promise<{ files: string[]; dataDir: string }> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.off('file_list', onFileList);
        this.off('error', onError);
      };

      const onFileList = (data: { files: string[]; dataDir: string }) => {
        cleanup();
        resolve(data);
      };

      const onError = (error: { message: string }) => {
        cleanup();
        reject(new Error(error.message));
      };

      this.on('file_list', onFileList);
      this.on('error', onError);

      this.send('list_files');
    });
  }

  close(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.listeners.clear();
    this.binaryChunks = [];
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getAccumulatedBuffer(): ArrayBuffer | null {
    if (this.binaryChunks.length === 0) return null;
    return concatenateArrayBuffers(this.binaryChunks);
  }
}
