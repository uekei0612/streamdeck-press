# 2 段キー (Two-Stage Key) for Stream Deck

A general-purpose Stream Deck key that runs a different list of steps depending on **how** you press it —
press, release, short, long, repeat, double tap. Each step is a keystroke or a MIDI message, written one per line.

[日本語は下にあります](#日本語)

```
[press]
cc 1 20 127

[release]
cc 1 20 0          # momentary: on only while held

[long 500]
key cmd+return
wait 450
pc 15 12
```

## Triggers

| Heading | Runs when |
|---|---|
| `[press]` | the key goes down |
| `[release]` | the key comes up. Pair with `[press]` for "only while held" |
| `[short]` | released before the long-press threshold |
| `[long 500]` | held past 500 ms (number optional) |
| `[long-release]` | released after a long press |
| `[repeat 500 400]` | after 500 ms, every 400 ms while held |
| `[double]` | the second press of a double tap |
| `[double-long]` | the second press is held past the threshold |

The names follow common MIDI foot controllers (e.g. Morningstar MC6 Pro).
`[press]` and `[long]` both fire; `[short]` and `[long]` are exclusive.
Using `[double]` delays `[short]` by the double-tap window.

## Steps

| Step | Meaning |
|---|---|
| `key cmd+return` | Keystroke. Modifiers `cmd` / `opt` / `ctrl` / `shift`; key by name or macOS key code |
| `cc 15 17 0` | Control Change: channel (1–16), controller, value |
| `pc 15 12` | Program Change: channel, program |
| `wait 450` | Wait (ms) |

Anything after `#` is a note. Steps run top to bottom and **stop at the first failure**.
A recipe with a typo runs nothing.

The key keeps the icon and title you set. The plugin only draws over it when something is wrong
(no MIDI port, send failed, no Accessibility permission, bad recipe), and restores it when fixed.

## Requirements

- **macOS 12 or later** (CoreMIDI and CGEvent; Windows is not supported)
- Stream Deck 7.1 or later
- Apple Silicon or Intel
- Keystrokes need Accessibility permission for Stream Deck

## Install

Download `com.uenokei.press.streamDeckPlugin` from [Releases](../../releases) and double-click it.

## Build from source

```bash
npm install
npm run build                                # native helpers (clang) + plugin.js
npx streamdeck link com.uenokei.press.sdPlugin
npm run emulate                              # tests, no Stream Deck needed
```

Requires the Xcode Command Line Tools for `clang`.

The UI and code comments are in Japanese.

## License

[MIT](LICENSE)

---

## 日本語

押し方ごとに別の手順を走らせる、Stream Deck の汎用キーです。押した瞬間・離した瞬間・短押し・長押し・
くり返し・ダブルタップを書き分けられます。手順はキーストロークと MIDI を 1 行 1 ステップで書きます。

### 書き方

`[見出し]` で押し方を区切り、その下に 1 行 1 ステップで書きます。`#` から後ろは注記です。
見出しとステップの一覧は上の表と同じで、設定画面からも開けます。

- `[press]` と `[long]` は両方走ります。`[short]` と `[long]` はどちらか一方です
- `[double]` を使うと `[short]` だけダブルタップの猶予ぶん遅れます
- 上から順に実行し、**途中で失敗したらそこで止めます**。書き損じがあれば 1 ステップも実行しません

キーの絵とタイトルは自分で設定できます。プラグインが上書きするのは、ポートが無い・送れない・
権限が無い・書き損じがある、のときだけで、直れば元に戻ります。

### 動作環境

- **macOS 12 以降**（CoreMIDI とキー入力を使うので、Windows では動きません）
- Stream Deck 7.1 以降
- Apple Silicon / Intel のどちらでも
- キーストロークには、Stream Deck にアクセシビリティの許可が要ります

### 入れ方

[Releases](../../releases) から `com.uenokei.press.streamDeckPlugin` を落として、ダブルクリックします。

### ソースからビルドする

上の「Build from source」と同じです。`clang` のために Xcode Command Line Tools が要ります。

### ライセンス

[MIT](LICENSE)
