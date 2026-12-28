/** Run a CLI with input on stdin (so passwords never appear in the process list). */

import { spawn, type ChildProcess } from 'node:child_process';
import type { ExecLike } from './http';

/** Kill the process and whatever it started: a CLI that hangs may have helpers of its own. */
function killTree(child: ChildProcess) {
  try {
    if (process.platform === 'win32') {
      if (child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    } else if (child.pid) {
      process.kill(-child.pid, 'SIGKILL'); // the child leads its own process group (detached)
    }
  } catch {
    child.kill('SIGKILL');
  }
}

export const execFile: ExecLike = (file, args, { input = '', timeoutMs = 20_000, env }) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', env: env ? { ...process.env, ...env } : process.env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error(`timed out after ${timeoutMs / 1000} s`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {}); // the CLI may exit before reading stdin
    child.stdin.end(input);
  });
