import type { Db } from '../db/index.js';
import type { HighLevelClient } from '../highlevel/types.js';
import { failSimulation, runSimulation } from '../policy/simulate.js';
import type { JobQueue } from './queue.js';
import type { Handler } from './worker.js';

export function buildHandlers(deps: { db: Db; hl: HighLevelClient; queue: JobQueue }): Record<string, Handler> {
  return {
    'policy.simulate': {
      run: (job, ctx) => runSimulation(deps, String(job.payload.simulationId), job, ctx),
      onDead: (job, error) => failSimulation(deps.db, String(job.payload.simulationId), error),
    },
  };
}
