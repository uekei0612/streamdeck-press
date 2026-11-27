/**
 * 2 段キー。**短押しと長押しで別のステップ列を走らせる。**
 *
 * 要点:
 *
 * - **他プラグインのアクションは起動できない**（本体だけが全プラグインの WebSocket を
 *   握っている）。だから語彙は自前で、
 *   v1 は `key` / `cc` / `pc` / `wait` の 4 つ
 * - **状態は持たない。** 送ったことは知っていても機材がどうなったかは知らない。
 *   そちらは読む側の仕事
 * - **キーの絵は利用者のもの。** 異常のときだけ上書きし、直ったら戻す
 */

import streamDeck from "@elgato/streamdeck";

import { Dual } from "./actions/dual";
import { midi } from "./midi";

streamDeck.logger.setLevel("info");

midi.setEvents({
	onLog: (line) => streamDeck.logger.info(`midi-io: ${line}`),
});

streamDeck.actions.registerAction(new Dual());
streamDeck.connect();
