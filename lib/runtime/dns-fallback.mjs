/**
 * dns-fallback.mjs — getaddrinfo が壊れたときに DNS 直引きへ自動フォールバックする。
 *
 * 意図: 2026-08-02、macOS の名前解決（mDNSResponder）が slack.com だけを
 * ENOTFOUND として握り続け、listener が 51 分間クラッシュループした。
 * このとき dns.resolve4('slack.com') は正常に応答していた。壊れていたのは
 * OS のリゾルバキャッシュだけで、ネットワークも DNS サーバも生きていた。
 * 復旧には `sudo killall -HUP mDNSResponder` という人手が必要で、
 * launchd の再起動を何度繰り返しても直らない種類の障害だった。
 *
 * Node の http/net は既定で dns.lookup（= OS の getaddrinfo）を使うため、
 * ここを差し替えて「getaddrinfo が名前を引けなかったときだけ」
 * DNS サーバへ直接問い合わせる（dns.resolve4/6 は c-ares 実装で
 * mDNSResponder を経由しない）。正常時は挙動が一切変わらない。
 *
 * import しただけで組み込み dns モジュールにパッチが当たる。
 * エントリポイント（bin/listener.mjs など）の先頭で読む。
 */

import dns from 'dns';
import net from 'net';
import { promisify } from 'util';
import { createLogger } from '../shared/logger.mjs';

// getaddrinfo の「引けなかった」系エラー。ここに該当したときだけ再試行する。
// EAI_AGAIN（一時的失敗）と ENOTFOUND（見つからない）は、OS キャッシュ汚染と
// 本物の NXDOMAIN が区別できないため、どちらも直引きで確かめる。
// lib/runtime/dns-recovery.mjs も同じ基準で「OS の名前解決が壊れているか」を判定するため export する。
export const RETRYABLE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENODATA', 'EAI_NODATA']);

/**
 * dns.lookup の引数は (host, cb) / (host, family, cb) / (host, options, cb) の3形。
 * options に正規化する。
 */
function normalizeOptions(options) {
  if (typeof options === 'function' || options == null) return {};
  if (typeof options === 'number') return { family: options };
  return options;
}

/**
 * DNS サーバへ直接問い合わせる。options.family / options.all を尊重する。
 * 1件も引けなければ throw し、呼び出し元は元の getaddrinfo エラーを返す。
 */
async function resolveDirect(dnsModule, hostname, options) {
  const families = options.family === 6 ? [6] : options.family === 4 ? [4] : [4, 6];
  const found = [];
  for (const family of families) {
    try {
      const resolve = family === 4 ? dnsModule.promises.resolve4 : dnsModule.promises.resolve6;
      for (const address of await resolve(hostname)) found.push({ address, family });
    } catch {
      // このファミリでは引けなかっただけ。次を試す。
    }
  }
  if (found.length === 0) throw new Error(`no DNS records for ${hostname}`);
  if (options.all) return [found];
  return [found[0].address, found[0].family];
}

/**
 * getaddrinfo 失敗時に DNS 直引きへ落ちる dns.lookup を作る。
 * dnsModule を引数に取るのはテストで差し替えるため。
 */
export function createFallbackLookup(dnsModule, logger) {
  const originalLookup = dnsModule.lookup;

  function fallbackLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const opts = normalizeOptions(options);

    return originalLookup(hostname, opts, (err, ...rest) => {
      // 成功 / 別種のエラー / そもそも IP リテラル なら素通し
      if (!err || !RETRYABLE_CODES.has(err.code) || !hostname || net.isIP(hostname) !== 0) {
        return callback(err, ...rest);
      }
      resolveDirect(dnsModule, hostname, opts).then(
        (result) => {
          logger.warn('getaddrinfo failed but direct DNS query succeeded — using fallback', {
            hostname,
            code: err.code,
          });
          callback(null, ...result);
        },
        () => callback(err, ...rest), // 直引きでも駄目なら本物の失敗
      );
    });
  }

  // util.promisify(dns.lookup) の戻り値の形を組み込みと揃える
  fallbackLookup[promisify.custom] = (hostname, options) =>
    new Promise((resolve, reject) => {
      fallbackLookup(hostname, options, (err, address, family) => {
        if (err) reject(err);
        else if (normalizeOptions(options).all) resolve(address);
        else resolve({ address, family });
      });
    });

  return fallbackLookup;
}

export function installDnsFallback(dnsModule = dns, logger = createLogger('dns-fallback')) {
  dnsModule.lookup = createFallbackLookup(dnsModule, logger);
}

installDnsFallback();
