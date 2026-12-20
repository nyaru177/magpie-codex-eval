import { startServer } from './lib/server.mjs';
import { defaultConfigDir } from './lib/gateway.mjs';
import { refreshFingerprintData } from './lib/fingerprint.mjs';

let running;
let runningPort;
let lifecycleBound = false;

function bindHostLifecycle() {
  if (lifecycleBound) return;
  lifecycleBound = true;
  const shutdown = () => {
    const current = running;
    running = undefined;
    runningPort = undefined;
    if (current) void current.close();
  };
  // Observe shared stdin closing without calling resume() or consuming RPC bytes.
  process.stdin?.once?.('end', shutdown);
  process.stdin?.once?.('close', shutdown);
}

export default {
  id: 'magpie-codex-eval',
  server: async (_input, options = {}) => {
    bindHostLifecycle();
    const port = options?.port === undefined || options?.port === '' ? 3492 : Number(options.port);
    if (running && runningPort === port) return {};
    if (running) await running.close();
    const gatewayOptions = {
      configDir: defaultConfigDir(),
      requestMode: options?.requestMode,
      gatewayKeyName: options?.gatewayKeyName,
    };
    running = await startServer({ port, gatewayOptions });
    refreshFingerprintData().catch(() => {});
    runningPort = port;
    return {};
  },
};
