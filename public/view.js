const params = new URLSearchParams(location.search);
const video = document.getElementById('video');

const overrides = {
  fit: params.get('fit'),
  mirror: params.get('mirror'),
  rotate: params.get('rotate')
};

const viewConfig = {
  fit: overrides.fit === 'cover' ? 'cover' : 'contain',
  mirror: overrides.mirror === '1',
  rotate: [0, 90, 180, 270].includes(Number(overrides.rotate)) ? Number(overrides.rotate) : 0
};

let ws = null;
let pc = null;
let wsReconnectMs = 1000;
let wsPingTimer = null;

function applyTransform() {
  const rot = viewConfig.rotate;
  const isRotated = rot === 90 || rot === 270;
  video.style.width = isRotated ? '100vh' : '100vw';
  video.style.height = isRotated ? '100vw' : '100vh';
  video.style.objectFit = viewConfig.fit === 'cover' ? 'cover' : 'contain';

  const scaleX = viewConfig.mirror ? -1 : 1;
  video.style.transform = `translate(-50%, -50%) rotate(${rot}deg) scaleX(${scaleX})`;
}

function wsSend(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function closePeer() {
  if (pc) {
    pc.close();
    pc = null;
  }
}

async function handleOffer(from, sdp) {
  closePeer();
  pc = new RTCPeerConnection({ iceServers: [] });

  pc.ontrack = (ev) => {
    if (ev.streams && ev.streams[0]) {
      video.srcObject = ev.streams[0];
    } else {
      const stream = new MediaStream([ev.track]);
      video.srcObject = stream;
    }
    video.play().catch(() => {});
  };

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      wsSend({ type: 'ice', to: from, candidate: ev.candidate });
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc && (pc.connectionState === 'disconnected' || pc.connectionState === 'failed')) {
      wsSend({ type: 'request-offer' });
    }
  };

  await pc.setRemoteDescription(new RTCSessionDescription(sdp));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  wsSend({ type: 'answer', to: from, sdp: pc.localDescription });
}

function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);

  ws.onopen = () => {
    wsReconnectMs = 1000;
    wsSend({ type: 'hello', role: 'viewer' });
    clearInterval(wsPingTimer);
    wsPingTimer = setInterval(() => wsSend({ type: 'ping', ts: Date.now() }), 15000);
  };

  ws.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    if (msg.type === 'welcome' && msg.viewConfig) {
      if (!overrides.fit && msg.viewConfig.fit) viewConfig.fit = msg.viewConfig.fit;
      if (overrides.mirror === null && typeof msg.viewConfig.mirror === 'boolean') viewConfig.mirror = msg.viewConfig.mirror;
      if (overrides.rotate === null && typeof msg.viewConfig.rotate === 'number') viewConfig.rotate = msg.viewConfig.rotate;
      applyTransform();
      return;
    }

    if (msg.type === 'view-control' && msg.viewConfig) {
      Object.assign(viewConfig, msg.viewConfig);
      applyTransform();
      return;
    }

    if (msg.type === 'offer' && msg.sdp) {
      await handleOffer(msg.from, msg.sdp);
      return;
    }

    if (msg.type === 'ice' && msg.candidate && pc) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
      } catch {}
      return;
    }

    if (msg.type === 'sender-offline') {
      closePeer();
      video.srcObject = null;
    }
  };

  ws.onclose = () => {
    clearInterval(wsPingTimer);
    setTimeout(() => {
      wsReconnectMs = Math.min(wsReconnectMs * 2, 8000);
      connectWebSocket();
    }, wsReconnectMs);
  };
}

applyTransform();
connectWebSocket();
