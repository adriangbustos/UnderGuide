import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

export function resolveStealthPython(root) {
  const candidates = [
    process.env.STEALTH_PYTHON,
    process.env.SCRAPLING_PYTHON,
    path.join(root, ".agents", "temp", "livecheck-tools", "scrapling-venv", "Scripts", "python.exe"),
    path.join(root, ".agents", "temp", "livecheck-tools", "scrapling-venv", "bin", "python"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "python" || candidate === "python3" || existsSync(candidate)) return candidate;
  }
  return process.env.PYTHON ?? "python";
}

export class StealthClient {
  constructor({ root, python, script, timeoutMs = 180_000 }) {
    this.root = root;
    this.python = python;
    this.script = script;
    this.timeoutMs = timeoutMs;
    this.proc = null;
    this.failed = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  start() {
    if (this.proc || this.failed) return;
    this.proc = spawn(this.python, [this.script], {
      cwd: this.root,
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    const lineReader = readline.createInterface({ input: this.proc.stdout });
    lineReader.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const waiter = this.pending.get(String(message.id));
      if (!waiter) return;
      this.pending.delete(String(message.id));
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    });
    this.proc.on("error", (error) => this.failAll(`stealth worker failed to start: ${error.message}`));
    this.proc.on("exit", (code, signal) => {
      this.failAll(`stealth worker exited (${signal ?? code ?? "unknown"})`);
    });
  }

  failAll(message) {
    this.failed = message;
    this.proc = null;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    this.pending.clear();
  }

  request(payload) {
    if (process.env.STEALTH_DISABLED === "1") return Promise.reject(new Error("stealth worker disabled"));
    if (this.failed) return Promise.reject(new Error(this.failed));
    this.start();
    if (!this.proc?.stdin) return Promise.reject(new Error("stealth worker is not running"));
    const id = String(this.nextId);
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`stealth request timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }

  close() {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    try {
      proc.stdin.end();
    } catch {
      // already closed
    }
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // already exited
      }
    }, 1500);
    timer.unref?.();
  }
}
