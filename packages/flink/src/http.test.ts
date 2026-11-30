import { present } from '@sl/errors';
import { describe, expect, it } from 'vitest';
import { fromTransport } from './http';

describe('CONN-PROXY', () => {
  it('a refusal with no status says so, never "()"', () => {
    const e = fromTransport({ kind: 'proxy', host: 'h', proxy: 'http://px:3128' });
    expect(present(e).message).toBe('The proxy http://px:3128 refused the connection (no status given).');
  });
  it('a 407 names it', () => {
    const e = fromTransport({ kind: 'proxy', host: 'h', proxy: 'http://px:3128', status: 407 });
    expect(present(e).message).toBe('The proxy http://px:3128 refused the connection (407).');
  });
});

describe('CONN-03 token command and mTLS failures', () => {
  it('a token command that gave no token is CONN-TOKEN-COMMAND, in our words', () => {
    const e = fromTransport({ kind: 'token_command', host: 'pay', reason: 'it exited with code 1' });
    expect(present(e).message).toBe(
      'The token command for pay did not give a token: it exited with code 1. Check the command, or run it yourself to see its output.',
    );
  });
  it('an mTLS file that could not be used is CONN-MTLS-FILE naming the file', () => {
    const e = fromTransport({
      kind: 'mtls_file',
      host: 'pay',
      file: '/certs/client.key',
      reason: 'no such file',
    });
    expect(present(e).message).toBe('Could not read /certs/client.key: no such file.');
  });
});
