// dsh-browser client half — a right-sidebar tab that shows a real browser.
//
// The Host relays a Chrome DevTools Protocol session (see lib/index.js); this
// panel draws the JPEG frames on a canvas and forwards the pointer/keyboard as
// CDP input events. Nothing here talks to the remote browser directly, and the
// page's cookies live in that browser, so the login session survives reloads.
window.__ModuleLoader__.load({
	id: "dsh-browser",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		var react = require("react");
		var h = react.createElement;

		const name = "browser-client";
		const inject = ["slots", "sidebarRightTabs", "sidebarRight"];
		const KIND = "web-browser";
		const TAB_ID = "dsh-browser/browser";
		const WS_PATH = "/dsh-browser/cdp";
		const SETTINGS_PATH = "/dsh-browser/settings";
		const STATUS_PATH = "/dsh-browser/status";

		/** Same defaults as the host: settings.json wins once it is fetched. */
		const DEFAULT_SETTINGS = { cdpUrl: "http://127.0.0.1:9222", quality: 80, width: 1920, height: 1080, zoom: 1, hiDpi: false, concurrency: 4, fps: 0, audioOutput: "none", audioQuality: "high", codec: "jpeg", transcodeTo: "none", losslessWebp: false, bitrate: 0, decode: "auto" };

		const MIN_ZOOM = 0.5;
		const MAX_ZOOM = 2;
		const MOVE_THROTTLE_MS = 60;

		const CSS = `
.wb-root{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12px;outline:none}
.wb-root:focus-visible{outline:none}
.wb-bar{display:flex;gap:4px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:0 0 auto}
.wb-btn{appearance:none;font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);border-radius:8px;padding:4px 9px;font-size:12px;line-height:1.4;white-space:nowrap;transition:background .12s ease,color .12s ease,border-color .12s ease,transform .08s ease}
.wb-btn:active{transform:scale(.96)}
.wb-btn-main{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);border-color:transparent;font-weight:600}
.wb-btn-main:hover{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);opacity:.88}
.wb-btn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.wb-btn:disabled{opacity:.45;cursor:default}
.wb-btn.wb-on{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary)}
.wb-url{flex:1;min-width:80px;height:28px;box-sizing:border-box;padding:0 9px;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;outline:none}
.wb-url:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary) 20%,transparent)}
.wb-stage{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#111;overflow:hidden;position:relative}
.wb-canvas{width:100%;height:100%;object-fit:contain;background:#0b0b0c;cursor:default;display:block}
.wb-hint{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:16px;font-size:12px;line-height:1.8;background:#0b0b0c;color:#e8e8ea}
.wb-hint code{background:#1c1c20;border:1px solid rgba(255,255,255,.16);color:#e8e8ea;border-radius:5px;padding:1px 5px;font-size:11px;word-break:break-all}
.wb-status{flex:0 0 auto;display:flex;align-items:center;gap:6px;padding:4px 8px;font-size:10px;color:var(--dsw-alias-label-tertiary);border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);white-space:nowrap;overflow:hidden}
.wb-dot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-error-primary)}
.wb-dot.is-ok{background:var(--dsw-alias-state-success-primary)}
.wb-health{flex:0 0 auto;font-weight:600;color:var(--dsw-alias-label-secondary)}
.wb-status-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.wb-panel{position:absolute;top:40px;right:8px;z-index:5;width:288px;max-height:calc(100% - 56px);overflow:auto;box-sizing:border-box;padding:12px 14px;border-radius:12px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);box-shadow:0 10px 30px rgba(0,0,0,.35);display:flex;flex-direction:column;gap:10px}
.wb-row{display:flex;align-items:center;gap:8px;justify-content:space-between}
.wb-label{flex:0 0 auto;min-width:56px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.wb-field{flex:1;min-width:0;height:24px;box-sizing:border-box;padding:0 7px;font:inherit;font-size:11px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;outline:none}
.wb-field:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent)}
select.wb-field{appearance:none;-webkit-appearance:none;padding-right:22px;cursor:pointer;background-image:linear-gradient(45deg,transparent 50%,var(--dsw-alias-label-tertiary) 50%),linear-gradient(135deg,var(--dsw-alias-label-tertiary) 50%,transparent 50%);background-position:calc(100% - 12px) 10px,calc(100% - 8px) 10px;background-size:4px 4px,4px 4px;background-repeat:no-repeat}
select.wb-field:hover{border-color:var(--dsw-alias-border-l1)}
.wb-range{accent-color:var(--dsw-alias-brand-primary)}
.wb-val{font-variant-numeric:tabular-nums}
.wb-range{flex:1;min-width:0;margin:0}
.wb-val{flex:0 0 auto;width:42px;text-align:right;font-size:11px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.wb-split{flex:0 0 10px;flex-shrink:0;cursor:row-resize;background:transparent;position:relative;touch-action:none}
.wb-split::after{content:"";position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:32px;height:3px;border-radius:2px;background:var(--dsw-alias-border-l2);opacity:.5;transition:opacity .12s ease,width .12s ease,background .12s ease}
.wb-split:hover::after{background:var(--dsw-alias-brand-primary);opacity:1;width:52px}
.wb-drawer{flex:0 0 auto;display:flex;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-base);transition:height .14s ease}
.wb-logs{flex:1;min-height:0;padding:6px 10px 8px;border-top:1px solid var(--dsw-alias-border-l1);font-size:10px;line-height:1.65;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow:auto;white-space:pre-wrap;word-break:break-word}
.wb-log-err{color:var(--dsw-alias-state-error-primary)}
.wb-note{flex:1;min-width:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);word-break:break-word}
.wb-note.wb-warn{color:var(--dsw-alias-state-error-primary);font-weight:600}
.wb-foot{display:flex;align-items:center;gap:6px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}
.wb-actions{display:flex;gap:6px;flex:1;justify-content:flex-end}
.wb-panel::-webkit-scrollbar{width:8px}
.wb-panel::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l2);border-radius:4px}
.wb-panel::-webkit-scrollbar-track{background:transparent}
.wb-panel>div[class=wb-row]:nth-of-type(4){margin-top:2px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}
.wb-panel .wb-note{color:var(--dsw-alias-label-tertiary);font-size:10px}
.wb-foot .wb-note{flex:1;min-width:0}
.wb-field[type=number]{min-width:64px}
`;

		function styleOnce() {
			if (document.getElementById("dsh-browser-style") !== null) return;
			const el = document.createElement("style");
			el.id = "dsh-browser-style";
			el.textContent = CSS;
			document.head.appendChild(el);
		}

		/** CDP 地址是否指向本机（决定「关闭/打开」是否归本插件管）。 */
		function isLocalCdpUrl(url) {
			try {
				const hostName = new URL(url).hostname;
				return hostName === "127.0.0.1" || hostName === "localhost" || hostName === "::1" || hostName === "[::1]";
			} catch (e) { return false; }
		}

		/** 五档编码组合 ↔ 设置字段。 */
		/** 只有两档：JPEG（快）与 PNG（无损）。 */
		function codecKey(settings) {
			return settings.codec === "png" ? "png" : "jpeg";
		}

		function parseCodecKey(key) {
			return { codec: key === "png" ? "png" : "jpeg", transcodeTo: "none", losslessWebp: false };
		}

		function clamp(value, min, max, fallback) {
			const number = Number(value);
			if (!Number.isFinite(number)) return fallback;
			return Math.min(max, Math.max(min, number));
		}

		function browserDefinition() {
			return {
				id: TAB_ID,
				kind: KIND,
				multiple: true,
				keepMounted: true,
				priority: "extension",
				title: () => "浏览器",
				guide: [{
					id: "web-browser",
					order: 220,
					title: () => "网页浏览器",
					description: () => "内嵌真实浏览器（CDP 画面），可登录/刷视频",
				}],
			};
		}

		/**
		 * 把一个标签座席接上它自己的导航参数：`{ url }` 打开指定页面，
		 * `{ fresh: true }` 是"新开的空标签"（不回落到上次的页面）。
		 */
		function BrowserTabEntry(props) {
			const useTabInfo = props !== undefined && props !== null && typeof props.useTabInfo === "function"
				? props.useTabInfo
				: null;
			let info = null;
			try {
				info = useTabInfo === null ? null : useTabInfo();
			} catch (error) {
				info = null;
			}
			const navigation = info === null || info === undefined ? null : info.tab.navigation;
			const params = navigation === null ? null : navigation.params;
			const initialUrl = params !== null && params !== undefined && typeof params.url === "string" ? params.url : "";
			// 只有「从引导页直接打开的标签」（没有导航参数）才恢复上次的页面；
			// 点「＋」或点链接弹出的新标签一律从空白开始，不复制别的标签的会话。
			const fromPopup = params !== null && params !== undefined && params.fromPopup === true;
			const restore = params !== null && params !== undefined
				&& params.fresh !== true
				&& typeof params.url !== "string";
			const fresh = !restore;
			const revision = navigation === null ? 0 : navigation.revision;
			if (info === null) console.warn("[browser] 读不到标签导航参数，按新标签处理（从空白页开始）");
			return h(BrowserTab, { info, initialUrl, revision, fresh, fromPopup });
		}

		/** Map a keyboard event to a CDP dispatchKeyEvent payload. */
		function keyPayload(event, type) {
			const payload = {
				type,
				key: event.key,
				code: event.code,
				windowsVirtualKeyCode: event.keyCode || 0,
				nativeVirtualKeyCode: event.keyCode || 0,
				text: type === "keyDown" && event.key.length === 1 ? event.key : undefined,
				modifiers: (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0),
			};
			return payload;
		}

		/**
		 * 每个浏览器标签自带一份导航参数：`{ url }` 表示这个标签要打开哪一页，
		 * `{ fresh: true }` 表示新开的空标签（不要回落到"上次的页面"）。
		 */
		function BrowserTab({ info, initialUrl, revision, fresh, fromPopup }) {
			const actions = info === null || info === undefined ? null : info.tab.actions;
			const [connected, setConnected] = react.useState(false);
			const [status, setStatus] = react.useState("未连接");
			const [url, setUrl] = react.useState(() => (typeof initialUrl === "string" ? initialUrl : ""));
			const [title, setTitle] = react.useState("");
			const [ready, setReady] = react.useState(false);
			const [settings, setSettings] = react.useState(() => ({ ...DEFAULT_SETTINGS }));
			const [panelOpen, setPanelOpen] = react.useState(false);
			// Result of the last /dsh-browser/status probe: tells "wrong address" apart
			// from "browser not running", which reads identically in the bar.
			const [probeNote, setProbeNote] = react.useState("");
			const [draft, setDraft] = react.useState(() => ({ ...DEFAULT_SETTINGS }));
			const [zoom, setZoom] = react.useState(1);
			const [stats, setStats] = react.useState({ fps: 0, frameKb: 0, rttMs: 0 });
			const [saving, setSaving] = react.useState(false);
			const [savedNote, setSavedNote] = react.useState("");
			const [settingsReady, setSettingsReady] = react.useState(false);
			const [restarting, setRestarting] = react.useState(false);
			const [audioDevices, setAudioDevices] = react.useState([]);
			// 后端回显的「真实生效配置」；和面板选择不一致时会明示。
			const [applied, setApplied] = react.useState(null);
			const audioRef = react.useRef({ ctx: null, node: null, pending: [], starting: false });
			// 二进制帧可能被拆成奇数长度，留一个字节到下一帧，保证 s16le 采样对齐。
			const audioCarryRef = react.useRef(new Uint8Array(0));
			// PCM 声道数（Host 通过 {op:'audio-format'} 告知：高质量=2，低质量=1）。
			const audioChannelsRef = react.useRef(2);
			const [clearing, setClearing] = react.useState(false);
			// 状态灯：运行=绿；卡顿/资源紧张、崩溃/未启动=红。
			const [errorState, setErrorState] = react.useState(false);
			const [closedState, setClosedState] = react.useState(false);
			const [lagging, setLagging] = react.useState(false);
			const everReadyRef = react.useRef(false);
			const healthRef = react.useRef({ dropped: 0 });

			const rootRef = react.useRef(null);
			const wsRef = react.useRef(null);
			// 用户点了「关闭浏览器」后，不再自动重连（否则 3 秒后又会把无头拉起来）。
			const closedByUserRef = react.useRef(false);
			// 用户点了「断开」后不自动重连（直到点「重连」或重新打开）。
			const manualDisconnectRef = react.useRef(false);
			const canvasRef = react.useRef(null);
			const lastSent = react.useRef({ width: 0, height: 0 });
			const frameRef = react.useRef({ width: 1280, height: 800 });
			// The CDP input space: equal to the frame size for screencast frames, but
			// larger when a screenshot fallback frame was downscaled.
			const viewportRef = react.useRef({ width: 1280, height: 800 });
			const zoomRef = react.useRef(1);
			const hiDpiRef = react.useRef(false);
			const [hiDpi, setHiDpi] = react.useState(false);
			const moveRef = react.useRef({ at: 0, pending: null, timer: null });
			const drawRef = react.useRef({ busy: false, latest: null });
			// 已画过的最大帧序号：迟到的旧帧直接丢，避免画面闪回上一帧。
			const frameSeqRef = react.useRef(0);
			// 解码方式：auto = 有 WebCodecs 就优先（离屏、可走平台解码器），否则 createImageBitmap。
			const decodeRef = react.useRef("auto");
			const webCodecsRef = react.useRef(typeof window.ImageDecoder === "function");
			const statsRef = react.useRef({ frames: [], sent: 0, rtt: [] });
			const sampleStats = () => {
				const now = Date.now();
				const frames = statsRef.current.frames;
				while (frames.length > 0 && frames[0].at < now - 5000) frames.shift();
				const buckets = [0, 0, 0, 0, 0];
				for (const f of frames) {
					const age = Math.floor((now - f.at) / 1000);
					if (age >= 0 && age < 5) buckets[4 - age] += 1;
				}
				const complete = buckets.slice(0, 4);
				const partial = buckets[4];
				const partialFraction = (now % 1000) / 1000;
				const fps = (complete.reduce((a, b) => a + b, 0) + partial / Math.max(partialFraction, 0.2)) / 5;
				const bytes = frames.length === 0 ? 0 : frames.reduce((sum, f) => sum + f.bytes, 0) / frames.length;
				const rtt = statsRef.current.rtt;
				const rttMs = rtt.length === 0 ? 0 : rtt.reduce((sum, v) => sum + v, 0) / rtt.length;
				const fpsRounded = Math.round(fps * 10) / 10;
				const frameKb = Math.round(bytes / 1024 * 10) / 10;
				return {
					fps: fpsRounded,
					frameKb,
					rttMs: Math.round(rttMs),
					bandwidthKb: Math.round(fpsRounded * frameKb * 10) / 10,
				};
			};

			react.useEffect(() => { styleOnce(); }, []);

			// Settings live in ~/.dsh/browser.json, so the panel is just a view
			// of what the host already persisted.
			react.useEffect(() => {
				let cancelled = false;
				fetch(SETTINGS_PATH, { credentials: "same-origin" })
					.then((response) => (response.ok ? response.json() : null))
					.then((body) => {
						if (cancelled || body === null || body.settings === undefined) return;
						const next = { ...DEFAULT_SETTINGS, ...body.settings };
						setAudioDevices(Array.isArray(body.devices) ? body.devices : []);
						setSettings(next);
						setDraft(next);
						if (typeof next.zoom === "number") { setZoom(next.zoom); zoomRef.current = next.zoom; }
						if (typeof next.hiDpi === "boolean") { hiDpiRef.current = next.hiDpi; setHiDpi(next.hiDpi); }
						decodeRef.current = next.decode === "bitmap" ? "bitmap" : "auto";
					})
					.catch(() => {})
					.finally(() => { if (!cancelled) setSettingsReady(true); });
				return () => { cancelled = true; };
			}, []);

			const send = react.useCallback((payload) => {
				const ws = wsRef.current;
				if (ws !== null && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
			}, []);

			// 声音：Host 用二进制 WS 帧发 48kHz 立体声 s16le PCM，这里转成 Float32
			// 交给 AudioWorklet 播放（不依赖 <audio>，也不会被 autoplay 策略拦）。
			const ensureAudio = react.useCallback(() => {
				const audio = audioRef.current;
				if (audio.ctx !== null) {
					if (audio.ctx.state === "suspended") audio.ctx.resume?.().catch(() => {});
					return;
				}
				if (audio.starting) return;
				const Ctor = window.AudioContext || window.webkitAudioContext;
				if (typeof Ctor !== "function") return;
				audio.starting = true;
				try {
					const ctx = new Ctor({ sampleRate: 48000 });
					audio.ctx = ctx;
					const code = `
class DshPcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.cur = null;
    this.pos = 0;
    this.channels = 2;
    this.port.onmessage = ((orig) => (event) => {
      if (event.data !== null && typeof event.data === 'object' && event.data.type === 'channels') {
        this.channels = event.data.channels === 1 ? 1 : 2;
        return;
      }
      orig(event);
    })(this.port.onmessage);
    this.port.onmessage = (event) => {
      const data = event.data;
      if (!(data instanceof Float32Array)) return;
      this.queue.push(data);
      let total = 0;
      for (const item of this.queue) total += item.length;
      while (total > 96000 && this.queue.length > 1) total -= this.queue.shift().length;
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const left = out[0];
    const right = out[1] || out[0];
    for (let i = 0; i < left.length; i++) {
      if (this.cur === null || this.pos >= this.cur.length) {
        this.cur = this.queue.length > 0 ? this.queue.shift() : null;
        this.pos = 0;
      }
      if (this.cur === null) { left[i] = 0; right[i] = 0; }
      else {
        if (this.channels === 1) {
          const m = this.cur[this.pos] ?? 0;
          left[i] = m; right[i] = m; this.pos += 1;
        } else {
          const l = this.cur[this.pos] ?? 0;
          const r = this.cur[this.pos + 1] ?? l;
          left[i] = l; right[i] = r; this.pos += 2;
        }
      }
    }
    return true;
  }
}
registerProcessor('dsh-pcm-player', DshPcmPlayer);
`;
					const url = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
					ctx.audioWorklet.addModule(url).then(() => {
						audio.starting = false;
						const node = new AudioWorkletNode(ctx, "dsh-pcm-player", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
						node.connect(ctx.destination);
						node.port.postMessage({ type: "channels", channels: audioChannelsRef.current });
						audio.node = node;
						for (const item of audio.pending.splice(0)) node.port.postMessage(item, [item.buffer]);
						if (ctx.state === "suspended") ctx.resume?.().catch(() => {});
					}).catch(() => { audio.starting = false; audio.ctx = null; });
				} catch (error) {
					audio.starting = false;
					audio.ctx = null;
				}
			}, []);
			const pushPcm = react.useCallback((buffer) => {
				if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) return;
				ensureAudio();
				const audio = audioRef.current;
				const incoming = new Uint8Array(buffer);
				const carry = audioCarryRef.current;
				let data = incoming;
				if (carry.length > 0) {
					data = new Uint8Array(carry.length + incoming.length);
					data.set(carry, 0);
					data.set(incoming, carry.length);
				}
				const even = data.length & ~1;
				audioCarryRef.current = even === data.length ? new Uint8Array(0) : data.slice(even);
				if (even === 0) return;
				const aligned = data.slice(0, even);
				const int16 = new Int16Array(aligned.buffer, 0, even / 2);
				const f32 = new Float32Array(even / 2);
				for (let i = 0; i < int16.length; i++) f32[i] = int16[i] / 32768;
				if (audio.node !== null) audio.node.port.postMessage(f32, [f32.buffer]);
				else {
					audio.pending.push(f32);
					if (audio.pending.length > 40) audio.pending.shift();
				}
			}, [ensureAudio]);
			react.useEffect(() => () => {
				const ctx = audioRef.current.ctx;
				if (ctx !== null) { try { ctx.close() } catch (e) {} }
				audioRef.current.ctx = null;
				audioRef.current.node = null;
			}, []);

			// Frame drawing: at most one decode in flight; while it runs only the
			// newest frame is kept. A slow decode used to queue every frame, which is
			// what made the picture lag behind clicks.
			const paint = react.useCallback((jpeg, mime) => {
				const canvas = canvasRef.current;
				if (canvas === null) return;
				const type = mime === "image/png" ? "image/png" : (mime === "image/jpeg" ? "image/jpeg" : "image/webp");
				if (drawRef.current.busy) { drawRef.current.latest = { jpeg, mime: type }; return; }
				drawRef.current.busy = true;
				const finish = () => {
					drawRef.current.busy = false;
					const queued = drawRef.current.latest;
					if (queued !== null) { drawRef.current.latest = null; paintRef.current(queued.jpeg, queued.mime); }
				};
				// Draw into a buffer, then copy onto the visible canvas in one go.
				// Resizing the visible canvas clears it; doing that mid-stream is what
				// made the picture flicker whenever the frame size changed between
				// screencast frames and screenshot fallback frames.
				const blit = (source, width, height) => {
					const buffer = drawRef.current.buffer ?? (drawRef.current.buffer = document.createElement("canvas"));
					if (buffer.width !== width) buffer.width = width;
					if (buffer.height !== height) buffer.height = height;
					const bctx = buffer.getContext("2d");
					if (bctx !== null) bctx.drawImage(source, 0, 0);
					// Only resize the visible canvas when the size really changed, and
					// repaint immediately in the same frame so nothing is ever blank.
					if (canvas.width !== width || canvas.height !== height) {
						canvas.width = width;
						canvas.height = height;
					}
					const ctx = canvas.getContext("2d");
					if (ctx !== null) ctx.drawImage(buffer, 0, 0);
					frameRef.current = { width, height };
				};
				const bytes = Uint8Array.from(atob(jpeg), (ch) => ch.charCodeAt(0));
				const mode = decodeRef.current;
				// WebCodecs：ImageDecoder 在渲染线程之外解码，能力探测可用时才走。
				if (mode !== "bitmap" && webCodecsRef.current && typeof ImageDecoder === "function") {
					const decoder = new ImageDecoder({ data: bytes, type });
					decoder.decode().then(({ image }) => {
						blit(image, image.displayWidth ?? image.codedWidth, image.displayHeight ?? image.codedHeight);
						image.close?.();
						decoder.close?.();
					}).then(finish, () => { try { decoder.close?.(); } catch (e) {} followBitmap(); });
					return;
				}
				followBitmap();
				function followBitmap() {
				const blob = new Blob([bytes], { type });
				if (typeof createImageBitmap === "function") {
					createImageBitmap(blob).then((bitmap) => {
						blit(bitmap, bitmap.width, bitmap.height);
						bitmap.close?.();
					}).then(finish, finish);
					return;
				}
				const image = new Image();
				image.onload = () => {
					blit(image, image.naturalWidth, image.naturalHeight);
					finish();
				};
				image.onerror = finish;
				image.src = `data:${type};base64,${jpeg}`;
				}
			}, []);
			const paintRef = react.useRef(paint);
			paintRef.current = paint;
			// `connect` closes over the settings and url, so the auto-connect effect
			// reads it through a ref: otherwise every settings change would tear the
			// retry loop down while the live socket stays open.
			// 同一个标签被再次导航（带了新 url）时切过去；首次渲染由 useState 初始化处理。
			const navRevisionRef = react.useRef(revision);
			react.useEffect(() => {
				if (revision === navRevisionRef.current) return;
				navRevisionRef.current = revision;
				if (typeof initialUrl === "string" && initialUrl.length > 0) {
					setUrl(initialUrl);
					if (connected) {
						const next = initialUrl.trim();
						const target = /^[a-z]+:\/\//i.test(next) ? next : `https://${next}`;
						send({ op: "nav", url: target });
					}
				}
			}, [revision, initialUrl, connected]);

			const connectRef = react.useRef(() => {});

			// ── 日志抽屉（和终端插件一样：拖底部边缘上拉） ──
			const LOG_KEY = "dsh-browser:log-height";
			const LOG_SNAPS = [60, 100, 140, 200, 280];
			const [logOpen, setLogOpen] = react.useState(false);
			const logOpenRef = react.useRef(false);
			const [draggingLog, setDraggingLog] = react.useState(false);
			const [logHeight, setLogHeight] = react.useState(() => {
				try {
					const saved = Number(window.localStorage.getItem(LOG_KEY));
					return Number.isFinite(saved) && saved >= 24 ? saved : 140;
				} catch (e) { return 140; }
			});
			const [logLines, setLogLines] = react.useState([]);
			const logBoxRef = react.useRef(null);
			const logSinceRef = react.useRef(0);

			const pullLogs = react.useCallback((full) => {
				const since = full === true ? 0 : logSinceRef.current;
				fetch(`/dsh-browser/logs${since > 0 ? `?since=${since}` : ""}`, { credentials: "same-origin" })
					.then((res) => res.json())
					.then((data) => {
						if (data === null || data.ok !== true || !Array.isArray(data.entries)) return;
						if (data.entries.length > 0) {
							const last = data.entries[data.entries.length - 1];
							if (typeof last.at === "number") logSinceRef.current = last.at;
							setLogLines((previous) => (full === true ? data.entries : [...previous, ...data.entries]).slice(-300));
						}
					})
					.catch(() => {});
			}, []);

			react.useEffect(() => {
				if (!logOpen) return undefined;
				// 先整份拉一次（所有标签共用一个环形缓冲），之后只拉增量。
				pullLogs(true);
				const timer = setInterval(() => pullLogs(false), 1500);
				return () => clearInterval(timer);
			}, [logOpen, pullLogs]);

			react.useEffect(() => {
				if (!logOpen) return;
				const box = logBoxRef.current;
				if (box !== null) box.scrollTop = box.scrollHeight;
			}, [logLines, logOpen]);

			const onLogSplitterDown = (event) => {
				event.preventDefault();
				try { event.currentTarget.setPointerCapture(event.pointerId); } catch (e) {}
				const handle = event.currentTarget;
				const startY = event.clientY;
				const startHeight = logOpenRef.current ? logHeight : 0;
				const stage = handle.parentElement;
				const ceiling = stage === null ? 600 : Math.max(stage.clientHeight - 80, 40);
				let latest = startHeight;
				let frame = null;
				setDraggingLog(true);
				const paint = () => { frame = null; setLogHeight(latest); };
				const move = (moveEvent) => {
					latest = Math.min(Math.max(startHeight + (startY - moveEvent.clientY), 0), ceiling);
					if (latest <= 16) {
						if (logOpenRef.current) { logOpenRef.current = false; setLogOpen(false); setLogHeight(140); }
						return;
					}
					if (!logOpenRef.current) { logOpenRef.current = true; setLogOpen(true); }
					if (frame === null) frame = requestAnimationFrame(paint);
				};
				const up = () => {
					if (frame !== null) { cancelAnimationFrame(frame); frame = null; }
					window.removeEventListener("pointermove", move);
					window.removeEventListener("pointerup", up);
					try { handle.releasePointerCapture(event.pointerId); } catch (e) {}
					setDraggingLog(false);
					if (latest <= 16) { setLogOpen(false); logOpenRef.current = false; return; }
					setLogOpen(true);
					logOpenRef.current = true;
					setLogHeight((value) => {
						let best = LOG_SNAPS[0];
						let bestDistance = Math.abs(value - best);
						for (const stop of LOG_SNAPS) {
							const distance = Math.abs(value - stop);
							if (distance < bestDistance) { best = stop; bestDistance = distance; }
						}
						try { window.localStorage.setItem(LOG_KEY, String(best)); } catch (e) {}
						return best;
					});
				};
				window.addEventListener("pointermove", move);
				window.addEventListener("pointerup", up);
			};

			// 从任一浏览器标签里开新标签：同一个 page kind，`multiple` 保证是独立的一份。
			const openNewTab = react.useCallback((target) => {
				if (actions === null || typeof actions.openTab !== "function") return;
				const wanted = typeof target === "string" ? target.trim() : "";
				actions.openTab(KIND, { params: wanted.length > 0 ? { url: wanted } : { fresh: true } });
			}, [actions]);
			const openPopupTab = react.useCallback((target) => {
				if (typeof target !== "string" || target.length === 0) return;
				if (actions === null || typeof actions.openTab !== "function") return;
				// fromPopup: 这个标签是"点链接弹出来的"，它自己再弹窗就不再开新标签。
				actions.openTab(KIND, { params: { url: target, fromPopup: true } });
			}, [actions]);

			const connect = react.useCallback(() => {
				const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
				const ws = new WebSocket(`${scheme}//${window.location.host}${WS_PATH}`);
				wsRef.current = ws;
				setStatus("连接中…");
				ws.binaryType = "arraybuffer";
				ws.onopen = () => {
					setConnected(true);
					frameSeqRef.current = 0;
					const canvas = canvasRef.current;
					const rect = canvas === null ? null : canvas.getBoundingClientRect();
					ws.send(JSON.stringify({ op: "audio", enabled: !document.hidden }));
					send({
						op: "connect",
						url: url.trim() || "about:blank",
						fresh: fresh === true,
						allowPopup: fromPopup !== true,
						width: rect === null || rect.width < 100 ? settings.width : Math.round(rect.width),
						height: rect === null || rect.height < 100 ? settings.height : Math.round(rect.height),
						quality: settings.quality,
						zoom: zoomRef.current,
						scale: hiDpiRef.current ? Math.min(2, window.devicePixelRatio || 1) : 1,
					});
				};
				ws.onmessage = (event) => {
					// 二进制帧 = 音频 PCM（Host 发的）
					if (typeof event.data !== "string") {
						if (event.data instanceof ArrayBuffer) pushPcm(event.data);
						return;
					}
					let message;
					try { message = JSON.parse(event.data); } catch (e) { return; }
					if (message.op === "ready") { setReady(true); setErrorState(false); setClosedState(false); everReadyRef.current = true; setStatus(`已连接${message.browser ? ` ${message.browser}` : ""}`); return; }
					if (message.op === "popup" && typeof message.url === "string") {
						// 页面里点了 target=_blank / window.open 的链接：另开一个浏览器标签去打开它。
						openPopupTab(message.url);
						return;
					}
					if (message.op === "meta" && typeof message.url === "string") { setUrl(message.url); return; }
					if (message.op === "title" && typeof message.title === "string") { setTitle(message.title); return; }
					if (message.op === "zoom" && typeof message.zoom === "number") {
						zoomRef.current = message.zoom;
						setZoom(message.zoom);
						return;
					}
					if (message.op === "error") { setErrorState(true); setStatus(`错误：${message.message}`); return; }
					if (message.op === "applied" && message.config !== null && typeof message.config === "object") {
						setApplied(message.config);
						return;
					}
					if (message.op === "audio-format") {
						audioChannelsRef.current = message.channels === 1 ? 1 : 2;
						const node = audioRef.current.node;
						if (node !== null) node.port.postMessage({ type: "channels", channels: audioChannelsRef.current });
						return;
					}
					if (message.op === "pong") {
						const sent = message.t;
						if (typeof sent === "number") {
							const bucket = statsRef.current.rtt;
							bucket.push(Date.now() - sent);
							if (bucket.length > 12) bucket.shift();
						}
						return;
					}
					if (message.op === "frame" && typeof message.jpeg === "string") {
						// Host 串行发帧并带序号；乱序/迟到的旧帧跳过（否则会闪回上一帧）。
						if (typeof message.seq === "number") {
							if (message.seq <= frameSeqRef.current) return;
							frameSeqRef.current = message.seq;
						}
						if (message.viewport !== undefined && message.viewport !== null) {
							viewportRef.current = { width: Number(message.viewport.width) || 1280, height: Number(message.viewport.height) || 800 };
						}
						const now = Date.now();
						const frames = statsRef.current.frames;
						frames.push({ at: now, bytes: Math.round(message.jpeg.length * 0.75) });
						while (frames.length > 0 && frames[0].at < now - 10000) frames.shift();
						paintRef.current(message.jpeg, message.mime);
					}
				};
				ws.onclose = () => { setConnected(false); setReady(false); setErrorState(false); setStatus("连接已断开"); wsRef.current = null; };
				ws.onerror = () => setStatus("WebSocket 出错");
			}, [settings, url, send, pushPcm, ensureAudio]);
			connectRef.current = connect;
			// 手动重连 / 打开浏览器：清掉「用户已关闭」标记再连。
			// 换 CDP 地址后重新评估「是否本地已关闭」状态：远程地址不受本地关闭标记影响。
			react.useEffect(() => {
				if (!isLocalCdpUrl(settings.cdpUrl)) { setClosedState(false); closedByUserRef.current = false; }
			}, [settings.cdpUrl]);

			const manualConnect = () => {
				// 只有「本地内置无头且用户关过」才需要先去设置里点「打开」；
				// 连远程 CDP 时插件本来就是纯连接器，直接连。
				if (closedState && isLocalCdpUrl(settings.cdpUrl)) { setStatus("浏览器已关闭，先到 ⚙ 里点「打开」"); return; }
				closedByUserRef.current = false;
				manualDisconnectRef.current = false;
				connectRef.current();
			};
			// 断开只断开这个面板的连接，不关浏览器；之后不自动重连。
			const disconnect = () => {
				manualDisconnectRef.current = true;
				try { wsRef.current?.close(); } catch (e) {}
				wsRef.current = null;
				setConnected(false);
				setReady(false);
				setStatus("已断开");
			};

			// Connect as soon as the tab opens, but only after the saved settings
			// arrived: connecting with the defaults would ignore a saved quality/zoom.
			// Requiring a click instead was pure friction.
			react.useEffect(() => {
				if (!settingsReady) return undefined;
				if (wsRef.current !== null) return undefined;
				let cancelled = false;
				let timer = null;
			const start = () => {
					if (cancelled || wsRef.current !== null || closedByUserRef.current || manualDisconnectRef.current) return;
					// 先问一下 Host：用户手动关过浏览器就不再自动连（刷新页面/别的标签页也遵守）。
					fetch("/dsh-browser/status", { credentials: "same-origin" })
						.then((response) => (response.ok ? response.json() : null))
						.then((data) => {
							if (cancelled || wsRef.current !== null || closedByUserRef.current) return;
							if (data !== null && data.closed === true && isLocalCdpUrl(settings.cdpUrl)) {
								closedByUserRef.current = true;
								setClosedState(true);
								setStatus("浏览器已关闭");
								return;
							}
							connectRef.current();
						})
						.catch(() => {
							if (!cancelled && wsRef.current === null && closedByUserRef.current === false) connectRef.current();
						});
				};
				const scheduleRetry = () => {
					if (cancelled || closedByUserRef.current || manualDisconnectRef.current) return;
					if (timer !== null) clearTimeout(timer);
					timer = setTimeout(start, 2000);
				};
				start();
				const interval = setInterval(() => {
					if (closedByUserRef.current || manualDisconnectRef.current) return;
					const ws = wsRef.current;
					if (ws === null) scheduleRetry();
				}, 3000);
				return () => {
					cancelled = true;
					if (timer !== null) clearTimeout(timer);
					clearInterval(interval);
				};
			}, [settingsReady]);

			// The remote viewport follows the panel: without this the page was captured
			// at the connect-time size and looked small inside a larger panel.
			react.useEffect(() => {
				if (!ready) return undefined;
				const canvas = canvasRef.current;
				if (canvas === null) return undefined;
				let timer = null;
				const sync = () => {
					const rect = canvas.getBoundingClientRect();
					if (rect.width < 100 || rect.height < 100) return;
					lastSent.current = { width: Math.round(rect.width), height: Math.round(rect.height) };
					send({
						op: "size",
						width: Math.round(rect.width),
						height: Math.round(rect.height),
						scale: hiDpiRef.current ? Math.min(2, window.devicePixelRatio || 1) : 1,
					});
				};
				const schedule = () => { if (timer !== null) clearTimeout(timer); timer = setTimeout(sync, 200); };
				const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
				observer?.observe(canvas);
				// The host panel / DSH fullscreen changes the ancestor box without
				// firing a window resize; observe it too, and keep a slow poll as a
				// last resort so a missed notification cannot leave a stale bitmap.
				const root = rootRef.current;
				if (root !== null && observer !== null) observer.observe(root);
				window.addEventListener("resize", schedule);
				document.addEventListener("fullscreenchange", schedule);
				const poll = setInterval(() => {
					const rect = canvas.getBoundingClientRect();
					if (Math.abs(rect.width - lastSent.current.width) > 2 || Math.abs(rect.height - lastSent.current.height) > 2) schedule();
				}, 1500);
				schedule();
				return () => {
					if (timer !== null) clearTimeout(timer);
					observer?.disconnect();
					window.removeEventListener("resize", schedule);
					document.removeEventListener("fullscreenchange", schedule);
					clearInterval(poll);
				};
			}, [ready, send]);

			// 面板可见性：只有当前可见的面板听声音（Host 只给一个面板发音频）。
			react.useEffect(() => {
				const onVisibility = () => {
					const ws = wsRef.current;
					if (ws === null || ws.readyState !== WebSocket.OPEN) return;
					ws.send(JSON.stringify({ op: "audio", enabled: !document.hidden }));
				};
				document.addEventListener("visibilitychange", onVisibility);
				return () => document.removeEventListener("visibilitychange", onVisibility);
			}, []);

			// Latency probe + status numbers, once a second. Sending a ping and
			// timing the pong separates "slow network / host" from "slow page".
			react.useEffect(() => {
				if (!ready) return undefined;
				const timer = setInterval(() => {
					send({ op: "ping", t: Date.now() });
					const next = sampleStats();
					setStats((previous) => (previous.fps === next.fps && previous.frameKb === next.frameKb && previous.rttMs === next.rttMs ? previous : next));
				}, 1000);
				return () => clearInterval(timer);
			}, [ready, send]);

			// Canvas coordinate -> CDP input coordinate. The frame is scaled to fit,
			// so the letterbox offset has to be removed first. CDP's input space is
			// the device-metrics viewport, which is exactly the frame's pixel space,
			// so zoom/devicePixelRatio need no extra division here.
			const toPage = (event) => {
				const canvas = canvasRef.current;
				if (canvas === null) return null;
				const rect = canvas.getBoundingClientRect();
				if (rect.width === 0 || rect.height === 0) return null;
				const frame = frameRef.current;
				const fit = Math.min(rect.width / frame.width, rect.height / frame.height);
				const renderedWidth = frame.width * fit;
				const renderedHeight = frame.height * fit;
				const offsetX = (rect.width - renderedWidth) / 2;
				const offsetY = (rect.height - renderedHeight) / 2;
				const inside = event.clientX - rect.left - offsetX;
				const insideY = event.clientY - rect.top - offsetY;
				if (inside < 0 || insideY < 0 || inside > renderedWidth || insideY > renderedHeight) return null;
				const viewport = viewportRef.current;
				return {
					x: Math.round((inside / renderedWidth) * viewport.width),
					y: Math.round((insideY / renderedHeight) * viewport.height),
				};
			};

			// Mouse moves are coalesced to ~60ms and never queued: a missed move is
			// replaced by the newest position instead of piling up behind the ack.
			const onMouseMove = (event) => {
				moveRef.current.pending = event;
				if (moveRef.current.timer !== null) return;
				const flush = () => {
					moveRef.current.timer = null;
					const pending = moveRef.current.pending;
					moveRef.current.pending = null;
					if (pending === null) return;
					const point = toPage(pending);
					if (point === null) return;
					send({ op: "mouse", type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0, clickCount: 0 });
					moveRef.current.at = Date.now();
				};
				const elapsed = Date.now() - moveRef.current.at;
				if (elapsed >= MOVE_THROTTLE_MS) flush();
				else moveRef.current.timer = setTimeout(flush, MOVE_THROTTLE_MS - elapsed);
			};

			const onMouse = (type, button = "none", buttons = 0) => (event) => {
				const point = toPage(event);
				if (point === null) return;
				send({ op: "mouse", type, x: point.x, y: point.y, button, buttons, clickCount: type === "mousePressed" ? 1 : 0 });
			};

			// Zoom: buttons in the bar, the slider in the settings panel, and
			// Ctrl+= / Ctrl+- / Ctrl+0 while the panel (not an input) has focus.
			const applyZoom = react.useCallback((next) => {
				const value = Math.round(clamp(next, MIN_ZOOM, MAX_ZOOM, 1) * 100) / 100;
				zoomRef.current = value;
				setZoom(value);
				send({ op: "zoom", zoom: value });
			}, [send]);

			// Keys are forwarded ONLY while this panel holds focus. A window-level
			// listener swallowed every keystroke meant for the chat box on the left —
			// that was the "left input gets hijacked" bug.
			react.useEffect(() => {
				if (!ready) return undefined;
				const root = rootRef.current;
				if (root === null) return undefined;
				const onKeyDown = (event) => {
					// The address bar keeps its own keys.
					if (event.target instanceof HTMLInputElement) return;
					if (!root.contains(event.target) && document.activeElement !== root) return;
					if ((event.ctrlKey || event.metaKey) && (event.key === "=" || event.key === "+")) {
						event.preventDefault();
						applyZoom(zoomRef.current + 0.1);
						return;
					}
					if ((event.ctrlKey || event.metaKey) && (event.key === "-" || event.key === "_")) {
						event.preventDefault();
						applyZoom(zoomRef.current - 0.1);
						return;
					}
					if ((event.ctrlKey || event.metaKey) && event.key === "0") {
						event.preventDefault();
						applyZoom(1);
						return;
					}
					send({ op: "key", event: keyPayload(event, "keyDown") });
					if (event.key.length === 1 || event.key === "Backspace" || event.key === "Tab") event.preventDefault();
					event.stopPropagation();
				};
				const onKeyUp = (event) => {
					if (event.target instanceof HTMLInputElement) return;
					if (!root.contains(event.target) && document.activeElement !== root) return;
					send({ op: "key", event: keyPayload(event, "keyUp") });
				};
				root.addEventListener("keydown", onKeyDown);
				root.addEventListener("keyup", onKeyUp);
				return () => {
					root.removeEventListener("keydown", onKeyDown);
					root.removeEventListener("keyup", onKeyUp);
				};
			}, [ready, send, applyZoom]);

			const go = () => {
				const next = url.trim();
				if (next === "") return;
				const target = /^[a-z]+:\/\//i.test(next) ? next : `https://${next}`;
				setUrl(target);
				send({ op: "nav", url: target });
			};

			const probe = react.useCallback(() => {
				fetch("/dsh-browser/status", { credentials: "same-origin" })
					.then((res) => res.json())
					.then((data) => {
						if (data.ok !== true) { setProbeNote("状态查询失败"); return; }
						const st = data.stats ?? {};
						const closedForLocal = data.closed === true && isLocalCdpUrl(settings.cdpUrl);
						setClosedState(closedForLocal);
						// 卡顿/资源紧张：丢帧计数在增长，或面板↔Host 往返延迟偏高。
						const dropped = Number(st.dropped) || 0;
						const prev = healthRef.current.dropped;
						healthRef.current.dropped = dropped;
						const rtt = statsRef.current.rtt;
						const avgRtt = rtt.length === 0 ? 0 : rtt.reduce((a, b) => a + b, 0) / rtt.length;
						setLagging(dropped > prev || avgRtt > 150);
						const sampled = sampleStats();
						setProbeNote(data.reachable === true
							? `${sampled.fps}fps · ${sampled.bandwidthKb}KB/s · ${sampled.rttMs}ms`
							: (closedForLocal ? "已关闭" : "不可达"));
					})
					.catch(() => setProbeNote("状态查询失败"));
			}, [settings.cdpUrl]);

			// 每 2.5 秒探一次状态，用来更新状态灯（丢帧/延迟/是否已关闭）。
			react.useEffect(() => {
				if (!settingsReady) return undefined;
				const timer = setInterval(() => probe(), 2500);
				return () => clearInterval(timer);
			}, [settingsReady, probe]);

			const postSettings = (body) => {
				setSaving(true);
				setSavedNote("");
				fetch(SETTINGS_PATH, {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				})
					.then((response) => (response.ok ? response.json() : null))
					.then((result) => {
						setSaving(false);
						if (result === null || result.settings === undefined) { setSavedNote("保存失败"); return; }
						probe();
						const cdpChanged = result.settings.cdpUrl !== settings.cdpUrl;
						setSettings(result.settings);
						setDraft(result.settings);
						setSavedNote(result.restarting === true ? "已保存 · 正在重启浏览器" : "已保存");
						// 换了 CDP 地址：旧 WS 连的是旧地址，立刻断开重连到新地址。
						if (cdpChanged) {
							closedByUserRef.current = false;
							manualDisconnectRef.current = false;
							try { wsRef.current?.close(); } catch (e) {}
							wsRef.current = null;
							setTimeout(() => { connectRef.current?.(); }, 250);
							return;
						}
						send({ op: "codec", codec: result.settings.codec || "webp" });
						send({ op: "transcode", transcodeTo: result.settings.transcodeTo || "none", losslessWebp: result.settings.losslessWebp === true });
						send({ op: "concurrency", concurrency: result.settings.concurrency });
						decodeRef.current = result.settings.decode === "bitmap" ? "bitmap" : "auto";
						send({ op: "quality", quality: result.settings.quality });
						applyZoom(result.settings.zoom);
						hiDpiRef.current = result.settings.hiDpi === true;
						setHiDpi(result.settings.hiDpi === true);
						window.dispatchEvent(new Event("resize"));
					})
					.catch(() => { setSaving(false); setSavedNote("保存失败"); });
			};

			const saveSettings = () => {
				postSettings({
					cdpUrl: draft.cdpUrl,
					quality: Math.round(clamp(draft.quality, 1, 100, 80)),
					codec: draft.codec === "jpeg" || draft.codec === "png" ? draft.codec : "webp",
					transcodeTo: draft.transcodeTo === "webp" || draft.transcodeTo === "jpeg" ? draft.transcodeTo : "none",
					losslessWebp: draft.losslessWebp === true,
					bitrate: Math.round(clamp(draft.bitrate ?? 0, 0, 20000, 0)),
					concurrency: Math.round(clamp(draft.concurrency ?? 4, 0, 20, 4)),
					decode: draft.decode === "bitmap" ? "bitmap" : "auto",
					width: Math.round(clamp(draft.width, 320, 3840, 1920)),
					height: Math.round(clamp(draft.height, 200, 2160, 1080)),
					zoom: Math.round(clamp(draft.zoom, MIN_ZOOM, MAX_ZOOM, 1) * 100) / 100,
					hiDpi: draft.hiDpi === true,
					fps: Math.round(clamp(draft.fps ?? 0, 0, 120, 0)),
					audioOutput: typeof draft.audioOutput === "string" && draft.audioOutput.length > 0 ? draft.audioOutput : "panel",
					audioQuality: draft.audioQuality === "low" ? "low" : "high",
				});
			};

			const resetSettings = () => {
				const next = { ...DEFAULT_SETTINGS };
				setDraft(next);
				postSettings(next);
			};

			// 服务端出错时也把 JSON 里的 error 读出来，别显示成「未知错误」。
			const readResult = (response) => response.json()
				.catch(() => null)
				.then((body) => (body !== null && typeof body === "object" ? body : { ok: false, error: `HTTP ${response.status}` }));

			const openBrowser = () => {
				closedByUserRef.current = false;
				manualDisconnectRef.current = false;
				setClosedState(false);
				setSavedNote("正在打开浏览器…");
				fetch("/dsh-browser/control", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "open" }),
				})
					.then(readResult)
					.then((result) => {
						if (result === null || result.ok !== true) { closedByUserRef.current = true; setSavedNote(`打开失败：${result && result.error ? result.error : "未知错误"}`); return; }
						setSavedNote(result.note || "浏览器已打开");
						// 已经在运行且面板已连着：不重连、不新建页面。
						if (result.already === true && wsRef.current !== null && wsRef.current.readyState === WebSocket.OPEN) return;
						try { wsRef.current?.close(); } catch (e) {}
						wsRef.current = null;
						setTimeout(() => { connectRef.current?.(); }, 300);
					})
					.catch(() => setSavedNote("打开失败"));
			};

			const closeBrowser = () => {
				closedByUserRef.current = true;
				fetch("/dsh-browser/control", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "close" }),
				})
					.then(readResult)
					.then((result) => {
						if (result === null || result.ok !== true) { closedByUserRef.current = false; setSavedNote(`关闭失败：${result && result.error ? result.error : "未知错误"}`); return; }
						setSavedNote(result.note || "浏览器已关闭");
						setClosedState(true);
						try { wsRef.current?.close(); } catch (e) {}
						wsRef.current = null;
						setConnected(false);
						setReady(false);
						setTimeout(() => setStatus("浏览器已关闭"), 60);
					})
					.catch(() => { closedByUserRef.current = false; setSavedNote("关闭失败"); });
			};

			const restartBrowser = () => {
				closedByUserRef.current = false;
				manualDisconnectRef.current = false;
				setRestarting(true);
				fetch("/dsh-browser/restart", { method: "POST", credentials: "same-origin" })
					.then(readResult)
					.then((result) => {
						setRestarting(false);
						if (result === null || result.ok !== true) { setSavedNote(`重启失败：${result && result.error ? result.error : "未知错误"}`); return; }
						setSavedNote("已重启浏览器（缓存未动）");
						try { wsRef.current?.close(); } catch (e) {}
						wsRef.current = null;
						setTimeout(() => { connectRef.current?.(); }, 300);
					})
					.catch(() => { setRestarting(false); setSavedNote("重启失败"); });
			};

			// 清理缓存是单独动作，不动 cookie / localStorage / IndexedDB，登录态保留。
			const clearCache = () => {
				setClearing(true);
				setSavedNote("正在清理缓存…");
				fetch("/dsh-browser/control", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "clear" }),
				})
					.then(readResult)
					.then((result) => {
						setClearing(false);
						if (result === null || result.ok !== true) { setSavedNote(`清理缓存失败：${result && result.error ? result.error : "未知错误"}`); return; }
						setSavedNote(result.note || `已清理 ${result.cleared ?? 0} 个缓存目录`);
						probe();
					})
					.catch(() => { setClearing(false); setSavedNote("清理缓存失败"); });
			};



			// 清除所有数据：删整个 profile（登录态/配置/缓存），回到初始状态。
			const wipeData = () => {
				if (typeof window.confirm === "function" && !window.confirm("会删掉整个浏览器数据目录：所有网站的登录状态、localStorage、缓存都会清空，无法恢复。继续？")) return;
				setClearing(true);
				setSavedNote("正在清除所有数据…");
				fetch("/dsh-browser/control", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "wipe" }),
				})
					.then(readResult)
					.then((result) => {
						setClearing(false);
						if (result === null || result.ok !== true) { setSavedNote(`清除失败：${result && result.error ? result.error : "未知错误"}`); return; }
						setSavedNote(result.note || "已清除所有数据");
						closedByUserRef.current = true;
						setClosedState(true);
						try { wsRef.current?.close(); } catch (e) {}
						wsRef.current = null;
						setConnected(false);
						setReady(false);
					})
					.catch(() => { setClearing(false); setSavedNote("清除失败"); });
			};

			const openPanel = () => {
				setDraft({ ...settings, zoom });
				setSavedNote("");
				setPanelOpen((open) => !open);
				probe();
				// 面板打开时重新扫一次服务端声卡（设备插拔后不用刷新页面）。
				fetch(SETTINGS_PATH, { credentials: "same-origin" })
					.then((response) => (response.ok ? response.json() : null))
					.then((body) => { if (body !== null && Array.isArray(body.devices)) setAudioDevices(body.devices); })
					.catch(() => {});
			};

			// 生效校验：会话级参数看后端回显(applied)，持久化参数看已保存的 settings。
			// 任何一项和面板上的选择不一致就红字点名，不猜。
			const applyState = (() => {
				const wantCodec = codecKey(draft);
				const wantQuality = Math.round(draft.quality);
				const wantConc = Math.round(draft.concurrency ?? 4);
				const wantZoom = Math.round(clamp(draft.zoom, MIN_ZOOM, MAX_ZOOM, 1) * 100) / 100;
				const wantHiDpi = draft.hiDpi === true;
				const wantAudio = typeof draft.audioOutput === "string" && draft.audioOutput.length > 0 ? draft.audioOutput : "panel";
				const wantAudioQ = draft.audioQuality === "low" ? "low" : "high";

				const bad = [];
				if (applied === null) bad.push("后端未回显运行配置");
				else {
					if (applied.codec !== wantCodec) bad.push(`编码 ${applied.codec}≠${wantCodec}`);
					if (applied.codec !== "png" && applied.quality !== wantQuality) bad.push(`画质 ${applied.quality}≠${wantQuality}`);
					if (applied.concurrency !== wantConc) bad.push(`并发 ${applied.concurrency}≠${wantConc}`);
					if (Math.abs((applied.zoom ?? 1) - wantZoom) > 0.01) bad.push(`缩放 ${Math.round((applied.zoom ?? 1) * 100)}%≠${Math.round(wantZoom * 100)}%`);
					if ((applied.hiDpi === true) !== wantHiDpi) bad.push(`高分屏 ${applied.hiDpi === true ? "开" : "关"}≠${wantHiDpi ? "开" : "关"}`);
					if (applied.screencasting !== true) bad.push("screencast 未启动");
				}
				if (settings.codec !== undefined && settings.codec !== wantCodec) bad.push(`已存编码 ${settings.codec}≠${wantCodec}`);
				if (settings.audioOutput !== wantAudio) bad.push(`声音 ${settings.audioOutput}≠${wantAudio}`);
				if ((settings.audioQuality === "low" ? "low" : "high") !== wantAudioQ) bad.push(`音质 ${settings.audioQuality}≠${wantAudioQ}`);
				if (settings.hiDpi === true !== wantHiDpi) bad.push(`已存高分屏 不一致`);

				if (bad.length > 0) return { cls: "bad", text: `⚠ ${bad.join("，")}` };
				const vp = applied.viewport === undefined ? "" : ` · ${applied.viewport.width}×${applied.viewport.height}`;
				return {
					cls: "ok",
					text: `${applied.codec} q${applied.quality} · 并发 ${applied.concurrency} · 缩放 ${Math.round((applied.zoom ?? 1) * 100)}%`
						+ ` · 高分屏${applied.hiDpi === true ? "开" : "关"}${vp}`
						+ ` · 声音 ${wantAudio === "panel" ? "面板" : wantAudio === "none" ? "关" : "本机声卡"} ${wantAudioQ === "low" ? "单声道" : "立体声"}`,
				};
			})();

			// 状态灯：运行中=绿；卡顿/资源紧张、崩溃/未启动=红。
			const health = (() => {
				if (lagging) return { level: "bad", label: "卡顿" };
				if (connected && ready && !errorState) return { level: "ok", label: "运行中" };
				if (connected && !ready) return { level: "bad", label: errorState ? "连接失败" : "连接中…" };
				if (closedState) return { level: "bad", label: "已关闭" };
				return { level: "bad", label: everReadyRef.current ? "已断开" : "未启动" };
			})();

			return h("div", {
				ref: rootRef,
				className: "wb-root",
				tabIndex: -1,
				onMouseDown: (event) => {
					// 用户点击一次面板后 AudioContext 就能出声（浏览器自动播放策略）。
					ensureAudio();
					// Clicking the picture gives the panel the keyboard.
					if (event.target instanceof HTMLInputElement) return;
					try { rootRef.current?.focus({ preventScroll: true }); } catch (e) {}
				},
			},
				h("div", { className: "wb-bar" },
					h("button", { className: "wb-btn", type: "button", onClick: () => send({ op: "back" }), title: "后退" }, "←"),
					h("button", { className: "wb-btn", type: "button", onClick: () => send({ op: "forward" }), title: "前进" }, "→"),
					h("button", { className: "wb-btn", type: "button", onClick: () => send({ op: "reload" }), title: "刷新" }, "⟳"),
					h("button", { className: "wb-btn", type: "button", onClick: () => openNewTab(""), title: "新建浏览器标签（各自独立）" }, "＋"),
					h("input", {
						className: "wb-url",
						value: url,
						placeholder: "输入网址后回车",
						spellCheck: false,
						onChange: (event) => setUrl(event.target.value),
						onKeyDown: (event) => { if (event.key === "Enter") go(); },
					}),
					h("button", { className: "wb-btn", type: "button", onClick: () => applyZoom(zoom - 0.1), title: "缩小（Ctrl -）", disabled: zoom <= MIN_ZOOM }, "−"),
					h("button", { className: "wb-btn", type: "button", onClick: () => applyZoom(1), title: "实际大小（Ctrl 0）" }, `${Math.round(zoom * 100)}%`),
					h("button", { className: "wb-btn", type: "button", onClick: () => applyZoom(zoom + 0.1), title: "放大（Ctrl +）", disabled: zoom >= MAX_ZOOM }, "+"),
					connected
						? h("button", { className: "wb-btn", type: "button", onClick: disconnect }, "断开")
						: h("button", { className: "wb-btn", type: "button", onClick: manualConnect }, "重连"),
					h("button", { className: `wb-btn${panelOpen ? " wb-on" : ""}`, type: "button", onClick: openPanel, title: "设置" }, "⚙")),
				h("div", { className: "wb-stage" },
					h("canvas", {
						ref: canvasRef,
						className: "wb-canvas",
						onMouseDown: onMouse("mousePressed", "left", 1),
						onMouseUp: onMouse("mouseReleased", "left", 0),
						onMouseMove,
						onWheel: (event) => {
							event.preventDefault();
							const point = toPage(event);
							if (point === null) return;
							send({ op: "wheel", x: point.x, y: point.y, deltaX: event.deltaX, deltaY: event.deltaY });
						},
					}),
					connected ? null : h("div", { className: "wb-hint" },
						closedState ? "浏览器已关闭，不占用资源。" : "点「重连」后连接并显示画面。",
						h("br"), h("br"),
						closedState
							? "到 ⚙ 设置里点「打开」启动浏览器。"
							: "默认连本机 127.0.0.1:9222。",
						h("br"),
						"也可以把 CDP 地址改成别的机器（远程 Chrome 需 --remote-debugging-address=0.0.0.0）。",
						h("br"), h("br"),
						"当前：", settings.cdpUrl || "未配置")),
					// 日志抽屉：上拉展开，和终端插件里的「诊断」一样。
					h("div", { className: "wb-split", onPointerDown: onLogSplitterDown, title: "拖动打开/收起浏览器日志" }),
					h("div", {
						className: "wb-drawer" + (logOpen ? " is-open" : "") + (draggingLog ? " is-dragging" : ""),
						style: { height: logOpen ? `${logHeight}px` : "0px" },
					},
						logOpen
							? h("div", { ref: logBoxRef, className: "wb-logs" },
								logLines.length === 0
									? h("div", null, "暂无日志（拖动这条边可以收起）")
									: logLines.map((entry, index) => h("div", {
										key: `${entry.at}-${index}`,
										className: entry.level === "error" ? "wb-log-err" : undefined,
									}, `${new Date(entry.at).toLocaleTimeString()}  ${entry.text}`)))
							: null),
				panelOpen ? h("div", { className: "wb-panel" },
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "CDP 地址"),
						h("input", {
							className: "wb-field",
							value: draft.cdpUrl,
							placeholder: "http://127.0.0.1:9222",
							spellCheck: false,
							onChange: (event) => setDraft((previous) => ({ ...previous, cdpUrl: event.target.value })),
						})),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "生效"),
						h("span", { className: applyState.cls === "ok" ? "wb-note" : "wb-note wb-warn" }, applyState.text)),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "状态"),
						h("span", { className: "wb-note" }, probeNote)),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "浏览器"),
						h("span", { className: "wb-actions" },
							h("button", { className: "wb-btn", type: "button", onClick: openBrowser, title: "启动本地无头浏览器（远程 CDP 只探测）" }, "打开"),
							h("button", { className: "wb-btn", type: "button", onClick: closeBrowser, title: "关闭本地无头浏览器（远程 CDP 只断开面板连接）" }, "关闭"),
							h("button", { className: "wb-btn", type: "button", disabled: restarting, onClick: restartBrowser, title: "只重启无头浏览器（不清缓存）" }, restarting ? "重启中…" : "重启"))),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "声音"),
						h("select", {
							className: "wb-field",
							value: typeof draft.audioOutput === "string" && draft.audioOutput.length > 0 ? draft.audioOutput : "panel",
							title: "本机无头浏览器的声音去向：传到面板 / 本机声卡 / 关闭。远程 CDP 的浏览器声音不经过这里",
							onChange: (event) => setDraft((previous) => ({ ...previous, audioOutput: event.target.value })),
						},
							h("option", { value: "panel" }, "传到面板"),
							...audioDevices.map((device) => h("option", { key: device.id, value: `server:${device.id}` }, `${device.label}（本机出声）`)),
							h("option", { value: "none" }, "关闭"))),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "音质"),
						h("select", {
							className: "wb-field",
							value: draft.audioQuality === "low" ? "low" : "high",
							title: "高=48kHz 立体声（192KB/s）；低=48kHz 单声道（96KB/s，省一半带宽）",
							onChange: (event) => setDraft((previous) => ({ ...previous, audioQuality: event.target.value })),
						},
							h("option", { value: "high" }, "高（立体声）"),
							h("option", { value: "low" }, "低（单声道）"))),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "数据"),
						h("span", { className: "wb-actions" },
							h("button", {
								className: "wb-btn", type: "button", disabled: clearing, onClick: clearCache,
								title: "只删纯缓存（Cache / Code Cache / GPU Cache / ShaderCache）；cookie、登录态、localStorage、IndexedDB 都不动",
							}, clearing ? "清理中…" : "清理缓存"),
							h("button", {
								className: "wb-btn", type: "button", disabled: clearing, onClick: wipeData,
								title: "删除整个浏览器数据目录：登录态、cookie、localStorage、缓存全部清空（不可恢复）",
							}, "清除所有数据"))),
					h("div", { className: "wb-note" },
						"浏览器 profile 里放的是：cookie/登录态（数据）、localStorage（网站配置）、Cache/Code Cache（可删的缓存）。上面的按钮只删最后一类。"),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "画质"),
						h("input", {
							className: "wb-range",
							type: "range",
							min: 1,
							max: 100,
							step: 1,
							value: draft.quality,
							title: "有损画质：数值越高越清晰、帧越大（PNG 直传时无效）",
							onChange: (event) => setDraft((previous) => ({ ...previous, quality: Number(event.target.value) })),
						}),
						h("span", { className: "wb-val" }, String(draft.quality))),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "格式"),
						h("select", {
							className: "wb-field",
							value: codecKey(draft),
							title: "只两档：JPEG（编码快、体积大）与 PNG（无损、体积更大更慢）",
							onChange: (event) => {
								const next = parseCodecKey(event.target.value);
								setDraft((previous) => ({ ...previous, ...next }));
								statsRef.current.frames = [];
								statsRef.current.rtt = [];
								setStats({ fps: 0, frameKb: 0, rttMs: 0 });
								send({ op: "codec", codec: next.codec });
								send({ op: "transcode", transcodeTo: next.transcodeTo, losslessWebp: next.losslessWebp });
							},
						},
							h("option", { value: "jpeg" }, "JPEG"),
							h("option", { value: "png" }, "PNG（无损）"))),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "并发抓图"),
						h("input", {
							className: "wb-range",
							type: "range",
							min: 0,
							max: 20,
							step: 1,
							value: draft.concurrency ?? 4,
							title: "并行截图数量：0 = 关闭截图回退（只靠 screencast）；JPEG 可以拉高（实测 20 并发到 40fps），PNG/WebP 编码慢会被自动压到 2",
							onChange: (event) => setDraft((previous) => ({ ...previous, concurrency: Number(event.target.value) })),
						}),
						h("span", { className: "wb-val" }, draft.concurrency > 0 ? String(draft.concurrency) : "关")),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "高分屏清晰"),
						h("button", {
							type: "button",
							className: "wb-btn",
							title: "按屏幕 DPR 超采样：画面更清晰，但帧体积约 4 倍",
							onClick: () => setDraft((previous) => ({ ...previous, hiDpi: !previous.hiDpi })),
						}, draft.hiDpi === true ? "开" : "关")),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "页面缩放"),
						h("input", {
							className: "wb-range",
							type: "range",
							min: 50,
							max: 200,
							step: 10,
							value: Math.round(clamp(draft.zoom, MIN_ZOOM, MAX_ZOOM, 1) * 100),
							onChange: (event) => setDraft((previous) => ({ ...previous, zoom: Number(event.target.value) / 100 })),
						}),
						h("span", { className: "wb-val" }, `${Math.round(clamp(draft.zoom, MIN_ZOOM, MAX_ZOOM, 1) * 100)}%`)),
					h("div", { className: "wb-row" },
						h("span", { className: "wb-label" }, "默认尺寸"),
						h("input", {
							className: "wb-field",
							type: "number",
							min: 320,
							max: 3840,
							value: draft.width,
							onChange: (event) => setDraft((previous) => ({ ...previous, width: Number(event.target.value) })),
						}),
						h("span", { className: "wb-label" }, "×"),
						h("input", {
							className: "wb-field",
							type: "number",
							min: 200,
							max: 2160,
							value: draft.height,
							onChange: (event) => setDraft((previous) => ({ ...previous, height: Number(event.target.value) })),
						})),
					h("div", { className: "wb-foot" },
						h("span", { className: "wb-note" }, savedNote),
						h("button", { className: "wb-btn", type: "button", disabled: saving, onClick: resetSettings, title: "恢复默认设置并保存" }, "重置"),
						h("button", { className: "wb-btn wb-btn-main", type: "button", disabled: saving, onClick: saveSettings }, saving ? "保存中…" : "保存"))) : null,
				h("div", { className: "wb-status", title: `${status}${url ? ` · ${url}` : ""} · 单帧 ${stats.frameKb}KB` },
					h("span", { className: "wb-dot" + (health.level === "ok" ? " is-ok" : " is-bad") }),
					h("span", { className: "wb-health" }, health.label),
					h("span", { className: "wb-status-text" },
						`${stats.fps}fps · ${Math.round(stats.fps * stats.frameKb)}KB/s · ${stats.rttMs}ms`)));
		}

		function apply(ctx) {
			ctx.effect(() => {
				const tabs = ctx.sidebarRightTabs;
				if (tabs === undefined || typeof tabs.register !== "function") {
					console.error("[browser] sidebarRightTabs is unavailable");
					return () => {};
				}
				return tabs.register(browserDefinition());
			}, "browser: page type");

			ctx.inject(["slots"], (scope) => {
				if (!scope || !scope.slots || typeof scope.slots.register !== "function") return;
				scope.slots.inject("sidebar.right.pane.tab", () => scope.slots.register(
					{ name: "sidebar.right.pane.tab", key: TAB_ID },
					(props) => h(BrowserTabEntry, props)));
			});
		}

		exports.name = name;
		exports.inject = inject;
		exports.apply = apply;
		exports.__test = { BrowserTab };
		return module.exports;
	}
});
