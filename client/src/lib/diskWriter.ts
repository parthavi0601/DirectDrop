/** Destination for a received file. write() must have fully handed data to storage when it resolves. */
export interface FileSink {
  readonly name: string;
  write(position: number, data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface SinkFactory {
  create(name: string, size: number): Promise<FileSink>;
}

export const MEMORY_FALLBACK_LIMIT = 1024 * 1024 * 1024; // 1 GiB hard cap

export function supportsDirectoryWriting(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

async function uniqueName(dir: FileSystemDirectoryHandle, name: string): Promise<string> {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 0; n < 10_000; n++) {
    const candidate = n === 0 ? name : `${stem} (${n})${ext}`;
    try {
      await dir.getFileHandle(candidate); // exists → try next
    } catch (e) {
      if ((e as DOMException).name === 'NotFoundError') return candidate;
      throw e;
    }
  }
  throw new Error('could not find a free file name');
}

/** Streams straight into a user-chosen folder via the File System Access API. Never overwrites existing files. */
export class DirectorySinkFactory implements SinkFactory {
  constructor(private dir: FileSystemDirectoryHandle) {}

  async create(name: string): Promise<FileSink> {
    const finalName = await uniqueName(this.dir, name);
    const handle = await this.dir.getFileHandle(finalName, { create: true });
    const writable = await handle.createWritable();
    return {
      name: finalName,
      write: (position, data) => writable.write({ type: 'write', position, data: data as BufferSource }),
      close: () => writable.close(),
      abort: () => writable.abort().catch(() => undefined),
    };
  }
}

/** Explicit, capped, user-acknowledged fallback for browsers without folder writing. Offers a normal download on close. */
export class MemorySinkFactory implements SinkFactory {
  constructor(private onFile: (name: string, blob: Blob) => void = downloadBlob) {}

  async create(name: string, size: number): Promise<FileSink> {
    if (size > MEMORY_FALLBACK_LIMIT) throw new Error('File exceeds the in-memory limit; use Chrome or Edge.');
    const parts: { pos: number; data: Uint8Array }[] = [];
    return {
      name,
      write: async (pos, data) => void parts.push({ pos, data: data.slice() }),
      close: async () => {
        parts.sort((a, b) => a.pos - b.pos);
        this.onFile(name, new Blob(parts.map((p) => p.data as BlobPart)));
        parts.length = 0;
      },
      abort: async () => void (parts.length = 0),
    };
  }
}

function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
