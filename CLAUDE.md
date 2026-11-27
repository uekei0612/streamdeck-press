# CLAUDE.md

Stream Deck 用の「2 段キー」(`com.uenokei.press`)。押し方ごとに別のステップ列を走らせる
汎用キー。**このリポジトリが正**で、ここで直接開発する。ドキュメント・コメントは日本語。

## コマンド

```bash
npm install
npm run build      # native/midi-io.c + native/keystroke.c (clang, universal) + rollup → *.sdPlugin/bin/
npm run emulate    # Stream Deck 無しのテスト (src/emulate.ts)。落ちると終了コード 1
npx streamdeck link com.uenokei.press.sdPlugin
npx streamdeck validate com.uenokei.press.sdPlugin
```

`clang` には Xcode Command Line Tools が要る。

**`streamdeck restart` は再起動しない** (「Restarted」と出るが pid が変わらない)。ビルドを
実機に反映するには **Stream Deck を終了して起動し直す**。

**動かしたまま `npm run build` しない。** `bin/midi-io` を上書きして、走っている常駐が
落ちる。JS だけ直すなら `npx rollup -c` はネイティブに触らない。

## リリース

`manifest.json` の `Version` を上げてコミットし、**同じ版のタグ** (`v0.1.1.0`) を push する。
`.github/workflows/ci.yml` が macOS ランナーでテスト → universal ビルド → validate →
pack → Releases まで行う。タグと `Version` が食い違うと止まる。

**`streamdeck pack` を `.sdPlugin` に直接向けると `manifest.json` を書き直す**
(`--dry-run` でも)。手元で固めるなら写しに対して。

公開版の manifest は `Nodejs.Debug: "disabled"` のまま保つ。

## 作り

- **語彙は自前。** 他プラグインのアクションは起動できない (本体だけが全プラグインの
  WebSocket を握っている)。ステップは `key` / `cc` / `pc` / `wait`、トリガーは 8 種類
- **パーサ・トリガー判定・実行器は純関数** (`steps.ts` / `slots.ts` / `triggers.ts` / `run.ts`)。
  実行器は出口 (`Sink`) を注入する形なので、`emulate.ts` で実機無しに確かめられる
- **MIDI の送信口はプラグイン全体で 1 本** (`midi.ts`)。常駐の `bin/midi-io` に標準入力で
  バイト列を流す。キーごとに開くと CoreMIDI から重複して届く
- **キーストロークは 1 打ごとに `bin/keystroke` を起こす** (`keystroke.ts`)。権限が無ければ
  終了コード 3 → キーに「No access」を出す
- **状態は持たない。** 送ったことは知っていても、機材がどうなったかは知らない
- **キーの絵は利用者のもの** (`status.ts`)。異常のときだけ上書きし、直ったら戻す
- 旧い設定 (短押し / 長押しの 2 欄 + `mode`) は読むときに移行する (`slots.ts` の `fromLegacy`)。
  **既に置いたキーを壊さないため、消さない**

## 押さえるべきこと

- **`@action({ UUID })` は manifest の `Actions[].UUID` と完全一致させる**
- **`sendToPropertyInspector` は `streamDeck.ui` にある。** `ev.action` 側で呼ぶと黙って失敗し、
  設定画面のポート一覧が「探しています…」のまま止まる
- **同じ画像は送らない** (`paint.ts`)。流しすぎると WebSocket が切れて落ちる
- **`midi-io` のプロセスの exit は「今の」プロセスかを見る** (`midi.ts`)。開き直しの直後に
  古い exit が届くと、生きている接続を落として以後送れなくなる
- **ポート名は手打ちさせない。** 設定画面は `midi-io --list` の一覧から選ばせる
- **SVG の `font-size` は書いた値の半分の px で出る** (viewBox 144 / 実寸 72)
- アクションを足したら**一覧のアイコンも足す**。validate は @1x の欠落しか見ない

## テストの書き方

**キー 1 枚を 1 回押す形で書かない。** 実機の不具合はほぼ全部**押した順**で壊れる。
押す・離す・待つを並べ、1 手ごとに出たトリガーと送ったものを全部見る。

## 設定画面

- ラベルは全角 7 文字まで (sdpi の格子は実質 84px)。名前だけ置く
- 説明は「何が起きるか」だけ。「なぜそうしたか」は書かない
- 内部のファイル名を出さない

## コミット

件名は `要約`、本文に「なぜそうしたか」。
