const { createMemorySyncStore } = require('../sync/memorySyncStore');
const { syncStoreContract } = require('./syncStoreContract');
syncStoreContract('memory', () => createMemorySyncStore());
