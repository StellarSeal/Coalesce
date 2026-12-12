// Native SFTP session abstraction (implemented by ssh2 in client.ts and local mocks in tests).

export interface SftpStat {
  size: number;
  mtime: number; // epoch seconds
  atime: number; // epoch seconds
  mode: number;
  isDirectory: boolean;
}

export interface SftpDirEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  mtime: number; // epoch seconds
  atime: number; // epoch seconds
  mode: number;
}

export interface SftpSession {
  readonly readOnly: boolean;
  readdir(remotePath: string): Promise<SftpDirEntry[]>;
  stat(remotePath: string): Promise<SftpStat>;
  createReadStream(remotePath: string, opts?: { start?: number; end?: number }): NodeJS.ReadableStream;
  createWriteStream(remotePath: string, opts?: { flags?: "w" | "a" | "wx" | "r+" }): NodeJS.WritableStream;
  rename(oldPath: string, newPath: string): Promise<void>;
  posixRename?(oldPath: string, newPath: string): Promise<void>;
  unlink(remotePath: string): Promise<void>;
  mkdir(remotePath: string): Promise<void>;
  close(): Promise<void>;
}
