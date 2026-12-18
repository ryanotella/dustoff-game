// WebSocket client. The server relays messages, assigns chunk ownership and
// keeps terrain edit logs so late joiners see the same craters.
export class Net {
  constructor(url) {
    this.url = url;
    this.id = null; this.seed = 0;
    this.owners = new Map();
    this.onMessage = null;
    this.queue = [];
    this.connected = false;
  }

  connect(name) {
    return new Promise((resolve, reject) => {
      const ws = this.ws = new WebSocket(this.url);
      const timer = setTimeout(() => reject(new Error('Timed out connecting to ' + this.url)), 6000);
      ws.onerror = () => { clearTimeout(timer); reject(new Error('Could not connect to ' + this.url)); };
      ws.onclose = () => { this.connected = false; if (this.onClose) this.onClose(); };
      ws.onopen = () => ws.send(JSON.stringify({ t: 'join', name }));
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.t === 'hello') {
          clearTimeout(timer);
          this.id = m.id; this.seed = m.seed; this.color = m.color; this.connected = true;
          resolve(m);
          return;
        }
        if (m.t === 'owners') { this.owners = new Map(m.o); return; }
        if (this.onMessage) this.onMessage(m); else this.queue.push(m);
      };
    });
  }

  send(m) {
    if (this.connected && this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  flushQueue() {
    const q = this.queue; this.queue = [];
    for (const m of q) this.onMessage(m);
  }
}
