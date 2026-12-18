const el = {
  statusBadge: document.getElementById('statusBadge'),
  statusText: document.getElementById('statusText'),
  certBanner: document.getElementById('certBanner'),
  ifaceSelect: document.getElementById('ifaceSelect'),
  qrBox: document.getElementById('qrBox'),
  camUrl: document.getElementById('camUrl'),
  obsUrl: document.getElementById('obsUrl'),
  btnCopyCam: document.getElementById('btnCopyCam'),
  btnCopyObs: document.getElementById('btnCopyObs'),
  viewerCount: document.getElementById('viewerCount'),
  btnTogglePreview: document.getElementById('btnTogglePreview'),
  previewContainer: document.getElementById('previewContainer'),
  previewVideo: document.getElementById('previewVideo'),
  previewHint: document.getElementById('previewHint'),
  statCodec: document.getElementById('statCodec'),
  statRes: document.getElementById('statRes'),
  statFps: document.getElementById('statFps'),
  statBitrate: document.getElementById('statBitrate'),
  statJitterLoss: document.getElementById('statJitterLoss'),
  statRtt: document.getElementById('statRtt'),
  btnFront: document.getElementById('btnFront'),
  btnRear: document.getElementById('btnRear'),
  presetSelect: document.getElementById('presetSelect'),
  bitrateSelect: document.getElementById('bitrateSelect'),
  btnFit: document.getElementById('btnFit'),
  btnMirror: document.getElementById('btnMirror'),
  zoomRange: document.getElementById('zoomRange'),
  zoomVal: document.getElementById('zoomVal'),
  rotButtons: Array.from(document.querySelectorAll('.rot-btn'))
};

let bootInfo = null;
let ctrlWs = null;
let ctrlReconnectMs = 1000;
let previewEnabled = false;
let previewWs = null;
let previewPc = null;
let statsTimer = null;
let prevBytesRecv = 0;
let prevStatsTs = 0;

function setBadge(status) {
  el.statusText.textContent = status;
  el.statusBadge.className = 'badge';
  if (status === 'Live') el.statusBadge.classList.add('live');
  else if (status === 'Connecting' || status === 'Reconnecting') el.statusBadge.classList.add('connecting');
  else if (status === 'Error') el.statusBadge.classList.add('error');
}

async function updateQrForSelectedIp() {
  if (!bootInfo) return;
  const ip = el.ifaceSelect.value || '127.0.0.1';
  const camUrl = `https://${ip}:${bootInfo.httpsPort}/cam?t=${encodeURIComponent(bootInfo.token)}`;
  el.camUrl.value = camUrl;
  try {
    const res = await fetch(`/api/qr?url=${encodeURIComponent(camUrl)}`);
    if (res.ok) {
      el.qrBox.innerHTML = await res.text();
    }
  } catch {}
}

function applyServerState(state, viewerCount) {
  if (!state) return;
  setBadge(state.senderOnline ? state.senderState : 'Idle');
  el.viewerCount.textContent = `${viewerCount ?? 0} / ${bootInfo?.maxViewers ?? 2}`;

  const cam = state.camConfig || {};
  const view = state.viewConfig || {};
  const meta = state.senderMeta || {};

  el.presetSelect.value = cam.preset || '1080p30';
  el.bitrateSelect.value = String(cam.maxBitrateMbps || 6);
  el.btnFront.classList.toggle('active', cam.facingMode === 'user');
  el.btnRear.classList.toggle('active', cam.facingMode !== 'user');

  el.btnFit.textContent = `Fit: ${view.fit === 'cover' ? 'Cover' : 'Contain'}`;
  el.btnFit.dataset.fit = view.fit === 'cover' ? 'cover' : 'contain';
  el.btnMirror.textContent = `OBS Mirror: ${view.mirror ? 'On' : 'Off'}`;
  el.btnMirror.classList.toggle('active', Boolean(view.mirror));
  el.btnMirror.dataset.mirror = view.mirror ? '1' : '0';

  for (const btn of el.rotButtons) {
    btn.classList.toggle('active', Number(btn.dataset.rot) === Number(view.rotate || 0));
  }

  if (meta.zoomSupported) {
    el.zoomRange.disabled = false;
    el.zoomRange.min = String(meta.zoomMin);
    el.zoomRange.max = String(meta.zoomMax);
    el.zoomRange.step = String(meta.zoomStep || 0.1);
    el.zoomRange.value = String(meta.zoom || cam.zoom || 1);
    el.zoomVal.textContent = `${Number(el.zoomRange.value).toFixed(1)}×`;
  } else {
    el.zoomRange.disabled = true;
    el.zoomVal.textContent = 'N/A';
  }

  if (!previewEnabled) {
    el.statRes.textContent = meta.width && meta.height ? `${meta.width}×${meta.height}` : '—';
    el.statFps.textContent = meta.fps ? `${meta.fps}` : '—';
    el.statCodec.textContent = '—';
    el.statBitrate.textContent = '—';
    el.statJitterLoss.textContent = '—';
    el.statRtt.textContent = '—';
  }
}

function sendCamControl(patch) {
  if (ctrlWs && ctrlWs.readyState === WebSocket.OPEN) {
    ctrlWs.send(JSON.stringify({ type: 'cam-control', patch }));
  }
}

function sendViewControl(patch) {
  if (ctrlWs && ctrlWs.readyState === WebSocket.OPEN) {
    ctrlWs.send(JSON.stringify({ type: 'view-control', patch }));
  }
}

function connectControllerWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ctrlWs = new WebSocket(`${proto}//${location.host}/ws`);

  ctrlWs.onopen = () => {
    ctrlReconnectMs = 1000;
    ctrlWs.send(JSON.stringify({ type: 'hello', role: 'controller' }));
  };

  ctrlWs.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'welcome' || msg.type === 'state') {
      applyServerState(msg.state, msg.viewerCount);
    }
  };

  ctrlWs.onclose = () => {
    setTimeout(() => {
      ctrlReconnectMs = Math.min(ctrlReconnectMs * 2, 8000);
      connectControllerWs();
    }, ctrlReconnectMs);
  };
}

function stopPreview() {
  previewEnabled = false;
  clearInterval(statsTimer);
  statsTimer = null;
  if (previewPc) {
    previewPc.close();
    previewPc = null;
  }
  if (previewWs) {
    previewWs.close();
    previewWs = null;
  }
  el.previewVideo.srcObject = null;
  el.previewContainer.classList.add('hidden');
  el.previewHint.classList.remove('hidden');
  el.btnTogglePreview.textContent = 'Enable Preview';
}

function startPreview() {
  previewEnabled = true;
  el.previewContainer.classList.remove('hidden');
  el.previewHint.classList.add('hidden');
  el.btnTogglePreview.textContent = 'Disable Preview';

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  previewWs = new WebSocket(`${proto}//${location.host}/ws`);

  previewWs.onopen = () => {
    previewWs.send(JSON.stringify({ type: 'hello', role: 'viewer' }));
  };

  previewWs.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    if (msg.type === 'offer' && msg.sdp) {
      if (previewPc) previewPc.close();
      previewPc = new RTCPeerConnection({ iceServers: [] });
      previewPc.ontrack = (trackEv) => {
        el.previewVideo.srcObject = trackEv.streams?.[0] || new MediaStream([trackEv.track]);
        el.previewVideo.play().catch(() => {});
      };
      previewPc.onicecandidate = (iceEv) => {
        if (iceEv.candidate && previewWs?.readyState === WebSocket.OPEN) {
          previewWs.send(JSON.stringify({ type: 'ice', to: msg.from, candidate: iceEv.candidate }));
        }
      };
      await previewPc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      const answer = await previewPc.createAnswer();
      await previewPc.setLocalDescription(answer);
      previewWs.send(JSON.stringify({ type: 'answer', to: msg.from, sdp: previewPc.localDescription }));
    } else if (msg.type === 'ice' && msg.candidate && previewPc) {
      try {
        await previewPc.addIceCandidate(new RTCIceCandidate(msg.candidate));
      } catch {}
    } else if (msg.type === 'sender-offline') {
      if (previewPc) {
        previewPc.close();
        previewPc = null;
      }
      el.previewVideo.srcObject = null;
    }
  };

  prevBytesRecv = 0;
  prevStatsTs = 0;
  statsTimer = setInterval(pollPreviewStats, 1000);
}

async function pollPreviewStats() {
  if (!previewPc) return;
  try {
    const report = await previewPc.getStats();
    let codecName = '—';
    let rttMs = null;

    report.forEach((s) => {
      if (s.type === 'codec' && s.mimeType?.startsWith('video/')) {
        codecName = s.mimeType.replace('video/', '').toUpperCase();
      }
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && typeof s.currentRoundTripTime === 'number') {
        rttMs = Math.round(s.currentRoundTripTime * 1000);
      }
    });

    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'video') {
        el.statCodec.textContent = codecName;
        if (s.frameWidth && s.frameHeight) {
          el.statRes.textContent = `${s.frameWidth}×${s.frameHeight}`;
        }
        if (typeof s.framesPerSecond === 'number') {
          el.statFps.textContent = `${Math.round(s.framesPerSecond)}`;
        }
        if (prevStatsTs > 0 && s.timestamp > prevStatsTs) {
          const mbps = (((s.bytesReceived || 0) - prevBytesRecv) * 8) / ((s.timestamp - prevStatsTs) * 1000);
          el.statBitrate.textContent = `${mbps.toFixed(1)} Mbps`;
        }
        prevBytesRecv = s.bytesReceived || 0;
        prevStatsTs = s.timestamp;

        const jitter = typeof s.jitter === 'number' ? `${Math.round(s.jitter * 1000)}ms` : '—';
        const lost = s.packetsLost ?? 0;
        el.statJitterLoss.textContent = `${jitter} / ${lost}`;
        el.statRtt.textContent = rttMs !== null ? `${rttMs} ms` : '—';
      }
    });
  } catch {}
}

async function copyText(inputEl, btnEl) {
  try {
    await navigator.clipboard.writeText(inputEl.value);
    const old = btnEl.textContent;
    btnEl.textContent = 'Copied';
    setTimeout(() => (btnEl.textContent = old), 1200);
  } catch {
    inputEl.select();
  }
}

async function init() {
  const res = await fetch('/api/state');
  bootInfo = await res.json();

  if (!bootInfo.httpsReady) {
    el.certBanner.classList.remove('hidden');
  }

  el.obsUrl.value = `http://127.0.0.1:${bootInfo.httpPort}/view`;

  el.ifaceSelect.innerHTML = '';
  if (bootInfo.interfaces.length === 0) {
    const opt = document.createElement('option');
    opt.value = '127.0.0.1';
    opt.textContent = 'No LAN adapter found (127.0.0.1)';
    el.ifaceSelect.appendChild(opt);
  } else {
    for (const iface of bootInfo.interfaces) {
      const opt = document.createElement('option');
      opt.value = iface.ip;
      opt.textContent = `${iface.ip} — ${iface.kind} (${iface.name})`;
      el.ifaceSelect.appendChild(opt);
    }
  }

  await updateQrForSelectedIp();
  applyServerState(bootInfo.state, bootInfo.viewerCount);
  connectControllerWs();
}

el.ifaceSelect.addEventListener('change', updateQrForSelectedIp);
el.btnCopyCam.addEventListener('click', () => copyText(el.camUrl, el.btnCopyCam));
el.btnCopyObs.addEventListener('click', () => copyText(el.obsUrl, el.btnCopyObs));
el.btnTogglePreview.addEventListener('click', () => (previewEnabled ? stopPreview() : startPreview()));

el.btnFront.addEventListener('click', () => sendCamControl({ facingMode: 'user', deviceId: '' }));
el.btnRear.addEventListener('click', () => sendCamControl({ facingMode: 'environment', deviceId: '' }));
el.presetSelect.addEventListener('change', () => sendCamControl({ preset: el.presetSelect.value }));
el.bitrateSelect.addEventListener('change', () => sendCamControl({ maxBitrateMbps: Number(el.bitrateSelect.value) }));

el.btnFit.addEventListener('click', () => {
  const next = el.btnFit.dataset.fit === 'cover' ? 'contain' : 'cover';
  sendViewControl({ fit: next });
});

el.btnMirror.addEventListener('click', () => {
  const next = el.btnMirror.dataset.mirror !== '1';
  sendViewControl({ mirror: next });
});

for (const btn of el.rotButtons) {
  btn.addEventListener('click', () => sendViewControl({ rotate: Number(btn.dataset.rot) }));
}

el.zoomRange.addEventListener('input', () => {
  const z = Number(el.zoomRange.value);
  el.zoomVal.textContent = `${z.toFixed(1)}×`;
  sendCamControl({ zoom: z });
});

init();
