#!/usr/bin/env node
/**
 * 2026-03 の一度きりの復旧用スクリプト。当時のチャンネル・ts・文言を固定で再投稿するため、
 * 現在の運用で実行すると古い承認カードを再送し、古い approval id を現在の pending file に混入させる。
 * その危険を避けるため実行可能な処理は残さない。通常の承認動作は listener の実経路で検証する。
 */
console.error('manual-approval.mjs is an obsolete one-off recovery script and is intentionally disabled.');
console.error('Do not use it for routine approval verification; use scripts/verify/ with explicit test credentials instead.');
process.exit(1);
