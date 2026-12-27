'use strict';

const NAMESPACE = 'urn:x-cast:io.music-assistant.cast';

// Sent to the server when the device's own UI asks for a queue jump.
const PLAYER_COMMAND_TYPE = 'player_command';

// Mirrors CAF's built-in ~5 min idle-application timeout, replicated below.
const IDLE_SHUTDOWN_SEC = 300;
const LYRICS_SYNC_INTERVAL_MS = 200;

const context = cast.framework.CastReceiverContext.getInstance();
const playerManager = context.getPlayerManager();

const mediaPlayerEl = document.querySelector('cast-media-player');
const dashboardFrameEl = document.getElementById('dashboard-frame');
const lyricsOverlayEl = document.getElementById('lyrics-overlay');
const lyricsContainerEl = document.getElementById('lyrics-container');

let idleShutdownTimer = null;
let lyricsSyncTimer = null;
let parsedLyrics = [];
let activeLineIndex = -1;
let currentLyricsKey = null;
let currentLyricsUri = null;

// --- Lyrics overlay ---

/**
 * Parse LRC formatted lyrics into sorted { time, text } entries.
 * Supports [mm:ss], [mm:ss.xx], [mm:ss.xxx] and multiple tags per line.
 */
function parseLrc(lrcText) {
  if (!lrcText || typeof lrcText !== 'string') return [];
  const entries = [];
  const tagRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

  for (const rawLine of lrcText.split(/\r?\n/)) {
    const timestamps = [];
    let match;
    tagRegex.lastIndex = 0;
    while ((match = tagRegex.exec(rawLine)) !== null) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseInt(match[2], 10);
      const fracRaw = match[3] || '0';
      const frac = parseInt(fracRaw, 10) / Math.pow(10, fracRaw.length);
      timestamps.push(minutes * 60 + seconds + frac);
    }
    if (timestamps.length === 0) continue;
    const text = rawLine.replace(tagRegex, '').trim();
    if (!text) continue;
    for (const time of timestamps) {
      entries.push({ time, text });
    }
  }

  entries.sort((a, b) => a.time - b.time);
  return entries;
}

function stopLyricsSync() {
  if (lyricsSyncTimer !== null) {
    clearInterval(lyricsSyncTimer);
    lyricsSyncTimer = null;
  }
}

function clearLyrics() {
  stopLyricsSync();
  parsedLyrics = [];
  activeLineIndex = -1;
  lyricsContainerEl.textContent = '';
  lyricsOverlayEl.hidden = true;
}

function getCurrentTrackTimeSec() {
  const currentTime = playerManager.getCurrentTimeSec() || 0;
  const meta = playerManager.getMediaInformation()?.metadata || {};
  const sectionStart = typeof meta.sectionStartTimeInMedia === 'number'
    ? meta.sectionStartTimeInMedia
    : 0;
  return Math.max(0, currentTime - sectionStart);
}

function syncLyrics() {
  if (parsedLyrics.length === 0 || !dashboardFrameEl.hidden || lyricsOverlayEl.hidden) return;
  const trackTime = getCurrentTrackTimeSec();

  let nextIndex = -1;
  for (let i = 0; i < parsedLyrics.length; i++) {
    if (parsedLyrics[i].time <= trackTime) {
      nextIndex = i;
    } else {
      break;
    }
  }

  if (nextIndex === activeLineIndex) return;
  activeLineIndex = nextIndex;

  const lineEls = lyricsContainerEl.children;
  for (let i = 0; i < lineEls.length; i++) {
    lineEls[i].classList.toggle('past', i < activeLineIndex);
    lineEls[i].classList.toggle('active', i === activeLineIndex);
  }

  if (activeLineIndex >= 0 && lineEls[activeLineIndex]) {
    lineEls[activeLineIndex].scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function startLyricsSync() {
  if (parsedLyrics.length === 0 || lyricsSyncTimer !== null) return;
  syncLyrics();
  lyricsSyncTimer = setInterval(syncLyrics, LYRICS_SYNC_INTERVAL_MS);
}

function renderLyrics(message) {
  clearLyrics();
  currentLyricsKey = typeof message.key === 'string' && message.key ? message.key : null;
  currentLyricsUri = typeof message.uri === 'string' ? message.uri : null;

  const entries = parseLrc(message.lrc);
  if (entries.length > 0) {
    parsedLyrics = entries;
    const frag = document.createDocumentFragment();
    for (const entry of entries) {
      const div = document.createElement('div');
      div.className = 'lyrics-line';
      div.textContent = entry.text;
      frag.appendChild(div);
    }
    lyricsContainerEl.appendChild(frag);
    lyricsOverlayEl.hidden = false;
    if (playerManager.getPlayerState() === cast.framework.messages.PlayerState.PLAYING) {
      startLyricsSync();
    }
    return;
  }

  const plain = typeof message.plain === 'string' ? message.plain.trim() : '';
  if (plain) {
    const div = document.createElement('div');
    div.className = 'lyrics-plain';
    div.textContent = plain;
    lyricsContainerEl.appendChild(div);
    lyricsOverlayEl.hidden = false;
  }
}

// update metadata
function updateMetadata(metaData){
  try {
    // retrieve current media information
    const mediaInformation = playerManager.getMediaInformation()
    // update its metadata
    mediaInformation.metadata = metaData
    // update current media information
    playerManager.setMediaInformation(mediaInformation)
  } catch(err){
    console.warn("updateMetadata error", err)
  }
}

// With disableIdleTimeout we must shut down idle audio-only sessions ourselves
// to keep behavior parity with the stock receiver; a visible dashboard keeps
// the session alive indefinitely. Like the stock timeout, we only shut down
// once no sender is connected - a connected sender keeps the session alive.
function updateIdleShutdownTimer() {
  const dashboardActive = !dashboardFrameEl.hidden;
  const playerIdle =
    playerManager.getPlayerState() === cast.framework.messages.PlayerState.IDLE;
  const senderConnected = context.getSenders().length > 0;
  if (!dashboardActive && playerIdle && !senderConnected) {
    if (idleShutdownTimer === null) {
      idleShutdownTimer = setTimeout(() => context.stop(), IDLE_SHUTDOWN_SEC * 1000);
    }
  } else if (idleShutdownTimer !== null) {
    clearTimeout(idleShutdownTimer);
    idleShutdownTimer = null;
  }
}

// A silent looping video held in PLAYING keeps the dashboard on screen: smart
// displays deactivate media-less apps and Android TV screensaves over them.
const KEEPALIVE_INTERVAL_SEC = 120;
const KEEPALIVE_CONTENT_ID = location.origin + '/dashboard-keepalive.mp4';
let keepaliveTimer = null;

function playKeepaliveMedia() {
  const loadRequest = new cast.framework.messages.LoadRequestData();
  loadRequest.autoplay = true;
  loadRequest.media = new cast.framework.messages.MediaInformation();
  loadRequest.media.contentId = KEEPALIVE_CONTENT_ID;
  loadRequest.media.contentType = 'video/mp4';
  loadRequest.media.streamType = cast.framework.messages.StreamType.BUFFERED;
  const metadata = new cast.framework.messages.GenericMediaMetadata();
  metadata.title = 'Music Assistant';
  loadRequest.media.metadata = metadata;
  loadRequest.queueData = new cast.framework.messages.QueueData();
  loadRequest.queueData.repeatMode = cast.framework.messages.RepeatMode.REPEAT_SINGLE;
  loadRequest.requestId = 0;
  playerManager.load(loadRequest);
}

function keepaliveTick() {
  // real playback already keeps the app active - never clobber it
  const info = playerManager.getMediaInformation();
  const isKeepalive = !!info && info.contentId === KEEPALIVE_CONTENT_ID;
  const state = playerManager.getPlayerState();
  if (isKeepalive && state === cast.framework.messages.PlayerState.PLAYING) return;
  if (!isKeepalive && state !== cast.framework.messages.PlayerState.IDLE) return;
  playKeepaliveMedia();
}

function startKeepalive() {
  if (keepaliveTimer !== null) return;
  keepaliveTick();
  keepaliveTimer = setInterval(keepaliveTick, KEEPALIVE_INTERVAL_SEC * 1000);
}

function stopKeepalive() {
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  const info = playerManager.getMediaInformation();
  if (info && info.contentId === KEEPALIVE_CONTENT_ID) {
    playerManager.stop();
  }
}

// hand the screen back to the regular media UI (audio keeps playing)
function hideDashboard() {
  if (dashboardFrameEl.hidden) return;
  dashboardFrameEl.hidden = true;
  // about:blank, not '': an empty src reloads the receiver page inside the iframe
  dashboardFrameEl.src = 'about:blank';
  mediaPlayerEl.hidden = false;
  document.body.classList.remove('dashboard-active');
  stopKeepalive();
  updateIdleShutdownTimer();
}

// show the MA dashboard fullscreen and hide the audio media player
function showDashboard({ url }) {
  dashboardFrameEl.src = url;
  dashboardFrameEl.hidden = false;
  mediaPlayerEl.hidden = true;
  // drives the CSS that keeps the media player UI hidden when media loads
  document.body.classList.add('dashboard-active');
  startKeepalive();
  updateIdleShutdownTimer();
}


context.addCustomMessageListener(NAMESPACE, event => {
  const message = event.data;
  if (!message) return;
  // never log the full message: show_dashboard carries a one-time auth code
  console.log("MSG:" + message.type)
  if (message.type === 'show_dashboard') {
    if (!message.url) return;
    showDashboard(message);
    context.sendCustomMessage(NAMESPACE, event.senderId, {
      type: 'receiver_status',
      connected: true,
    });
  } else if (message.type === 'hide_dashboard') {
    hideDashboard();
    context.sendCustomMessage(NAMESPACE, event.senderId, {
      type: 'receiver_status',
      connected: true,
    });
  } else if (message.type === 'lyrics') {
    renderLyrics(message);
  }
});

// A newly loaded media item clears the lyrics of the previous track. The server
// sends the matching lyrics (or an empty message) right after the LOAD.
playerManager.setMessageInterceptor(
  cast.framework.messages.MessageType.LOAD, data => {
    const contentId = data?.media?.contentId;
    if (contentId && contentId !== KEEPALIVE_CONTENT_ID) {
      clearLyrics();
      currentLyricsKey = null;
      currentLyricsUri = null;
    }
    return data;
  }
);

// Sender GET_PLAY request
playerManager.setMessageInterceptor(
  cast.framework.messages.MessageType.PLAY, data => {
    console.log("MSG:PLAY", data)
    // update Player metadata with data.customData.metadata if any
    if (data && data.customData && data.customData.metadata)
      updateMetadata(data.customData.metadata)
    return data
  }
)

// Next/previous arrive as a QUEUE_UPDATE jump (QUEUE_NEXT/QUEUE_PREV are not
// interceptable); MA owns the queue, so forward and stop CAF touching its own.
playerManager.setMessageInterceptor(
  cast.framework.messages.MessageType.QUEUE_UPDATE, data => {
    if (!data || typeof data.jump !== 'number' || data.jump === 0) return data;
    context.sendCustomMessage(NAMESPACE, undefined, {
      type: PLAYER_COMMAND_TYPE,
      command: data.jump > 0 ? 'next' : 'previous',
    });
    return null;
  }
)

// Audio and dashboard coexist in one session: a LOAD while a dashboard is
// shown plays behind it (the dashboard renders the now-playing state itself);
// the media player UI is only visible when no dashboard is active.

// re-evaluate the idle shutdown on every player state change
playerManager.addEventListener(
  cast.framework.events.EventType.MEDIA_STATUS,
  () => {
    updateIdleShutdownTimer();
    if (playerManager.getPlayerState() === cast.framework.messages.PlayerState.PLAYING) {
      startLyricsSync();
    } else {
      stopLyricsSync();
    }
  }
);

// a sender (dis)connecting also changes whether we may idle-shut-down
context.addEventListener(
  cast.framework.system.EventType.SENDER_CONNECTED,
  () => updateIdleShutdownTimer()
);
context.addEventListener(
  cast.framework.system.EventType.SENDER_DISCONNECTED,
  () => updateIdleShutdownTimer()
);

const options = new cast.framework.CastReceiverOptions();
// The built-in idle timeout would kill long-running dashboard sessions; we
// disable it and replicate the idle shutdown ourselves for audio-only sessions.
options.disableIdleTimeout = true;
// Without these bits the Cast UI draws no next/previous button and the SDK
// rejects jump requests before they reach our interceptor.
options.supportedCommands =
  cast.framework.messages.Command.ALL_BASIC_MEDIA |
  cast.framework.messages.Command.QUEUE_NEXT |
  cast.framework.messages.Command.QUEUE_PREV;
options.customNamespaces = { [NAMESPACE]: cast.framework.system.MessageType.JSON };
context.start(options);
updateIdleShutdownTimer();
