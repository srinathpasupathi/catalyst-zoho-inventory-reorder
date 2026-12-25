'use strict';

// Prints a new key for the page and its hash. Only the hash goes into catalyst-config.json.
const { createHash, randomBytes } = require('crypto');

const key = randomBytes(32).toString('hex');
console.log(`Key, shown only now:  ${key}`);
console.log(`Hash:                 ${createHash('sha256').update(key).digest('hex')}`);
