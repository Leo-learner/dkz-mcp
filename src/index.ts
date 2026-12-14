import { loadConfig } from './config.js';
import { HubStore } from './db.js';
import { createHubApp } from './app.js';

const config = loadConfig();
const store = new HubStore(config.databasePath);
const { app } = createHubApp(config, store);

const server = app.listen(config.port, config.host, () => {
  console.log(`[dkz-mcp] listening on http://${config.host}:${config.port} (${config.publicBaseUrl}/mcp)`);
});

function shutdown() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
