'use strict';

const NAMESPACE = 'urn:x-cast:io.music-assistant.cast';

// Sent to the server when the device's own UI asks for a queue jump.
const PLAYER_COMMAND_TYPE = 'player_command';

// Mirrors CAF's built-in ~5 min idle-application timeout, replicated below.
const IDLE_SHUTDOWN_SEC = 300;

const context = cast.framework.CastReceiverContext.getInstance();
const playerManager = context.getPlayerManager();

const mediaPlayerEl = document.querySelector('cast-media-player');
const dashboardFrameEl = document.getElementById('dashboard-frame');

let idleShutdownTimer = null;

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
  hideTvControls();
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
  }
});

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

// --- TV overlay: source name and remote-operated buttons ---------------------
// CAF's TV player draws neither, and cast.framework.ui.Controls only covers
// touch devices. Touch displays keep their own CAF controls.
const CONTROLS_HIDE_SEC = 6;
const SOURCE_NAMES = {
  apple_music: 'Apple Music',
  bandcamp: 'Bandcamp',
  deezer: 'Deezer',
  qobuz: 'Qobuz',
  soundcloud: 'SoundCloud',
  spotify: 'Spotify',
  tidal: 'TIDAL',
  tunein: 'TuneIn',
  ytmusic: 'YouTube Music',
};

const sourceNameEl = document.getElementById('source-name');
const tvControlsEl = document.getElementById('tv-controls');
const tvButtons = [...tvControlsEl.querySelectorAll('[data-command]')];
let selectedButton = 0;
let controlsTimer = null;

function isTv() {
  const capabilities = context.getDeviceCapabilities() || {};
  return !!capabilities.display_supported && !capabilities.touch_input_supported;
}

// "spotify--Fr6uMSDW://track/..." -> "Spotify". A flow stream keeps the media
// item it was loaded with, so its uri says nothing about the current track.
function sourceName(info) {
  const uri = info && info.customData && info.customData.uri;
  if (!uri || (info.contentId || '').includes('/flow/')) return '';
  return SOURCE_NAMES[uri.split('://')[0].split('--')[0]] || '';
}

function updateSourceName() {
  const name = isTv() ? sourceName(playerManager.getMediaInformation()) : '';
  sourceNameEl.textContent = name;
  sourceNameEl.hidden = !name;
}

// Icons in front of the artist and the album. CAF has no option for them, so
// they go into the shadow root of its TV overlay. If CAF renames these internals
// the icons just disappear.
const PERSON_ICON = 'M12 12c2.2 0 4-1.8 4-4s-1.8-4-4-4-4 1.8-4 4 1.8 4 4 4zm0 2c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4z';
const ALBUM_ICON = 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 14.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9zm0-5.5a1 1 0 1 0 0 2 1 1 0 0 0 0-2z';

function iconRule(selector, path) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="2 2 20 20"><path d="${path}"/></svg>`;
  return `${selector} > span::before {
    content: '';
    display: inline-block;
    width: 0.9em;
    height: 0.9em;
    margin-right: 0.45em;
    vertical-align: -0.08em;
    background: currentColor;
    -webkit-mask: url("data:image/svg+xml,${encodeURIComponent(svg)}") center / contain no-repeat;
  }`;
}

function addMetadataIcons() {
  const overlay = mediaPlayerEl.shadowRoot && mediaPlayerEl.shadowRoot.querySelector('tv-overlay');
  const root = overlay && overlay.shadowRoot;
  if (!root || root.getElementById('metadata-icons')) return;
  const style = document.createElement('style');
  style.id = 'metadata-icons';
  style.textContent =
    iconRule('#castMetadataSubtitle', PERSON_ICON) + iconRule('#castMetadataSubtitle2', ALBUM_ICON);
  root.appendChild(style);
}

function selectButton(index) {
  selectedButton = Math.max(0, Math.min(tvButtons.length - 1, index));
  tvButtons.forEach((el, i) => el.classList.toggle('selected', i === selectedButton));
}

function hideTvControls() {
  clearTimeout(controlsTimer);
  controlsTimer = null;
  tvControlsEl.hidden = true;
}

function showTvControls() {
  if (tvControlsEl.hidden) {
    selectButton(tvButtons.findIndex(el => el.dataset.command === 'next'));
    tvControlsEl.hidden = false;
  }
  clearTimeout(controlsTimer);
  controlsTimer = setTimeout(hideTvControls, CONTROLS_HIDE_SEC * 1000);
}

function runTvCommand(command) {
  if (command === 'play_pause') {
    const state = playerManager.getPlayerState();
    if (state === cast.framework.messages.PlayerState.PAUSED) {
      playerManager.play();
    } else if (state !== cast.framework.messages.PlayerState.IDLE) {
      playerManager.pause();
    }
    return;
  }
  context.sendCustomMessage(NAMESPACE, undefined, { type: PLAYER_COMMAND_TYPE, command });
}

// Up/Down open the buttons. While they are closed every other key keeps its
// CAF meaning (OK pauses, Left/Right seek).
function onRemoteKey(event) {
  if (!isTv() || !dashboardFrameEl.hidden) return;
  const open = !tvControlsEl.hidden;
  // the player is briefly IDLE between tracks: open buttons keep working then,
  // or a second OK on "next" would reach CAF and pause
  const idle = playerManager.getPlayerState() === cast.framework.messages.PlayerState.IDLE;
  if (idle && !open) return;
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    // a held key must not flicker the buttons
    if (!event.repeat) { if (open) hideTvControls(); else showTvControls(); }
  } else if (open && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    selectButton(selectedButton + (event.key === 'ArrowRight' ? 1 : -1));
    showTvControls();
  } else if (open && event.key === 'Enter') {
    if (!event.repeat) runTvCommand(tvButtons[selectedButton].dataset.command);
    showTvControls();
  } else {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
}

// capture phase: ahead of CAF's own key handling
window.addEventListener('keydown', onRemoteKey, true);

// Audio and dashboard coexist in one session: a LOAD while a dashboard is
// shown plays behind it (the dashboard renders the now-playing state itself);
// the media player UI is only visible when no dashboard is active.

// re-evaluate the idle shutdown on every player state change
playerManager.addEventListener(
  cast.framework.events.EventType.MEDIA_STATUS,
  () => {
    updateIdleShutdownTimer();
    updateSourceName();
    addMetadataIcons();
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
