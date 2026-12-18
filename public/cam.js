const PRESETS = {
  '720p30': { width: 1280, height: 720, fps: 30 },
  '720p60': { width: 1280, height: 720, fps: 60 },
  '1080p30': { width: 1920, height: 1080, fps: 30 },
  '1080p60': { width: 1920, height: 1080, fps: 60 }
};

const params = new URLSearchParams(location.search);
const token = params.get('t') || '';

const el = {
  statusBadge: document.getElementById('statusBadge'),
  statusText: document.getElementById('statusText'),
  errorBanner: document.getElementById('errorBanner'),
  previewBox: document.getElementById('previewBox'),
  preview: document.getElementById('preview'),
  btnStartStop: document.getElementById('btnStartStop'),
  btnDim: document.getElementById('btnDim'),
  btnFlip: document.getElementById('btnFlip'),
  btnTogglePreview: document.getElementById('btnTogglePreview'),
  lensSelect: document.getElementById('lensSelect'),
  presetSelect: document.getElementById('presetSelect'),
  bitrateSelect: document.getElementById('bitrateSelect'),
  btnMirror: document.getElementById('btnMirror'),
  btnAudio: document.getElementById('btnAudio'),
  dimOverlay: document.getElementById('dimOverlay'),
  statRes: document.getElementById('statRes'),
  statFps: document.getElementById('statFps'),
  statBitrate: document.getElementById('statBitrate')
};

const state = {
  streaming: false,
  senderState: 'Idle',
  previewHidden: false,
  preset: '1080p30',
  maxBitrateMbps: 6,
  facingMode: 'environment',
  deviceId: '',
  mirror: false,
  audio: false,
  contentHint: 'motion',
  zoom: 1,
  devices: []
};

let ws = null;
let wsReconnectMs = 1000;
let wsPingTimer = null;
let localStream = null;
let wakeLock = null;
let statsTimer = null;
let prevBytesSent = 0;
let prevStatsTs = 0;
const peers = new Map(); // viewerId -> RTCPeerConnection

function showError(msg) {
  el.errorBanner.textContent = msg;
  el.errorBanner.classList.remove('hidden');
}

function clearError() {
  el.errorBanner.textContent = '';
  el.errorBanner.classList.add('hidden');
}

function setStatus(status) {
  state.senderState = status;
  el.statusText.textContent = status;
  el.statusBadge.className = 'badge';
  if (status === 'Live') el.statusBadge.classList.add('live');
  else if (status === 'Connecting' || status === 'Reconnecting') el.statusBadge.classList.add('connecting');
  else if (status === 'Error') el.statusBadge.classList.add('error');
  sendStatus();
}

function wsSend(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function sendStatus() {
  const track = localStream?.getVideoTracks()[0];
  const settings = track ? track.getSettings() : {};
  const caps = track && typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  const zoomCap = caps.zoom;

  wsSend({
    type: 'sender-status',
    senderState: state.senderState,
    camConfig: {
      preset: state.preset,
      maxBitrateMbps: state.maxBitrateMbps,
      facingMode: state.facingMode,
      deviceId: state.deviceId,
      mirror: state.mirror,
      audio: state.audio,
      contentHint: state.contentHint,
      zoom: state.zoom
    },
    senderMeta: {
      width: settings.width || 0,
      height: settings.height || 0,
      fps: Math.round(settings.frameRate || 0),
      facingMode: state.facingMode,
      deviceId: settings.deviceId || state.deviceId,
      devices: state.devices,
      zoomSupported: Boolean(zoomCap && typeof zoomCap.min === 'number' && typeof zoomCap.max === 'number'),
      zoomMin: zoomCap?.min ?? 1,
      zoomMax: zoomCap?.max ?? 1,
      zoomStep: zoomCap?.step ?? 0.1,
      zoom: settings.zoom ?? state.zoom
    }
  });
}

function syncUI() {
  el.btnStartStop.textContent = state.streaming ? 'Stop Stream' : 'Start Stream';
  el.btnStartStop.className = state.streaming ? 'danger' : 'primary';
  el.presetSelect.value = state.preset;
  el.bitrateSelect.value = String(state.maxBitrateMbps);
  el.btnMirror.textContent = state.mirror ? 'On' : 'Off';
  el.btnMirror.classList.toggle('active', state.mirror);
  el.preview.classList.toggle('mirrored', state.mirror);
  el.btnAudio.textContent = state.audio ? 'On' : 'Off';
  el.btnAudio.classList.toggle('active', state.audio);
  if (state.deviceId) {
    el.lensSelect.value = state.deviceId;
  }
}

function buildConstraints() {
  const p = PRESETS[state.preset] || PRESETS['1080p30'];
  const video = {
    width: { ideal: p.width },
    height: { ideal: p.height },
    frameRate: { ideal: p.fps, max: p.fps }
  };
  if (state.deviceId) {
    video.deviceId = { exact: state.deviceId };
  } else {
    video.facingMode = { ideal: state.facingMode };
  }
  return {
    video,
    audio: state.audio ? { echoCancellation: true, noiseSuppression: true } : false
  };
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const cams = all
      .filter((d) => d.kind === 'videoinput')
      .map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `Camera ${idx + 1}`
      }));
    state.devices = cams;

    const current = el.lensSelect.value;
    el.lensSelect.innerHTML = '<option value="">Auto (Front / Rear)</option>';
    for (const cam of cams) {
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.textContent = cam.label;
      el.lensSelect.appendChild(opt);
    }
    if (state.deviceId && cams.some((c) => c.deviceId === state.deviceId)) {
      el.lensSelect.value = state.deviceId;
    } else if (current && cams.some((c) => c.deviceId === current)) {
      el.lensSelect.value = current;
    }
  } catch {
    // Ignore enumeration errors
  }
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    // iOS Safari may deny wakeLock in low-power mode
  }
}

async function releaseWakeLock() {
  if (wakeLock) {
    try {
      await wakeLock.release();
    } catch {}
    wakeLock = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.streaming) {
    requestWakeLock();
  }
});

function preferH264(pc) {
  if (typeof RTCRtpTransceiver === 'undefined' || !RTCRtpTransceiver.prototype.setCodecPreferences) return;
  if (!RTCRtpSender.getCapabilities) return;
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps || !caps.codecs) return;
  const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
  const others = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
  if (h264.length === 0) return;

  for (const transceiver of pc.getTransceivers()) {
    if (transceiver.sender && transceiver.sender.track?.kind === 'video') {
      try {
        transceiver.setCodecPreferences([...h264, ...others]);
      } catch {
        // Fallback to browser default
      }
    }
  }
}

async function applySenderBitrate(pc) {
  const maxBitrate = state.maxBitrateMbps * 1_000_000;
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue;
    try {
      const p = sender.getParameters();
      if (!p.encodings || p.encodings.length === 0) {
        p.encodings = [{}];
      }
      p.encodings[0].maxBitrate = maxBitrate;
      await sender.setParameters(p);
    } catch {
      // Some Safari builds restrict dynamic bitrate updates
    }
  }
}

async function applyBitrateAllPeers() {
  for (const pc of peers.values()) {
    await applySenderBitrate(pc);
  }
}

async function createPeerForViewer(viewerId) {
  if (!localStream) return;
  closePeer(viewerId);

  const pc = new RTCPeerConnection({ iceServers: [] });
  peers.set(viewerId, pc);

  for (const track of localStream.getTracks()) {
    if (track.kind === 'video' && 'contentHint' in track) {
      track.contentHint = state.contentHint;
    }
    pc.addTrack(track, localStream);
  }

  preferH264(pc);

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      wsSend({ type: 'ice', to: viewerId, candidate: ev.candidate });
    }
  };

  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'connected') {
      setStatus('Live');
      applySenderBitrate(pc);
    } else if (s === 'disconnected' || s === 'failed') {
      setStatus('Reconnecting');
      restartPeer(viewerId);
    }
  };

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsSend({ type: 'offer', to: viewerId, sdp: pc.localDescription });
  } catch (err) {
    showError(`Offer failed: ${err.message}`);
  }
}

async function restartPeer(viewerId) {
  const pc = peers.get(viewerId);
  if (!pc || !localStream) return;
  try {
    const offer = await pc.createOffer({ iceRestart: true });
    await pc.setLocalDescription(offer);
    wsSend({ type: 'offer', to: viewerId, sdp: pc.localDescription });
  } catch {
    await createPeerForViewer(viewerId);
  }
}

function closePeer(viewerId) {
  const pc = peers.get(viewerId);
  if (pc) {
    pc.close();
    peers.delete(viewerId);
  }
}

function closeAllPeers() {
  for (const id of peers.keys()) {
    closePeer(id);
  }
}

async function acquireStream() {
  if (!window.isSecureContext) {
    throw new Error('Insecure context: open this page over HTTPS (https://<PC-IP>:3443/cam?t=...).');
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('getUserMedia() is unavailable in this browser.');
  }

  const constraints = buildConstraints();
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    // Fallback if exact fps/deviceId is rejected by iOS Safari
    if (state.deviceId) {
      state.deviceId = '';
      return await navigator.mediaDevices.getUserMedia(buildConstraints());
    }
    throw err;
  }
}

async function startStream() {
  clearError();
  setStatus('Connecting');
  try {
    const stream = await acquireStream();
    localStream = stream;
    el.preview.srcObject = stream;
    state.streaming = true;
    syncUI();
    await refreshDevices();
    await requestWakeLock();
    startStatsLoop();
    sendStatus();

    connectWebSocket();
  } catch (err) {
    state.streaming = false;
    setStatus('Error');
    if (err.name === 'NotAllowedError') {
      showError('Camera permission denied. Allow Camera access in iOS Safari Settings and reload.');
    } else {
      showError(err.message || 'Failed to start camera.');
    }
    syncUI();
  }
}

async function switchTrackCleanly() {
  if (!state.streaming) return;
  clearError();
  const oldStream = localStream;
  let newStream = null;

  try {
    newStream = await acquireStream();
  } catch (err) {
    // iOS Safari sometimes refuses concurrent camera sessions; release first then reacquire
    if (oldStream) {
      oldStream.getTracks().forEach((t) => t.stop());
    }
    try {
      newStream = await acquireStream();
    } catch (err2) {
      setStatus('Error');
      showError(`Camera switch failed: ${err2.message}`);
      return;
    }
  }

  const newVideoTrack = newStream.getVideoTracks()[0];
  const newAudioTrack = newStream.getAudioTracks()[0] || null;
  if (newVideoTrack && 'contentHint' in newVideoTrack) {
    newVideoTrack.contentHint = state.contentHint;
  }

  for (const pc of peers.values()) {
    const senders = pc.getSenders();
    const vSender = senders.find((s) => s.track?.kind === 'video' || (!s.track && newVideoTrack));
    if (vSender && newVideoTrack) {
      await vSender.replaceTrack(newVideoTrack);
    }
    const aSender = senders.find((s) => s.track?.kind === 'audio');
    if (aSender && newAudioTrack) {
      await aSender.replaceTrack(newAudioTrack);
    }
  }

  localStream = newStream;
  el.preview.srcObject = newStream;
  if (oldStream && oldStream !== newStream) {
    oldStream.getTracks().forEach((t) => t.stop());
  }
  await refreshDevices();
  await applyBitrateAllPeers();
  sendStatus();
}

function stopStream() {
  state.streaming = false;
  closeAllPeers();
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  el.preview.srcObject = null;
  stopStatsLoop();
  releaseWakeLock();
  el.statRes.textContent = '—';
  el.statFps.textContent = '—';
  el.statBitrate.textContent = '—';
  setStatus('Idle');
  syncUI();
}

function startStatsLoop() {
  stopStatsLoop();
  prevBytesSent = 0;
  prevStatsTs = 0;
  statsTimer = setInterval(async () => {
    const track = localStream?.getVideoTracks()[0];
    if (track) {
      const s = track.getSettings();
      if (s.width && s.height) el.statRes.textContent = `${s.width}×${s.height}`;
      if (s.frameRate) el.statFps.textContent = `${Math.round(s.frameRate)}`;
    }

    const firstPc = peers.values().next().value;
    if (!firstPc) return;
    try {
      const report = await firstPc.getStats();
      report.forEach((stat) => {
        if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
          const now = stat.timestamp;
          const bytes = stat.bytesSent || 0;
          if (prevStatsTs > 0 && now > prevStatsTs) {
            const kbps = Math.round(((bytes - prevBytesSent) * 8) / (now - prevStatsTs));
            el.statBitrate.textContent = `${(kbps / 1000).toFixed(1)} Mbps`;
          }
          prevBytesSent = bytes;
          prevStatsTs = now;
        }
      });
    } catch {}
  }, 1000);
}

function stopStatsLoop() {
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
}

async function applyZoom(zoomValue) {
  state.zoom = Number(zoomValue);
  const track = localStream?.getVideoTracks()[0];
  if (!track) return;
  try {
    await track.applyConstraints({ advanced: [{ zoom: state.zoom }] });
    sendStatus();
  } catch {
    // Ignore if zoom constraint unsupported
  }
}

async function handleRemoteControl(patch) {
  let needTrackSwitch = false;
  let needBitrate = false;

  if (patch.preset && patch.preset !== state.preset) {
    state.preset = patch.preset;
    needTrackSwitch = true;
  }
  if (patch.facingMode && patch.facingMode !== state.facingMode) {
    state.facingMode = patch.facingMode;
    state.deviceId = '';
    needTrackSwitch = true;
  }
  if (typeof patch.deviceId === 'string' && patch.deviceId !== state.deviceId) {
    state.deviceId = patch.deviceId;
    needTrackSwitch = true;
  }
  if (typeof patch.audio === 'boolean' && patch.audio !== state.audio) {
    state.audio = patch.audio;
    needTrackSwitch = true;
  }
  if (typeof patch.maxBitrateMbps === 'number' && patch.maxBitrateMbps !== state.maxBitrateMbps) {
    state.maxBitrateMbps = patch.maxBitrateMbps;
    needBitrate = true;
  }
  if (typeof patch.mirror === 'boolean') {
    state.mirror = patch.mirror;
  }
  if (typeof patch.zoom === 'number') {
    await applyZoom(patch.zoom);
  }

  syncUI();
  if (needTrackSwitch && state.streaming) {
    await switchTrackCleanly();
  } else if (needBitrate && state.streaming) {
    await applyBitrateAllPeers();
  }
  sendStatus();
}

function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?t=${encodeURIComponent(token)}`);

  ws.onopen = () => {
    wsReconnectMs = 1000;
    wsSend({ type: 'hello', role: 'sender', token });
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

    if (msg.type === 'error') {
      showError(msg.message || 'Signaling error.');
      setStatus('Error');
      return;
    }

    if (msg.type === 'welcome') {
      if (msg.camConfig) {
        Object.assign(state, msg.camConfig);
        syncUI();
      }
      if (state.streaming && Array.isArray(msg.viewers)) {
        for (const viewerId of msg.viewers) {
          await createPeerForViewer(viewerId);
        }
        setStatus(msg.viewers.length > 0 ? 'Live' : 'Connecting');
      }
      sendStatus();
      return;
    }

    if (msg.type === 'viewer-joined' && state.streaming) {
      await createPeerForViewer(msg.viewerId);
      return;
    }

    if (msg.type === 'viewer-left') {
      closePeer(msg.viewerId);
      if (peers.size === 0 && state.streaming) {
        setStatus('Connecting');
      }
      return;
    }

    if (msg.type === 'answer') {
      const pc = peers.get(msg.from);
      if (pc && msg.sdp) {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      }
      return;
    }

    if (msg.type === 'ice') {
      const pc = peers.get(msg.from);
      if (pc && msg.candidate) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {}
      }
      return;
    }

    if (msg.type === 'request-offer' && state.streaming) {
      await createPeerForViewer(msg.from);
      return;
    }

    if (msg.type === 'cam-control' && msg.patch) {
      await handleRemoteControl(msg.patch);
    }
  };

  ws.onclose = () => {
    clearInterval(wsPingTimer);
    if (state.streaming) {
      setStatus('Reconnecting');
    }
    setTimeout(() => {
      wsReconnectMs = Math.min(wsReconnectMs * 2, 8000);
      connectWebSocket();
    }, wsReconnectMs);
  };
}

// UI event listeners
el.btnStartStop.addEventListener('click', () => {
  if (state.streaming) stopStream();
  else startStream();
});

el.btnFlip.addEventListener('click', async () => {
  state.deviceId = '';
  state.facingMode = state.facingMode === 'environment' ? 'user' : 'environment';
  syncUI();
  await switchTrackCleanly();
});

el.lensSelect.addEventListener('change', async () => {
  state.deviceId = el.lensSelect.value;
  await switchTrackCleanly();
});

el.presetSelect.addEventListener('change', async () => {
  state.preset = el.presetSelect.value;
  await switchTrackCleanly();
});

el.bitrateSelect.addEventListener('change', async () => {
  state.maxBitrateMbps = Number(el.bitrateSelect.value);
  await applyBitrateAllPeers();
  sendStatus();
});

el.btnMirror.addEventListener('click', () => {
  state.mirror = !state.mirror;
  syncUI();
  sendStatus();
});

el.btnAudio.addEventListener('click', async () => {
  state.audio = !state.audio;
  syncUI();
  await switchTrackCleanly();
});

el.btnTogglePreview.addEventListener('click', () => {
  state.previewHidden = !state.previewHidden;
  el.previewBox.classList.toggle('hidden', state.previewHidden);
  el.btnTogglePreview.textContent = state.previewHidden ? 'Show Preview' : 'Hide Preview';
});

el.btnDim.addEventListener('click', () => {
  el.dimOverlay.classList.remove('hidden');
});

el.dimOverlay.addEventListener('click', () => {
  el.dimOverlay.classList.add('hidden');
});

if (!window.isSecureContext) {
  showError('HTTPS is required on iOS Safari for camera access.');
}

syncUI();
connectWebSocket();
