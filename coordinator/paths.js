import { homedir } from 'node:os';
import { join } from 'node:path';

export const stateDir = process.env.CAMPSITE_STATE_DIR ?? join(homedir(), '.campsite-reserve');
export const socketPath = process.platform === 'win32'
  ? '\\\\.\\pipe\\campsite-reserve'
  : join(stateDir, 'coordinator.sock');
