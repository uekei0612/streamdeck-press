/**
 * キー画像の送出。**前回と同じ画像なら送らない。**
 *
 * metronome で実際に踏んだ問題への対策をそのまま持ち込む。
 * Stream Deck との通信は WebSocket 1 本で、`setImage` はそこに SVG を流し込む。
 * 高頻度で全キーぶん送ると本数が積み上がり、接続が異常切断されて
 * `RangeError: Invalid WebSocket frame: invalid status code 1006` で落ちる。
 *
 * 1 押しで何本も送るキーや、異常の絵の出し入れが続くと同じ轍を踏む。最初から入れておく。
 */

const lastSent = new Map<string, string>();

type Paintable = { setImage(image?: string): Promise<void> };

/**
 * 画像を送る。**空文字を渡すと manifest の静的アイコンに戻す。**
 *
 * 状態がまだ届いていないキーに中途半端な絵を描くと、静的アイコンを潰して
 * 「アイコンが表示されない」ように見える。
 */
export function paint(id: string, action: Paintable, image: string): void {
	if (lastSent.get(id) === image) return;
	lastSent.set(id, image);
	void action.setImage(image === "" ? undefined : image);
}

export function forgetPaint(id: string): void {
	lastSent.delete(id);
}

/** テスト用。何回実際に送ったか。 */
export function paintedCount(): number {
	return lastSent.size;
}
