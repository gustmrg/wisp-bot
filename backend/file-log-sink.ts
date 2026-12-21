import path from "node:path";

import { type LineFileFs, RotatingLineFile } from "./rotating-line-file.js";
import type { LogSink } from "./structured-logger.js";

export interface FileLogSinkOptions {
  /** Maximum size of the active log file before it rotates to `<name>.1`. */
  maxFileBytes?: number;
  /** Overrides the injected filesystem for tests. */
  fs?: FileLogFs;
}

export type FileLogFs = LineFileFs;

const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

export class FileLogSink implements LogSink {
  private readonly file: RotatingLineFile;

  constructor(directory: string, options: FileLogSinkOptions = {}) {
    this.file = new RotatingLineFile(path.join(directory, "backend.log"), {
      maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      ...(options.fs ? { fs: options.fs } : {}),
    });
  }

  info(value: string): void {
    this.file.append(`${value}\n`);
  }

  warn(value: string): void {
    this.file.append(`${value}\n`);
  }

  /** Resolves once every line logged so far has been written or dropped. */
  flush(): Promise<void> {
    return this.file.flush();
  }
}
