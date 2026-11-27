/*
 * midi-io — CoreMIDI の入出力。受けたものを標準出力へ、標準入力のものを送る。
 *
 * このプラグインは**送るだけ**で、受信した行は読まない (`src/midi.ts` は `#` の行だけ
 * 見る)。受信側も残してあるのは、同じ道具を「読む側」のプラグインでも使い回すため。
 *
 * ## なぜ Node ではなく C か
 *
 * MIDI の Node パッケージはネイティブビルドを伴い、**実行時のランタイムが
 * Stream Deck 同梱の Node** (manifest の `Nodejs.Version`) なので ABI が合う保証が
 * ない。小さな常駐プロセスを標準入出力でつなぐ形にしておけば、その心配が無い。
 *
 * ## 出力
 *
 * 1 行 1 メッセージの JSON。ステータスバイトから始まる生バイトをそのまま渡し、
 * **解釈は一切しない**。
 *
 *     {"t":123456789,"b":[176,17,127]}
 *
 * 状態の変化は `#` で始まる行で伝える。JSON ではないので読む側は捨ててよい。
 *
 *     # connected <ポート名>
 *     # disconnected
 *     # out-connected <ポート名>
 *     # out-missing
 *
 * ## 入力 (送信)
 *
 * 1 行 1 メッセージ。**10 進のバイト列を空白区切り**で書く。JSON を読ませないのは、
 * ここで構文解析を増やしたくないから (解釈は全て TypeScript 側の仕事)。
 *
 *     190 17 127
 *     240 0 33 36 ... 247
 *
 * 配線によっては、送ったものが THRU を回って自分にも返ってくる。異常ではない。
 *
 * ## 拾わないもの
 *
 * - **System Realtime (0xF8–0xFF)**。同じポートに MIDI クロックが流れていると
 *   24 PPQN = 毎秒 40 本が延々届き、標準出力が埋まる。**量の問題なので手前で落とす**。
 *
 * SysEx は**捨てない** (プリセットの選択を SysEx で送ってくる機材がある)。
 * 複数パケットにまたがる場合があるので溜めて組み立てる。途中で溢れたものは
 * **出さずに捨てる** — 半端なバイト列を渡すと別のメッセージとして誤読されうる。
 *
 * ## 機材の抜き差し
 *
 * **USB 機器は電源を切ると CoreMIDI の一覧から消える。** 起動時に見つからなくても
 * 終了せず、`kMIDIMsgSetupChanged` を待って繋ぎ直す。機材の電源が後から入るのは
 * 普通のことなので、必須。
 *
 * ビルド:
 *   clang -O2 -Wall -o bin/midi-io native/midi-io.c \
 *         -framework CoreMIDI -framework CoreFoundation
 *
 * 使い方:
 *   midi-io "ポート名"
 *   midi-io --list            送り先の一覧を出して終わる
 *
 * **入力側と出力側は同じ名前**で引く。名前で引くので、片方だけ無くても動く。
 */

#include <CoreFoundation/CoreFoundation.h>
#include <CoreMIDI/CoreMIDI.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static MIDIClientRef gClient = 0;
static MIDIPortRef gPort = 0;
static MIDIPortRef gOutPort = 0;
static MIDIEndpointRef gConnected = 0;
static MIDIEndpointRef gDest = 0;
static char gWanted[256] = "";

/** CFString を UTF-8 の C 文字列へ。失敗したら空文字。 */
static void cfstr(CFStringRef s, char *out, size_t n) {
	out[0] = '\0';
	if (s) CFStringGetCString(s, out, (CFIndex)n, kCFStringEncodingUTF8);
}

static void emit_status(const char *fmt, const char *arg) {
	if (arg) printf("# %s %s\n", fmt, arg);
	else printf("# %s\n", fmt);
	fflush(stdout);
}

/* SysEx の組み立て。パケットをまたぐことがあるので溜める。
 * 実測で見ているのは 16 バイトだが、機種によっては長い。溢れたら捨てる。 */
#define SYSEX_MAX 256
static Byte gSysex[SYSEX_MAX];
static int gSysexLen = 0;
static int gSysexOverflow = 0;

static void emit_bytes(const Byte *b, int n, UInt64 ts) {
	printf("{\"t\":%llu,\"b\":[", (unsigned long long)ts);
	for (int j = 0; j < n; j++) printf(j ? ",%u" : "%u", b[j]);
	printf("]}\n");
}

/**
 * 受信コールバック。**リアルタイムスレッドで呼ばれる**ので、確保も待ちもしない。
 * printf は行バッファなので 1 行ずつ出る。
 */
static void on_packets(const MIDIPacketList *pkts, void *ctx, void *src) {
	(void)ctx;
	(void)src;
	const MIDIPacket *p = &pkts->packet[0];

	for (UInt32 i = 0; i < pkts->numPackets; i++) {
		UInt16 n = p->length;
		UInt16 k = 0;

		while (k < n) {
			Byte status = p->data[k];

			/* SysEx の途中なら、終端まで溜め続ける。**System Realtime は SysEx の
			 * 途中にも割り込める**ので、先に弾いておく必要がある。 */
			if (gSysexLen > 0) {
				if (status >= 0xf8) { k++; continue; }
				if (gSysexLen < SYSEX_MAX) gSysex[gSysexLen++] = status;
				else gSysexOverflow = 1;
				k++;
				if (status == 0xf7) {
					if (!gSysexOverflow) emit_bytes(gSysex, gSysexLen, p->timeStamp);
					gSysexLen = 0;
					gSysexOverflow = 0;
				}
				continue;
			}

			/* データバイトから始まるのは running status。ラックの機材は使わない
			 * 想定だが、来たら組み立てられないので 1 バイト捨てて進む。 */
			if (status < 0x80) { k++; continue; }

			/* System Realtime は 1 バイトで、他のメッセージの途中にも割り込める。 */
			if (status >= 0xf8) { k++; continue; }

			/* SysEx の開始。ここから終端 (0xF7) まで溜める。 */
			if (status == 0xf0) {
				gSysex[0] = 0xf0;
				gSysexLen = 1;
				gSysexOverflow = 0;
				k++;
				continue;
			}

			/* チャンネルメッセージの長さ。Program Change と Channel Pressure だけ 2 バイト。 */
			Byte type = status & 0xf0;
			UInt16 len = (type == 0xc0 || type == 0xd0) ? 2 : 3;
			if (type == 0xf0) len = (status == 0xf2) ? 3 : (status == 0xf1 || status == 0xf3) ? 2 : 1;
			if (k + len > n) break; /* パケットをまたぐ。次のパケットで拾い直す */

			emit_bytes(&p->data[k], len, p->timeStamp);
			k += len;
		}

		fflush(stdout);
		p = MIDIPacketNext(p);
	}
}

/** 名前が一致する入力元を探して繋ぐ。見つからなければ何もしない。 */
static void try_connect(void) {
	if (gConnected) return;

	ItemCount count = MIDIGetNumberOfSources();
	for (ItemCount i = 0; i < count; i++) {
		MIDIEndpointRef src = MIDIGetSource(i);
		if (!src) continue;

		CFStringRef nameRef = NULL;
		char name[256];
		MIDIObjectGetStringProperty(src, kMIDIPropertyName, &nameRef);
		cfstr(nameRef, name, sizeof(name));
		if (nameRef) CFRelease(nameRef);

		if (strcmp(name, gWanted) != 0) continue;
		if (MIDIPortConnectSource(gPort, src, NULL) != noErr) continue;

		gConnected = src;
		emit_status("connected", name);
		return;
	}
}

/** 送り先を探す。**入力と同じ名前**で引く。 */
static void try_connect_out(void) {
	if (gDest) return;

	ItemCount count = MIDIGetNumberOfDestinations();
	for (ItemCount i = 0; i < count; i++) {
		MIDIEndpointRef dst = MIDIGetDestination(i);
		if (!dst) continue;

		CFStringRef nameRef = NULL;
		char name[256];
		MIDIObjectGetStringProperty(dst, kMIDIPropertyName, &nameRef);
		cfstr(nameRef, name, sizeof(name));
		if (nameRef) CFRelease(nameRef);

		if (strcmp(name, gWanted) != 0) continue;
		gDest = dst;
		emit_status("out-connected", name);
		return;
	}
}

/**
 * 標準入力を読んで送る。**別スレッドで回す** — `CFRunLoopRun()` が main を
 * 握って離さないため。`MIDISend` はスレッド安全。
 *
 * 1 行 = 1 メッセージ。10 進のバイト列を空白区切りで読む。**0x80 以上の
 * ステータスバイトから始まっていなければ捨てる** — 半端なものを鳴らさない。
 */
static void *stdin_loop(void *arg) {
	(void)arg;
	char line[4096];

	while (fgets(line, sizeof(line), stdin)) {
		Byte msg[1024];
		int n = 0;
		char *save = NULL;
		for (char *tok = strtok_r(line, " \t\r\n", &save); tok && n < (int)sizeof(msg);
		     tok = strtok_r(NULL, " \t\r\n", &save)) {
			long v = strtol(tok, NULL, 10);
			if (v < 0 || v > 255) { n = 0; break; }
			msg[n++] = (Byte)v;
		}
		if (n == 0 || msg[0] < 0x80) continue;
		if (!gDest) { emit_status("out-missing", NULL); continue; }

		Byte buf[1024 + 128];
		MIDIPacketList *pl = (MIDIPacketList *)buf;
		MIDIPacket *pkt = MIDIPacketListInit(pl);
		/* タイムスタンプ 0 = 即時。**遅延を入れない** — キーを押した感触に効く */
		pkt = MIDIPacketListAdd(pl, sizeof(buf), pkt, 0, (ByteCount)n, msg);
		if (pkt) MIDISend(gOutPort, gDest, pl);
	}
	return NULL;
}

/**
 * 機材の抜き差しでここに来る。**繋いでいた相手が消えたかは自分で確かめる**
 * 必要がある (CoreMIDI は「消えた」を個別には教えてくれない)。
 */
static void on_setup_changed(const MIDINotification *msg, void *ctx) {
	(void)ctx;
	if (msg->messageID != kMIDIMsgSetupChanged) return;

	if (gConnected) {
		int alive = 0;
		ItemCount count = MIDIGetNumberOfSources();
		for (ItemCount i = 0; i < count; i++) {
			if (MIDIGetSource(i) == gConnected) { alive = 1; break; }
		}
		if (!alive) {
			gConnected = 0;
			emit_status("disconnected", NULL);
		}
	}
	if (gDest) {
		int alive = 0;
		ItemCount count = MIDIGetNumberOfDestinations();
		for (ItemCount i = 0; i < count; i++) {
			if (MIDIGetDestination(i) == gDest) { alive = 1; break; }
		}
		if (!alive) {
			gDest = 0;
			emit_status("out-missing", NULL);
		}
	}
	try_connect();
	try_connect_out();
}

/**
 * 今ある送り先を 1 行ずつ出して終わる (`--list`)。
 *
 * **Property Inspector にポート名を手打ちさせないために足した**。手打ちの名前は、
 * ポートが消えたり名前が変わったりしても誰も気づかない。
 * 一覧から選ばせれば、少なくとも「設定した時点では在った」ことは保証できる。
 */
static void list_destinations(void) {
	ItemCount count = MIDIGetNumberOfDestinations();
	for (ItemCount i = 0; i < count; i++) {
		MIDIEndpointRef dst = MIDIGetDestination(i);
		if (!dst) continue;
		CFStringRef nameRef = NULL;
		char name[256];
		MIDIObjectGetStringProperty(dst, kMIDIPropertyName, &nameRef);
		cfstr(nameRef, name, sizeof(name));
		if (nameRef) CFRelease(nameRef);
		if (name[0] != '\0') printf("%s\n", name);
	}
	fflush(stdout);
}

int main(int argc, char **argv) {
	/* 一覧は常駐しない。**クライアントを作る前に返す** */
	if (argc > 1 && strcmp(argv[1], "--list") == 0) {
		list_destinations();
		return 0;
	}
	/* ポート名の既定値は持たない。**どの機材がつながっているかは人によって違う** */
	if (argc < 2 || argv[1][0] == '\0') {
		fprintf(stderr, "usage: midi-io \"port name\" | midi-io --list\n");
		return 2;
	}
	strncpy(gWanted, argv[1], sizeof(gWanted) - 1);
	gWanted[sizeof(gWanted) - 1] = '\0';

	if (MIDIClientCreate(CFSTR("press-io"), on_setup_changed, NULL, &gClient) != noErr) {
		fprintf(stderr, "MIDIClientCreate failed\n");
		return 1;
	}
	if (MIDIInputPortCreate(gClient, CFSTR("in"), on_packets, NULL, &gPort) != noErr) {
		fprintf(stderr, "MIDIInputPortCreate failed\n");
		return 1;
	}
	if (MIDIOutputPortCreate(gClient, CFSTR("out"), &gOutPort) != noErr) {
		fprintf(stderr, "MIDIOutputPortCreate failed\n");
		return 1;
	}

	emit_status("waiting", gWanted);
	try_connect();
	try_connect_out();

	pthread_t th;
	pthread_create(&th, NULL, stdin_loop, NULL);
	pthread_detach(th);

	/* 見つからなくても終了しない。ラックの電源が後から入るのが普通の運用。 */
	CFRunLoopRun();
	return 0;
}
