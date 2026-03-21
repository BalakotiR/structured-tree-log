/**
 * Run from repo root after `npm run build`:
 *   node examples/quickstart.mjs
 */
import { createLogger } from '../dist/index.js';

const log = createLogger({ service: 'quickstart', minLevel: 'debug' });
log.info('hello', { from: 'examples/quickstart.mjs' });
const child = log.child({ method: 'demo', action: 'child' });
child.debug('nested trace');
