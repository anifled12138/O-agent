import { copyOfflineData } from '../../server/dist/ops/storage.js';

const [, , source, destination] = process.argv;
if (!source || !destination) throw Error('Usage: node copy-data.mjs <source> <new-directory>');
console.log(await copyOfflineData(source, destination));
