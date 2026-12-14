import { loadConfig } from '../src/config.js';
import { HubStore } from '../src/db.js';

const config = loadConfig();
const store = new HubStore(config.databasePath);

const [, , cmd, ...args] = process.argv;

try {
  if (cmd === 'create-key') {
    const name = args[0] || 'default-client';
    const scopes = args[1] ? args[1].split(',') : ['read', 'write'];
    const sites = args[2] ? args[2].split(',') : undefined;
    const days = args[3] ? Number.parseInt(args[3], 10) : 365;
    const created = store.createApiKey({
      name,
      scopes,
      sites,
      expiresInDays: Number.isFinite(days) && days > 0 ? days : null,
    });
    console.log(JSON.stringify({ ok: true, rawKey: created.rawKey, key: created.record }, null, 2));
  } else if (cmd === 'list-keys') {
    console.log(JSON.stringify(store.listApiKeys(), null, 2));
  } else if (cmd === 'revoke-key') {
    const id = args[0];
    if (!id) throw new Error('Usage: admin.js revoke-key <id>');
    console.log(JSON.stringify({ ok: store.revokeApiKey(id) }));
  } else {
    console.error('Usage: admin.js <create-key [name] [scopes] [sites] [days] | list-keys | revoke-key <id>>');
    process.exit(1);
  }
} finally {
  store.close();
}
