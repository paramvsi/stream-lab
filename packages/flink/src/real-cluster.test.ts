import { describe, expect, it } from 'vitest';
import {
  fleetStatus,
  getBackpressure,
  getCheckpoints,
  getExceptions,
  getJob,
  getSavepointDir,
  getWatermarks,
  listJmLogs,
  listJobs,
  listTaskManagers,
  listTmLogs,
  savepointStatus,
  testConnection,
  triggerSavepoint,
  type FlinkHttp,
  type StepResult,
} from './index';

/**
 * Every reader against a real Flink cluster (docker/compose.yml with a running job), so the zod schemas written from
 * the REST docs meet real responses. Opt-in: FLINK_URL=http://localhost:8081 vitest run packages/flink/src/real-cluster.test.ts
 * (skipped otherwise, and in CI). Needs one RUNNING job, with checkpointing on, e.g.
 * `flink run -d -Dexecution.checkpointing.interval=2s examples/streaming/TopSpeedWindowing.jar`.
 */
// The package has no Node types (it runs in the webview); vitest runs under Node, where process exists.
const URL_ = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.FLINK_URL;
const http: FlinkHttp = async (req) => {
  const q = req.query ? `?${new URLSearchParams(req.query)}` : '';
  const r = await fetch(`${URL_}${req.path}${q}`, {
    method: req.method,
    headers: req.body === undefined ? {} : { 'content-type': 'application/json' },
    ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
  });
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  const body = await r.text();
  // Seen twice within ~25 s of submitting a job, never reproduced on demand: name it when it happens.
  if (r.status >= 500)
    console.warn(`[real-cluster] ${req.method} ${req.path}${q} -> ${r.status}: ${body.slice(0, 600)}`);
  return { status: r.status, headers, body, url: r.url };
};

describe.skipIf(!URL_)('a real Flink cluster', () => {
  it('Test connection passes its steps (no gateway, read-only off)', async () => {
    const steps: StepResult[] = [];
    const g = testConnection(http, { name: 'local', url: URL_!, readOnly: false, hasGateway: false });
    let outcome;
    for (;;) {
      const n = await g.next();
      if (n.done) {
        outcome = n.value;
        break;
      }
      steps.push(n.value);
    }
    expect(steps.filter((s) => s.status === 'fail')).toEqual([]);
    expect(outcome.result).not.toBe('fail');
  });

  it('fleet, jobs, TaskManagers, logs and the savepoint folder parse', async () => {
    const fleet = await fleetStatus(http, 'local');
    expect(fleet).toBeTruthy();
    const jobs = await listJobs(http, 'local');
    expect(jobs.some((j) => j.state === 'RUNNING')).toBe(true);
    const tms = await listTaskManagers(http, 'local');
    expect(tms.length).toBeGreaterThan(0);
    expect((await listJmLogs(http, 'local')).length).toBeGreaterThan(0);
    expect((await listTmLogs(http, 'local', tms[0]!.id)).length).toBeGreaterThan(0);
    expect(await getSavepointDir(http, 'local')).toBe('file:///tmp/flink-savepoints');
  });

  it('a running job: detail, checkpoints, exceptions, backpressure and watermarks parse', async () => {
    const run = (await listJobs(http, 'local')).find((j) => j.state === 'RUNNING')!;
    const job = await getJob(http, 'local', run.jid);
    expect(job.vertices.length).toBeGreaterThan(0);
    // The fixture runs with checkpointing on (README): its history holds completed checkpoints, so the record
    // schema meets real entries (not only an empty list).
    const cp = await getCheckpoints(http, 'local', run.jid);
    expect(cp.history.some((c) => c.status === 'COMPLETED' && !c.is_savepoint)).toBe(true);
    await getExceptions(http, 'local', run.jid);
    const v = job.vertices[0]!;
    // Backpressure may have no metrics yet (null); a schema failure would throw API-SHAPE.
    await getBackpressure(http, 'local', run.jid, v.id, job.state);
    await getWatermarks(http, 'local', run.jid, v.id, v.parallelism);
  });

  it('a savepoint is triggered once and its status read until it completes', async () => {
    const run = (await listJobs(http, 'local')).find((j) => j.state === 'RUNNING')!;
    const rid = await triggerSavepoint(http, 'local', run.jid, run.name, undefined);
    expect(typeof rid).toBe('string');
    for (let i = 0; i < 60; i++) {
      const s = await savepointStatus(http, 'local', run.jid, String(rid));
      if (s.done) {
        // It completed: a location in the savepoint folder (a failure is SP-FAILED, and fails here).
        if (!('location' in s)) throw new Error(`the savepoint failed: ${s.error.code}`);
        expect(s.location).toMatch(/flink-savepoints/);
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('the savepoint did not finish in 30 s');
  }, 40_000);
});
