import { serveImageWorker } from './imageWorker.js';
import { execute } from './imageWorkerTasks.js';

serveImageWorker(execute);
