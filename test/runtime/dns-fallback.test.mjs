import { describe, it, expect, vi } from 'vitest';
import dns from 'dns';
import { promisify } from 'util';
import { createFallbackLookup } from '../../lib/runtime/dns-fallback.mjs';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function eaiError(code) {
  const err = new Error(`getaddrinfo ${code}`);
  err.code = code;
  return err;
}

/** original lookup と resolve4/resolve6 を差し替えた dns モジュール相当を作る */
function fakeDns({ lookup, resolve4, resolve6 }) {
  return {
    lookup,
    promises: {
      resolve4: resolve4 ?? (async () => { throw new Error('no v4'); }),
      resolve6: resolve6 ?? (async () => { throw new Error('no v6'); }),
    },
  };
}

describe('createFallbackLookup', () => {
  it('getaddrinfo が成功したら直引きせず結果をそのまま返す', async () => {
    const resolve4 = vi.fn();
    const module = fakeDns({
      lookup: (host, opts, cb) => cb(null, '1.2.3.4', 4),
      resolve4,
    });
    const lookup = createFallbackLookup(module, silentLogger);

    const result = await promisify(lookup)('example.com');

    expect(result).toEqual({ address: '1.2.3.4', family: 4 });
    expect(resolve4).not.toHaveBeenCalled();
  });

  it('ENOTFOUND のとき DNS 直引きの結果で救済する（2026-08-02 の障害）', async () => {
    const module = fakeDns({
      lookup: (host, opts, cb) => cb(eaiError('ENOTFOUND')),
      resolve4: async () => ['52.196.128.139'],
    });
    const lookup = createFallbackLookup(module, silentLogger);

    const result = await promisify(lookup)('slack.com');

    expect(result).toEqual({ address: '52.196.128.139', family: 4 });
  });

  it('EAI_AGAIN でも救済する', async () => {
    const module = fakeDns({
      lookup: (host, opts, cb) => cb(eaiError('EAI_AGAIN')),
      resolve4: async () => ['10.0.0.1'],
    });
    const lookup = createFallbackLookup(module, silentLogger);

    await expect(promisify(lookup)('slack.com')).resolves.toEqual({ address: '10.0.0.1', family: 4 });
  });

  it('直引きも失敗したら元の getaddrinfo エラーを返す（本物の NXDOMAIN）', async () => {
    const module = fakeDns({
      lookup: (host, opts, cb) => cb(eaiError('ENOTFOUND')),
    });
    const lookup = createFallbackLookup(module, silentLogger);

    await expect(promisify(lookup)('nonexistent.invalid')).rejects.toMatchObject({ code: 'ENOTFOUND' });
  });

  it('ENOTFOUND 以外のエラーは直引きせずそのまま返す', async () => {
    const resolve4 = vi.fn();
    const err = new Error('permission denied');
    err.code = 'EPERM';
    const module = fakeDns({ lookup: (host, opts, cb) => cb(err), resolve4 });
    const lookup = createFallbackLookup(module, silentLogger);

    await expect(promisify(lookup)('example.com')).rejects.toMatchObject({ code: 'EPERM' });
    expect(resolve4).not.toHaveBeenCalled();
  });

  it('IP リテラルは直引きしない', async () => {
    const resolve4 = vi.fn();
    const module = fakeDns({ lookup: (host, opts, cb) => cb(eaiError('ENOTFOUND')), resolve4 });
    const lookup = createFallbackLookup(module, silentLogger);

    await expect(promisify(lookup)('127.0.0.1')).rejects.toMatchObject({ code: 'ENOTFOUND' });
    expect(resolve4).not.toHaveBeenCalled();
  });

  it('options.all で全件を配列で返す', async () => {
    const module = fakeDns({
      lookup: (host, opts, cb) => cb(eaiError('ENOTFOUND')),
      resolve4: async () => ['1.1.1.1', '2.2.2.2'],
      resolve6: async () => ['::1'],
    });
    const lookup = createFallbackLookup(module, silentLogger);

    const result = await promisify(lookup)('slack.com', { all: true });

    expect(result).toEqual([
      { address: '1.1.1.1', family: 4 },
      { address: '2.2.2.2', family: 4 },
      { address: '::1', family: 6 },
    ]);
  });

  it('family: 6 を指定したら v6 だけ引く', async () => {
    const resolve4 = vi.fn();
    const module = fakeDns({
      lookup: (host, opts, cb) => cb(eaiError('ENOTFOUND')),
      resolve4,
      resolve6: async () => ['2606:4700::1111'],
    });
    const lookup = createFallbackLookup(module, silentLogger);

    const result = await promisify(lookup)('slack.com', { family: 6 });

    expect(result).toEqual({ address: '2606:4700::1111', family: 6 });
    expect(resolve4).not.toHaveBeenCalled();
  });

  it('(host, family, cb) の3引数形も受け付ける', async () => {
    const module = fakeDns({
      lookup: (host, opts, cb) => cb(eaiError('ENOTFOUND')),
      resolve4: async () => ['1.2.3.4'],
    });
    const lookup = createFallbackLookup(module, silentLogger);

    const address = await new Promise((resolve, reject) =>
      lookup('slack.com', 4, (err, addr) => (err ? reject(err) : resolve(addr))),
    );

    expect(address).toBe('1.2.3.4');
  });

  it('救済したことを warn で記録する', async () => {
    const logger = { ...silentLogger, warn: vi.fn() };
    const module = fakeDns({
      lookup: (host, opts, cb) => cb(eaiError('ENOTFOUND')),
      resolve4: async () => ['1.2.3.4'],
    });
    const lookup = createFallbackLookup(module, logger);

    await promisify(lookup)('slack.com');

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('fallback'),
      { hostname: 'slack.com', code: 'ENOTFOUND' },
    );
  });

  it('実際の DNS 直引きで名前を解決できる（getaddrinfo を強制失敗させた統合確認）', async () => {
    const module = {
      lookup: (host, opts, cb) => cb(eaiError('ENOTFOUND')),
      promises: dns.promises, // 直引きだけ本物
    };
    const lookup = createFallbackLookup(module, silentLogger);

    const result = await promisify(lookup)('slack.com');

    expect(result.family).toBe(4);
    expect(result.address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  });
});
