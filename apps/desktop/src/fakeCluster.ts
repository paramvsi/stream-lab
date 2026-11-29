import type { FlinkHttp } from '@sl/flink';

/**
 * A fake cluster for the a11y sweeps: jsdom's (a11y.test.tsx) and the browser's contrast pass
 * (apps/desktop/e2e/contrast.spec.ts, through main.tsx when VITE_FAKE_CLUSTER=1). Never in a release build.
 */
const ok = (body: unknown) => ({ status: 200, headers: {}, url: '', body: JSON.stringify(body) });
const job = {
  jid: 'a1',
  name: 'refund-matcher',
  state: 'RUNNING',
  'start-time': 1,
  'end-time': -1,
  duration: 60_000,
};
const vertex = {
  id: 'v1',
  name: 'Window aggregate',
  parallelism: 4,
  'start-time': 1,
  'end-time': -1,
  duration: 1,
  status: 'RUNNING',
};
const tm = {
  hardware: { cpuCores: 8, physicalMemory: 16 * 1024 ** 3, freeMemory: 0, managedMemory: 0 },
  id: 'tm1-6d1f0c',
  path: 'pekko.tcp://flink@10.0.4.21:6122/user/rpc/taskmanager_0',
  dataPort: 41_000,
  timeSinceLastHeartbeat: 1,
  slotsNumber: 4,
  freeSlots: 1,
};
const log = [
  '2026-11-17 12:04:01,210 INFO  org.apache.flink.runtime.checkpoint.CheckpointCoordinator [] - Checkpoint 4812 completed',
  '2026-11-17 12:04:05,902 WARN  org.apache.flink.runtime.io.network.buffer.LocalBufferPool [] - Buffer pool usage at 96%',
].join('\n');
const answers: Record<string, unknown> = {
  '/config': { 'flink-version': '2.3.0' },
  '/overview': {
    taskmanagers: 1,
    'slots-total': 4,
    'slots-available': 1,
    'jobs-running': 1,
    'jobs-finished': 0,
    'jobs-cancelled': 0,
    'jobs-failed': 0,
  },
  // 100 jobs (the M11 budget: a 100-job list renders in under 1 s): the running one, and 99 finished batches.
  '/jobs/overview': {
    jobs: [
      { ...job, 'last-modification': 1 },
      ...Array.from({ length: 99 }, (_, i) => ({
        jid: `b${String(i + 1).padStart(2, '0')}`,
        name: `settlement-batch-${String(i + 1).padStart(2, '0')}`,
        state: 'FINISHED',
        'start-time': 1,
        'end-time': 30_001,
        duration: 30_000,
        'last-modification': 30_001,
      })),
    ],
  },
  '/jobs/a1': { ...job, now: 60_001, vertices: [vertex] },
  // One completed and one failed checkpoint: the rows render their status badges and cells (and the failure banner).
  '/jobs/a1/checkpoints': {
    counts: { completed: 1, failed: 1, in_progress: 0, restored: 0, total: 2 },
    history: [
      {
        id: 2,
        status: 'FAILED',
        is_savepoint: false,
        trigger_timestamp: 50000,
        latest_ack_timestamp: 50000 + 3_400,
        end_to_end_duration: 3_400,
        checkpointed_size: 220 * 1024 * 1024,
        num_subtasks: 4,
        num_acknowledged_subtasks: 2,
        failure_timestamp: 53_400,
        failure_message: 'Checkpoint expired before completing.',
      },
      {
        id: 1,
        status: 'COMPLETED',
        is_savepoint: false,
        trigger_timestamp: 40000,
        latest_ack_timestamp: 40000 + 3_400,
        end_to_end_duration: 3_400,
        checkpointed_size: 220 * 1024 * 1024,
        num_subtasks: 4,
        num_acknowledged_subtasks: 4,
      },
    ],
  },
  // Window aggregate backpressured: its badge and the Explain button (JOB-10 / D08f) render.
  '/jobs/a1/vertices/v1/backpressure': {
    status: 'ok',
    backpressureLevel: 'high',
    subtasks: [{ ratio: 0.97 }],
  },
  '/jobs/a1/exceptions': { exceptionHistory: { entries: [], truncated: false } },
  '/taskmanagers': { taskmanagers: [tm] },
  '/jobmanager/logs': { logs: [{ name: 'jobmanager.log', size: 200, mtime: 1 }] },
  '/jobmanager/config': [{ key: 'execution.checkpointing.savepoint-dir', value: 's3://payments/savepoints' }],
};
/** One fake cluster: a running job with a backpressured operator, checkpoints, a TaskManager and a log. */
export const fakeCluster: FlinkHttp = async (r) => {
  if (r.method !== 'GET') return ok({ 'request-id': 'r1' });
  if (r.path === '/jobmanager/logs/jobmanager.log') return { status: 200, headers: {}, url: '', body: log };
  // The operator panel's reads: a subtask's metrics and the vertex's watermarks (both a top-level array).
  if (/^\/jobs\/a1\/vertices\/v1\/(subtasks\/\d+\/metrics|watermarks)$/.test(r.path)) return ok([]);
  return ok(answers[r.path] ?? {});
};
