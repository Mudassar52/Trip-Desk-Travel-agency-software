const { createMemoryStore } = require('../database/memoryStore');
const { storeContract } = require('./storeContract');
storeContract('memory', () => createMemoryStore());
