// Воркер Cloudflare для sTGWS / TeleDelta: пересылает TCP-поток приложения к серверам Telegram.
//
// Приложение открывает wss://<этот воркер>/apiws?dst=<IP сервера Telegram>[&k=<ключ>], воркер
// соединяется с dst:443 и гоняет байты в обе стороны. Шифрование MTProto сквозное: воркер видит
// только уже зашифрованный поток и расшифровать его не может.
//
// Основан на скрипте проекта Flowseal/tg-ws-proxy (docs/RU/CfWorker.md), но пересылает ТОЛЬКО на
// адреса Telegram, чтобы воркер нельзя было использовать как открытый прокси за ваш счёт.

import { connect } from "cloudflare:sockets";

// Необязательный ключ. Если задан, в приложении адрес вводится как «имя.ник.workers.dev/ключ».
// Допустимы буквы, цифры и - _ . ~ (до 64 знаков). Пусто — без ключа.
const TOKEN = "";

// Сети Telegram (те же, что в списке адресов sTGWS).
const V4 = [
	["91.105.192.0", 23], ["91.108.4.0", 22], ["91.108.8.0", 21], ["91.108.16.0", 21],
	["91.108.56.0", 22], ["95.161.64.0", 20], ["149.154.160.0", 20], ["185.76.151.0", 24],
];
const V6 = ["2001:b28:f23d:", "2001:b28:f23f:", "2001:67c:4e8:", "2a0a:f280:"];

function ip4(s) {
	const p = s.split(".");
	if (p.length !== 4) return null;
	let n = 0;
	for (const x of p) {
		if (!/^\d{1,3}$/.test(x) || Number(x) > 255) return null;
		n = n * 256 + Number(x);
	}
	return n;
}

function allowed(dst) {
	const n = ip4(dst);
	if (n !== null) {
		return V4.some(([base, len]) => {
			const mask = (0xFFFFFFFF << (32 - len)) >>> 0;
			return ((n & mask) >>> 0) === ((ip4(base) & mask) >>> 0);
		});
	}
	const d = dst.toLowerCase();
	return V6.some((prefix) => d.startsWith(prefix));
}

function toBytes(data) {
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (typeof data === "string") return new TextEncoder().encode(data);
	if (data && typeof data.arrayBuffer === "function") {
		return data.arrayBuffer().then((ab) => new Uint8Array(ab));
	}
	return new Uint8Array();
}

export default {
	async fetch(request) {
		if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
			return new Response("Expected websocket", { status: 426 });
		}

		const url = new URL(request.url);
		if (url.pathname !== "/apiws") {
			return new Response("Not found", { status: 404 });
		}
		if (TOKEN && url.searchParams.get("k") !== TOKEN) {
			return new Response("Forbidden", { status: 403 });
		}

		const dst = url.searchParams.get("dst") || "";
		if (!allowed(dst)) {
			return new Response("Forbidden", { status: 403 });
		}

		const pair = new WebSocketPair();
		const client = pair[0];
		const server = pair[1];
		server.accept();

		const socket = connect({ hostname: dst, port: 443 });
		const tcpReader = socket.readable.getReader();
		const tcpWriter = socket.writable.getWriter();

		server.addEventListener("message", async (event) => {
			try {
				await tcpWriter.write(await toBytes(event.data));
			} catch {
				try { server.close(1011, "tcp write failed"); } catch {}
			}
		});

		server.addEventListener("close", async () => {
			try { await tcpWriter.close(); } catch {}
			try { socket.close(); } catch {}
		});

		(async () => {
			try {
				while (true) {
					const { value, done } = await tcpReader.read();
					if (done) break;
					if (value) server.send(value);
				}
			} catch {
			} finally {
				try { server.close(); } catch {}
				try { tcpReader.releaseLock(); } catch {}
				try { socket.close(); } catch {}
			}
		})();

		return new Response(null, { status: 101, webSocket: client });
	},
};
