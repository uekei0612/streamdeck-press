/**
 * どの押し方で走らせるか。**キーの生イベントは `keyDown` と `keyUp` の 2 つだけ**
 * なので、そこから 8 通りを組み立てる。
 *
 * ## 名前はフットコントローラーに合わせる
 *
 * Morningstar MC6 Pro などのフットコントローラーを使っている人が覚え直さずに済むよう、
 * そのトリガー動作の並びから、**Stream Deck のキーで検出できるものだけ**を採った。
 *
 * | ここでの名前 | MC6 Pro | いつ走るか |
 * |---|---|---|
 * | `press`        | Press              | 押した瞬間 |
 * | `release`      | Release            | 離した瞬間 |
 * | `short`        | —                  | 閾値より前に離したとき |
 * | `long`         | Long Press         | 押したまま閾値を跨いだ瞬間 |
 * | `long-release` | Long Press Release | 長押しのまま離したとき |
 * | `repeat`       | Long Press Scroll  | 閾値のあと、間隔ごとに何度でも |
 * | `double`       | Double Tap         | 2 回目を押した瞬間 |
 * | `double-long`  | Long Double Tap    | 2 回目を押したまま閾値を跨いだ瞬間 |
 *
 * ## 同時に走るものと、排他のもの
 *
 * **`press` と `long` は両方走る**（MC6 Pro もそう）。押した瞬間に何かして、
 * 押し続けたらもう 1 つ、が自然に書ける。
 * **`short` と `long` は排他** — 長押しが出たら短押しは出さない。
 *
 * ## ダブルタップを使うと短押しが遅れる
 *
 * 2 回目の `keyDown` を待つ猶予がいるので、**`double` 系を設定したキーだけ**
 * `short` の実行が `doubleMs` ぶん遅れる。設定していないキーは即時のまま。
 * MC6 Pro でも同じ性質で、避けようがない（未来を見ないと単押しか二度押しか決まらない）。
 * `press` と `release` は遅らせない — **即時性がほしくて選ぶトリガー**だから。
 */

export const TRIGGERS = [
	"press",
	"release",
	"short",
	"long",
	"long-release",
	"repeat",
	"double",
	"double-long",
] as const;

export type Trigger = (typeof TRIGGERS)[number];

export function isTrigger(s: string): s is Trigger {
	return (TRIGGERS as readonly string[]).includes(s);
}

/** 足で踏む前提の既定値。手より長め。 */
export const DEFAULT_LONG_MS = 500;
export const DEFAULT_INTERVAL_MS = 400;
/** 2 回目を待つ猶予。**長すぎると短押しが鈍く感じる。** */
export const DEFAULT_DOUBLE_MS = 250;

export type Timings = { longMs: number; intervalMs: number; doubleMs: number };

export const DEFAULT_TIMINGS: Timings = {
	longMs: DEFAULT_LONG_MS,
	intervalMs: DEFAULT_INTERVAL_MS,
	doubleMs: DEFAULT_DOUBLE_MS,
};

export type DetectorConfig = {
	/** 設定されているトリガー。**無いものはタイマーすら起こさない** */
	has: (t: Trigger) => boolean;
	timings: Timings;
	fire: (t: Trigger) => void;
};

type State = {
	cfg: DetectorConfig;
	downAt: number;
	/** 2 回目の押下か */
	second: boolean;
	/** 長押しが出たか。**出ていたら短押しは出さない** */
	firedLong: boolean;
	longTimer: ReturnType<typeof setTimeout> | null;
	repeatTimer: ReturnType<typeof setInterval> | null;
	/** ダブルタップ待ちで保留している短押し */
	shortTimer: ReturnType<typeof setTimeout> | null;
	/** 直前に離した時刻。ダブルタップの判定に使う */
	lastUpAt: number | null;
};

const keys = new Map<string, State>();

function state(id: string, cfg: DetectorConfig): State {
	const prev = keys.get(id);
	const s: State = {
		cfg,
		downAt: 0,
		second: false,
		firedLong: false,
		longTimer: null,
		repeatTimer: null,
		shortTimer: prev?.shortTimer ?? null,
		lastUpAt: prev?.lastUpAt ?? null,
	};
	keys.set(id, s);
	return s;
}

/** **タイマーの中の例外は誰も拾えない。** プラグインごと落とさない。 */
function fire(cfg: DetectorConfig, t: Trigger): void {
	if (!cfg.has(t)) return;
	try {
		cfg.fire(t);
	} catch {
		/* 呼び出し側でログに出す */
	}
}

/** 押した瞬間に呼ぶ。 */
export function down(id: string, cfg: DetectorConfig, now = Date.now()): void {
	const prev = keys.get(id);
	const wantsDouble = cfg.has("double") || cfg.has("double-long");
	const isSecond =
		wantsDouble && prev?.lastUpAt !== null && prev?.lastUpAt !== undefined && now - prev.lastUpAt <= cfg.timings.doubleMs;

	// 2 回目が来たら、**1 回目の短押しは無かったことにする**
	if (prev?.shortTimer) {
		clearTimeout(prev.shortTimer);
		prev.shortTimer = null;
	}

	const s = state(id, cfg);
	s.downAt = now;
	s.second = isSecond;
	s.lastUpAt = prev?.lastUpAt ?? null;
	s.shortTimer = null;

	// **2 回目でも `press` は出す。** 実際に押しているのだから出ないのはおかしいし、
	// 出さないと `release` だけが出て**モーメンタリが片方通行になる**
	// （2026-08-06 の実機で `CC100=127` が 1 回・`CC100=0` が 2 回出て気づいた）。
	// `double` は**それに加えて**出る
	fire(cfg, "press");

	if (isSecond) {
		fire(cfg, "double");
		if (cfg.has("double-long")) {
			s.longTimer = setTimeout(() => {
				s.firedLong = true;
				fire(cfg, "double-long");
			}, cfg.timings.longMs);
		}
		return;
	}

	// **要らないタイマーは起こさない。** 使っていない機能で電池を焼かない
	if (cfg.has("long") || cfg.has("long-release") || cfg.has("repeat")) {
		s.longTimer = setTimeout(() => {
			s.firedLong = true;
			fire(cfg, "long");
			if (cfg.has("repeat")) {
				// **閾値に届いた時点で 1 回目を出す。** 「押し続けたのに間隔ぶん何も起きない」
				// と、効いていないのか遅いのか区別が付かない（totalmix の `hold.ts` も
				// 押した直後に 1 段動かしている）
				fire(cfg, "repeat");
				s.repeatTimer = setInterval(() => fire(cfg, "repeat"), Math.max(50, cfg.timings.intervalMs));
			}
		}, cfg.timings.longMs);
	}
}

/** 離した瞬間に呼ぶ。 */
export function up(id: string, now = Date.now()): void {
	const s = keys.get(id);
	if (s === undefined) return; // 押下の記録が無ければ何もしない（再起動を跨いだなど）

	if (s.longTimer) clearTimeout(s.longTimer);
	if (s.repeatTimer) clearInterval(s.repeatTimer);
	s.longTimer = null;
	s.repeatTimer = null;
	s.lastUpAt = now;

	fire(s.cfg, "release");

	if (s.second) return; // 2 回目の離しは v1 では何も持たせない
	if (s.firedLong) {
		fire(s.cfg, "long-release");
		return;
	}

	// ここまで来たら短押し。**ダブルタップを使うキーだけ 2 回目を待つ**
	const wantsDouble = s.cfg.has("double") || s.cfg.has("double-long");
	if (!s.cfg.has("short")) return;
	if (!wantsDouble) {
		fire(s.cfg, "short");
		return;
	}
	s.shortTimer = setTimeout(() => {
		s.shortTimer = null;
		fire(s.cfg, "short");
	}, s.cfg.timings.doubleMs);
}

/** キーが盤面から消えたときに呼ぶ。**タイマーを必ず捨てる**（面の切替で毎回起きる）。 */
export function forget(id: string): void {
	const s = keys.get(id);
	if (s) {
		if (s.longTimer) clearTimeout(s.longTimer);
		if (s.repeatTimer) clearInterval(s.repeatTimer);
		if (s.shortTimer) clearTimeout(s.shortTimer);
	}
	keys.delete(id);
}
