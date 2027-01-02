import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Executes real `node -e '<code>' <args...>` calls from shell scripts under test inside one warm Node process over
// POSIX FIFOs (zero polling, zero timers, zero mocking of JS logic under test). Calls referencing `process.env`,
// using other flags, or overlapping concurrently fall through transparently to the real Node binary.
const SERVER_SOURCE = String.raw`
import { closeSync, openSync, readSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { format } from "node:util";
import { createContext, runInContext } from "node:vm";

const dir = process.argv[2];
const reqFifo = join(dir, "req.fifo");
const ackFifo = join(dir, "ack.fifo");
const outPath = join(dir, "out");
const errPath = join(dir, "err");

class EvalExit {
  constructor(code) { this.code = code; }
}

// One request: how many arguments it has, the directory, the code, the arguments, each ended by a NUL. It is read until
// it is whole, never to the pipe's end: macOS now and then does not tell a reader that the writer closed, and the two
// then wait for each other for ever.
function request() {
  const fd = openSync(reqFifo, "r");
  try {
    let got = Buffer.alloc(0);
    const chunk = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = readSync(fd, chunk);
      if (n === 0) return null;
      got = Buffer.concat([got, chunk.subarray(0, n)]);
      const fields = got.toString("utf8").split("\0");
      if (fields.length > 3 + Number(fields[0])) return fields;
    }
  } finally {
    closeSync(fd);
  }
}

let lastCwd = process.cwd();
process.stdout.write("READY\n");

for (;;) {
  const fields = request();
  if (!fields) break;
  const [count, cwd, code] = fields;
  const args = fields.slice(3, 3 + Number(count));
  let rc = 0;
  let out = "";
  let err = "";
  try {
    if (cwd !== lastCwd) {
      process.chdir(cwd);
      lastCwd = cwd;
    }
    const sandbox = {
      Buffer,
      require: createRequire(join(cwd, "_.js")),
      console: {
        log: (...a) => { out += format(...a) + "\n"; },
        error: (...a) => { err += format(...a) + "\n"; },
        warn: (...a) => { err += format(...a) + "\n"; },
      },
      process: {
        argv: [process.execPath, ...args],
        cwd: () => cwd,
        exit: (c = 0) => { throw new EvalExit(Number(c) || 0); },
        stdout: { write: (s) => { out += String(s); return true; } },
        stderr: { write: (s) => { err += String(s); return true; } },
        exitCode: 0,
      },
    };
    runInContext(code, createContext(sandbox), { filename: "[eval]" });
    rc = Number(sandbox.process.exitCode) || 0;
  } catch (e) {
    if (e instanceof EvalExit) {
      rc = e.code;
    } else {
      err += (e && e.stack ? e.stack : String(e)) + "\n";
      rc = 1;
    }
  }
  writeFileSync(outPath, out);
  writeFileSync(errPath, err);
  writeFileSync(ackFifo, String(rc) + "\n");
}
`;

export interface WarmNodeEval {
  env: Record<string, string>;
  /** POSIX shell fragment suitable for `bin/node` (delegates non-matching calls to `WARM_REAL_NODE`). */
  shimBody: string;
  close(): Promise<void>;
}

export async function startWarmNodeEval(): Promise<WarmNodeEval> {
  const dir = mkdtempSync(join(tmpdir(), "warm-node-eval-"));
  const serverPath = join(dir, "server.mjs");
  writeFileSync(serverPath, SERVER_SOURCE);
  execFileSync("mkfifo", [join(dir, "req.fifo"), join(dir, "ack.fifo")]);
  const proc: ChildProcess = spawn(process.execPath, [serverPath, dir], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.includes("READY\n")) {
        proc.stdout!.off("data", onData);
        resolve();
      }
    };
    proc.stdout!.on("data", onData);
    proc.once("error", reject);
    proc.once("exit", (code) => reject(new Error(`warm-node-eval exited early (${code})`)));
  });
  const onExit = () => {
    try { proc.kill("SIGKILL"); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  process.on("exit", onExit);
  const shimBody = `if [ "\${1:-}" = "-e" ] && [ "$#" -ge 2 ] && [ -n "\${WARM_NODE_DIR:-}" ]; then
  case "$2" in *process.env*|*process.stdin*|*readFileSync\\(0*) exec "$WARM_REAL_NODE" "$@" ;; esac
  if mkdir "$WARM_NODE_DIR/lock" 2>/dev/null; then
    trap 'rmdir "$WARM_NODE_DIR/lock" 2>/dev/null || true' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    _wn_code=$2
    shift 2
    [ "\${1:-}" != "--" ] || shift
    {
      printf '%s\\0' "$#" "$PWD" "$_wn_code"
      for _wn_a in "$@"; do printf '%s\\0' "$_wn_a"; done
    } > "$WARM_NODE_DIR/req.fifo"
    IFS= read -r _wn_rc < "$WARM_NODE_DIR/ack.fifo" || _wn_rc=1
    [ ! -s "$WARM_NODE_DIR/out" ] || cat "$WARM_NODE_DIR/out"
    [ ! -s "$WARM_NODE_DIR/err" ] || cat "$WARM_NODE_DIR/err" >&2
    exit "$_wn_rc"
  fi
fi
exec "$WARM_REAL_NODE" "$@"
`;
  return {
    env: { WARM_NODE_DIR: dir, WARM_REAL_NODE: process.execPath },
    shimBody,
    async close() {
      process.off("exit", onExit);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
        await once(proc, "exit");
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
