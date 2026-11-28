/**
 * thread-queue.mjs — スレッド単位の割り込み（Esc 相当）制御
 *
 * 意図: 同一スレッドで応答中に新メッセージが来たら、並行で別プロセスを resume 起動するのではなく、
 * 走行中プロセスを中断（AbortController → SIGTERM）してから最新の runOnce で resume し直す。
 * 「同一スレッドで生きているプロセスは最大1つ」を保証し、同一セッションファイルへの二重書き込み
 * （競合・作業消失）を防ぐ。ターミナルの Esc → 追記と同じ感覚。別スレッドは互いに干渉せず並行。
 *
 * coalescing single-flight:
 * - 走行中に来た runOnce は「次に走らせる関数」として保持し、現在を abort する。
 * - 複数たまったら最新だけが残る（古いものは上書き）。runOnce は呼ばれるたびに最新スレッド状態を
 *   読み直して prompt を組む設計なので、上書きで落ちた分の内容も差分プロンプトで拾える。
 */

// key（threadTs）-> { controller, nextRun, promise }
const state = new Map();

/**
 * 指定スレッドが現在実行中か。
 * @param {string} key
 * @returns {boolean}
 */
export function isThreadBusy(key) {
  return state.has(key);
}

/**
 * スレッド単位で runOnce を実行する。走行中に同一 key で呼ばれたら現在を中断し、最新 runOnce を次に走らせる。
 *
 * @param {string} key - スレッドキー（threadTs）
 * @param {(signal: AbortSignal) => Promise<any>} runOnce - 実行関数。abort されたら SIGTERM 等で速やかに終わること。
 * @returns {Promise<void>} 当該スレッドの実行ループが落ち着くまで解決しない（割り込み側は即解決）
 */
export async function runInterruptible(key, runOnce) {
  const existing = state.get(key);
  if (existing) {
    existing.nextRun = runOnce;        // 最新を次に走らせる（古い nextRun は上書き）
    existing.controller?.abort();      // 走行中を中断
    return existing.promise;
  }

  const entry = { controller: null, nextRun: runOnce, promise: null };
  entry.promise = (async () => {
    try {
      while (entry.nextRun) {
        const fn = entry.nextRun;
        entry.nextRun = null;
        const ac = new AbortController();
        entry.controller = ac;
        try {
          await fn(ac.signal);
        } catch (e) {
          // abort 由来の例外（中断で子プロセスが kill された等）は想定内 → 握り潰してループ継続。
          // それ以外の本物のエラーは伝播させる。
          if (!ac.signal.aborted) throw e;
        }
      }
    } finally {
      state.delete(key);
    }
  })();
  state.set(key, entry);
  return entry.promise;
}
