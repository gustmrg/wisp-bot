import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";

export interface LineFileFs {
  appendFile(filePath: string, data: string): Promise<void>;
  mkdir(directory: string, options: { recursive: true; mode: number }): Promise<string | undefined>;
  rename(from: string, to: string): Promise<void>;
  stat(filePath: string): Promise<{ size: number } | undefined>;
}

export interface RotatingLineFileOptions {
  /** Size the file may reach before it moves to `<file>.1`. */
  maxFileBytes: number;
  fs?: LineFileFs;
  /** Permissions for a newly created file. */
  fileMode?: number;
}

/**
 * Appends lines to a file in the order they arrive, rotating it to `<file>.1`
 * before a line would take it past its size. Lines that arrive together, or
 * while a write is in flight, go out in one write. A failed write drops its
 * lines; logging never throws.
 */
export class RotatingLineFile {
  private readonly rotatedPath: string;
  private readonly fs: LineFileFs;
  private directoryReady: Promise<void> | undefined;
  private currentSize: number | null = null;
  private pending: string[] = [];
  private draining: Promise<void> | undefined;

  constructor(
    private readonly filePath: string,
    private readonly options: RotatingLineFileOptions,
  ) {
    this.rotatedPath = `${filePath}.1`;
    this.fs = options.fs ?? nodeFs(options.fileMode);
  }

  /** Queues `line`, which ends with a newline. */
  append(line: string): void {
    this.pending.push(line);
    this.draining ??= this.drain();
  }

  /** Resolves once every line appended so far has been written or dropped. */
  flush(): Promise<void> {
    return this.draining ?? Promise.resolve();
  }

  private async drain(): Promise<void> {
    // Lines logged in the same tick share the first write.
    await Promise.resolve();
    while (this.pending.length) {
      const lines = this.pending;
      this.pending = [];
      await this.write(lines);
    }
    this.draining = undefined;
  }

  private async write(lines: ReadonlyArray<string>): Promise<void> {
    try {
      await this.ensureDirectory();
      let size = this.currentSize ?? (await this.measureCurrentSize());
      let chunk = "";
      let chunkBytes = 0;
      for (const line of lines) {
        const bytes = Buffer.byteLength(line);
        if (size + chunkBytes > 0 && size + chunkBytes + bytes > this.options.maxFileBytes) {
          if (chunk) await this.fs.appendFile(this.filePath, chunk);
          await this.fs.rename(this.filePath, this.rotatedPath).catch(() => undefined);
          size = 0;
          chunk = "";
          chunkBytes = 0;
        }
        chunk += line;
        chunkBytes += bytes;
      }
      if (chunk) await this.fs.appendFile(this.filePath, chunk);
      this.currentSize = size + chunkBytes;
    } catch {
      // Measured again on the next write, since part of this one may have landed.
      this.currentSize = null;
    }
  }

  private ensureDirectory(): Promise<void> {
    // Owner-only, like the data directory these files usually live in. A
    // failure is retried on the next write.
    this.directoryReady ??= this.fs
      .mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
      .then(() => undefined)
      .catch((error: unknown) => {
        this.directoryReady = undefined;
        throw error;
      });
    return this.directoryReady;
  }

  private async measureCurrentSize(): Promise<number> {
    const info = await this.fs.stat(this.filePath).catch(() => undefined);
    return info?.size ?? 0;
  }
}

function nodeFs(fileMode: number | undefined): LineFileFs {
  return {
    appendFile: (filePath, data) =>
      appendFile(filePath, data, fileMode === undefined ? "utf8" : { encoding: "utf8", mode: fileMode }),
    mkdir: (directory, options) => mkdir(directory, options),
    rename: (from, to) => rename(from, to),
    stat: async (filePath) => {
      try {
        return await stat(filePath);
      } catch {
        return undefined;
      }
    },
  };
}
