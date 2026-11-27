/**
 * 異常のときだけキーの絵を上書きする。**通常時は何も描かない。**
 *
 * ## なぜ描かないのか
 *
 * このキーは汎用で、どこに置かれるか分からない。全部を SVG で描くと、
 * **利用者が自分で選んだアイコンとタイトルを奪う**ことになる。
 * 置く場所も用途もばらばらなキーで絵を固定するのは、得より損が大きい。
 *
 * ## その代わり、黙って壊れない
 *
 * MIDI のキーは、ポートが消えても押すまで（押しても）気づけない。
 * だから**異常だけは絵で出す**。直ったら `setImage()` を引数なしで呼び、
 * 利用者が設定した絵に戻す。
 *
 * 描き方の注意:
 * **`font-size` は書いた値の半分の px で出る**（viewBox 144 / 実寸 72）ので、
 * 漢字は 18 (=9px) を下回らせない。
 */

import { paint, forgetPaint } from "./paint";

const SIZE = 144;
const PANEL = "#1A1D1E";
const ALERT = "#D4703A";
const LABEL = "#9BA3A6";

/** 異常の種類。**「押しても何も起きない」の理由を書き分ける。** */
export type Trouble =
	| { kind: "no-port"; port: string }
	| { kind: "send-failed"; detail: string }
	| { kind: "untrusted" }
	| { kind: "bad-recipe"; count: number };

const WORDS: Record<Trouble["kind"], { head: string; body: string }> = {
	"no-port": { head: "MIDI", body: "No port" },
	"send-failed": { head: "MIDI", body: "Send failed" },
	untrusted: { head: "KEY", body: "No access" },
	"bad-recipe": { head: "SETUP", body: "Bad recipe" },
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * 異常を描く。**下段に手がかりを 1 行**出す — 何が悪いか分からない絵は、
 * 何も出ないのとほとんど変わらない。
 */
export function troubleKey(t: Trouble): string {
	const { head, body } = WORDS[t.kind];
	const hint =
		t.kind === "no-port" ? t.port : t.kind === "bad-recipe" ? `${t.count} lines` : t.kind === "send-failed" ? t.detail : "Accessibility";

	// 長いポート名は切り詰めず、入るところまで。**どこを見に行って失敗したのかが
	// 分からないと直しようがない**
	const short = hint.length > 16 ? `${hint.slice(0, 15)}…` : hint;

	return (
		`<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">` +
		`<rect width="${SIZE}" height="${SIZE}" rx="10" fill="${PANEL}"/>` +
		`<text x="${SIZE / 2}" y="46" text-anchor="middle" font-family="Helvetica" font-size="15" letter-spacing="0.5" fill="${LABEL}">${head}</text>` +
		`<text x="${SIZE / 2}" y="82" text-anchor="middle" font-family="Helvetica" font-size="24" font-weight="bold" fill="${ALERT}">${body}</text>` +
		`<line x1="10" y1="99" x2="${SIZE - 10}" y2="99" stroke="#2E3335" stroke-width="1"/>` +
		`<text x="${SIZE / 2}" y="122" text-anchor="middle" font-family="Helvetica" font-size="${short.length > 10 ? 14 : 18}" fill="${LABEL}">${esc(short)}</text>` +
		`</svg>`
	);
}

type Target = { setImage(image?: string): Promise<void> };

/**
 * 異常なら上書き、直ったら戻す。
 *
 * `paint` が「前回と同じなら送らない」を持っているので、毎回呼んでよい
 * （`setImage` を流しすぎると WebSocket が落ちる。`paint.ts`）。
 */
export function showTrouble(id: string, target: Target, t: Trouble | null): void {
	// **空文字を渡すと利用者が設定した絵に戻る**（`paint.ts`）
	paint(id, target, t === null ? "" : troubleKey(t));
}

export function forgetTrouble(id: string): void {
	forgetPaint(id);
}
