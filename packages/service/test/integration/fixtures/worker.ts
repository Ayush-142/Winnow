/** The real worker as a separate process, so that a test can SIGKILL it. Stalls are noticed in about a second instead of 30-60. */
import { connectMongo } from '../../../src/lib/mongo.js';
import { startAnalysisWorker } from '../../../src/queue/analysisWorker.js';

await connectMongo();
startAnalysisWorker({ lockDuration: 1000, stalledInterval: 500 });
