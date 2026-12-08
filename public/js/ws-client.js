// WebSocket klient pro server Kam zaparkovat.
// Stará se o autentizaci (token v query), heartbeat a automatické znovupřipojení.
// Protokol: docs/websocket.md
//
// Kódy zavření od serveru: 4001 = neplatný token (znovu se nepřipojujeme),
// 4000 = server 30 s nic nedostal (připojíme se znovu).
//
// Události (EventTarget):
//   'status'  detail: { status, attempt?, delaySec?, code?, reason? }
//             status ∈ connecting | open | reconnecting | closed | unauthorized
//   'ready'   detail: auth_ok zpráva – spojení je přihlášené, je čas obnovit relaci
//   'message' detail: libovolná zpráva ze serveru (kromě pong)

export const CLOSE_UNAUTHORIZED = 4001;

export class ParkingSocket extends EventTarget {
  #ws = null;
  #attempt = 0;
  #reconnectTimer = null;
  #heartbeatTimer = null;
  #pongTimer = null;
  #stopped = false;
  #heartbeatMs;

  constructor({ url, token, heartbeatIntervalSec, pongTimeoutMs, reconnectDelaysSec, reconnectJitterMs }) {
    super();
    this.url = url;
    this.token = token;
    this.pongTimeoutMs = pongTimeoutMs;
    this.reconnectDelaysSec = reconnectDelaysSec;
    this.reconnectJitterMs = reconnectJitterMs;
    this.#heartbeatMs = heartbeatIntervalSec * 1000;
    this.status = 'closed';

    // Když se vrátí síť, nečekáme na další pokus.
    window.addEventListener('online', () => {
      if (this.status === 'reconnecting') this.#reconnectNow();
    });
  }

  /** Otevře spojení. */
  connect() {
    this.#stopped = false;
    this.#open();
  }

  /** Ukončí spojení a už se znovu nepřipojí. */
  disconnect() {
    this.#stopped = true;
    clearTimeout(this.#reconnectTimer);
    this.#stopHeartbeat();
    this.#ws?.close(1000, 'client closed');
    this.#setStatus('closed');
  }

  get isReady() {
    return this.status === 'open';
  }

  /**
   * Pošle zprávu. Vrátí true, nebo false, když spojení není připravené.
   * @param {object} msg – zpráva s polem `type`
   */
  send(msg) {
    if (!this.isReady || this.#ws?.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(JSON.stringify(msg));
    return true;
  }

  // ---------------------------------------------------------------- interní

  #open() {
    clearTimeout(this.#reconnectTimer);
    this.#setStatus(this.#attempt === 0 ? 'connecting' : 'reconnecting', { attempt: this.#attempt });

    let ws;
    try {
      // Token v query → server odpoví rovnou auth_ok (zprávu auth posílat nemusíme).
      const url = new URL(this.url);
      url.searchParams.set('token', this.token);
      ws = new WebSocket(url);
    } catch (err) {
      // Neplatná URL apod. – zkusíme to znovu později.
      console.error('[ws] nelze otevřít spojení', err);
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;

    ws.addEventListener('message', (ev) => {
      if (ws !== this.#ws) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        console.warn('[ws] server poslal neplatný JSON', ev.data);
        return;
      }
      this.#handleMessage(msg);
    });

    ws.addEventListener('close', (ev) => {
      if (ws !== this.#ws) return;
      this.#stopHeartbeat();
      this.#ws = null;

      if (this.#stopped) return;

      if (ev.code === CLOSE_UNAUTHORIZED) {
        // Token je špatně – opakování nepomůže.
        this.#setStatus('unauthorized', { code: ev.code, reason: ev.reason });
        return;
      }
      this.#scheduleReconnect(ev.code, ev.reason);
    });

    // Chybu prohlížeč vždy následuje událostí 'close', tam se vše vyřeší.
    ws.addEventListener('error', () => {});
  }

  #handleMessage(msg) {
    switch (msg.type) {
      case 'auth_ok':
        this.#attempt = 0;
        this.#setStatus('open');
        this.#startHeartbeat();
        this.dispatchEvent(new CustomEvent('ready', { detail: msg }));
        break;
      case 'pong':
        clearTimeout(this.#pongTimer);
        this.#pongTimer = null;
        break;
      default:
        this.dispatchEvent(new CustomEvent('message', { detail: msg }));
    }
  }

  #startHeartbeat() {
    this.#stopHeartbeat();
    this.#heartbeatTimer = setInterval(() => this.#sendPing(), this.#heartbeatMs);
  }

  #stopHeartbeat() {
    clearInterval(this.#heartbeatTimer);
    clearTimeout(this.#pongTimer);
    this.#heartbeatTimer = null;
    this.#pongTimer = null;
  }

  #sendPing() {
    if (this.#ws?.readyState !== WebSocket.OPEN) return;
    this.#ws.send(JSON.stringify({ type: 'ping' }));
    if (this.#pongTimer) return; // na předchozí pong ještě čekáme
    this.#pongTimer = setTimeout(() => {
      console.warn('[ws] pong nepřišel včas, spojení považuji za mrtvé');
      const dead = this.#ws;
      this.#ws = null;
      this.#stopHeartbeat();
      dead?.close(4000, 'pong timeout');
      this.#scheduleReconnect(4000, 'pong timeout');
    }, this.pongTimeoutMs);
  }

  #scheduleReconnect(code, reason) {
    const delays = this.reconnectDelaysSec;
    const base = delays[Math.min(this.#attempt, delays.length - 1)];
    const delayMs = base * 1000 + Math.random() * this.reconnectJitterMs;
    this.#attempt += 1;
    this.#setStatus('reconnecting', { attempt: this.#attempt, delaySec: base, code, reason });
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => this.#open(), delayMs);
  }

  #reconnectNow() {
    clearTimeout(this.#reconnectTimer);
    this.#open();
  }

  #setStatus(status, extra = {}) {
    this.status = status;
    this.dispatchEvent(new CustomEvent('status', { detail: { status, ...extra } }));
  }
}
