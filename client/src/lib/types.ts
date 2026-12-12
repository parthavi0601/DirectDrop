export type TransferStatus =
  | 'idle'
  | 'waiting' // offer sent / received, waiting for approval
  | 'transferring'
  | 'paused'
  | 'interrupted' // link lost; progress preserved
  | 'complete'
  | 'cancelled'
  | 'rejected'
  | 'error';

export interface FileProgress {
  name: string;
  size: number;
  doneBytes: number;
  verified: boolean;
}

export interface TransferSnapshot {
  status: TransferStatus;
  message: string;
  files: FileProgress[];
  currentFile: number;
  bytesDone: number;
  totalBytes: number;
  speed: number;
  avgSpeed: number;
  etaSeconds: number | null;
  chunksDone: number;
  chunksTotal: number;
  retries: number;
  localPaused: boolean;
  remotePaused: boolean;
  rttMs: number | null;
}

export const emptySnapshot = (): TransferSnapshot => ({
  status: 'idle',
  message: '',
  files: [],
  currentFile: 0,
  bytesDone: 0,
  totalBytes: 0,
  speed: 0,
  avgSpeed: 0,
  etaSeconds: null,
  chunksDone: 0,
  chunksTotal: 0,
  retries: 0,
  localPaused: false,
  remotePaused: false,
  rttMs: null,
});
