/* Cinéma — Client multi-salles (PC / iPad / Téléphone) */
(() => {
  'use strict';

  function getOrCreateClientId() {
    let id = localStorage.getItem('cinema_client_id');
    if (!id || !/^[a-zA-Z0-9_-]{8,80}$/.test(id)) {
      const rand = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID().replace(/-/g, '')
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
      id = `cli_${rand}`;
      localStorage.setItem('cinema_client_id', id);
    }
    return id;
  }

  const state = {
    clientId: getOrCreateClientId(),
    userName: localStorage.getItem('cinema_name') || '',
    token: null,
    socket: null,
    lobbyRooms: [],
    maxRooms: 10,
    specialCode: '69',
    currentRoom: null,
    users: [],
    library: [],
    driveFolders: [],
    selectedFolderId: null,
    activeMedia: null,
    storageUsedBytes: 0,
    maxUploadBytes: 20 * 1024 * 1024 * 1024,
    playback: {
      mediaId: null,
      isPlaying: false,
      waitingForAllReady: false,
      position: 0,
      updatedAt: Date.now(),
      playbackRate: 1,
      updatedBy: null,
      version: 0,
      autoPauseOnBuffer: true,
    },
    clockOffset: 0,
    isApplyingRemote: false,
    applyRemoteTimer: null,
    isScrubbing: false,
    pendingSeekPosition: null,
    pendingLiveSync: false,
    preloadTimer: null,
    preloadMediaId: null,
    preloadLastBuf: -1,
    preloadLastChangeAt: 0,
    preloadSentKey: '',
    preloadReadySent: false,
    blobUrl: null,
    downloadedMediaId: null,
    downloadAbortController: null,
    isDownloadingFull: false,
    preloadIsLateJoiner: false,
    audioUnlocked: false,
    audioCtx: null,
    userMuted: false,
    audioCheckTimer: null,
    chatOpen: window.innerWidth >= 1024,
    unreadCount: 0,
    subtitlesEnabled: false,
    uploadXhr: null,
    uploadQueue: [],
    subtitleTargetMediaId: null,
    lastLocalPlayEmit: 0,
    lastLocalPauseEmit: 0,
    lastLocalSeekEmit: 0,
    controlsHideTimer: null,
    toastTimer: null,
    isBufferingLocal: false,
    lastTapLeft: 0,
    lastTapRight: 0,
    lastRtt: 0,
  };

  const $ = (id) => document.getElementById(id);

  const dom = {
    // Lobby
    lobbyView: $('lobbyView'),
    roomCounter: $('roomCounter'),
    nameInput: $('nameInput'),
    lobbyError: $('lobbyError'),
    specialRoomCard: $('specialRoomCard'),
    specialRoomTitle: $('specialRoomTitle'),
    specialRoomCode: $('specialRoomCode'),
    specialOccupancy: $('specialOccupancy'),
    otherRoomsTitle: $('otherRoomsTitle'),
    specialActiveMovie: $('specialActiveMovie'),
    specialJoinForm: $('specialJoinForm'),
    specialPasswordInput: $('specialPasswordInput'),
    specialJoinBtn: $('specialJoinBtn'),
    joinByCodeForm: $('joinByCodeForm'),
    joinCodeInput: $('joinCodeInput'),
    joinPasswordInput: $('joinPasswordInput'),
    joinByCodeBtn: $('joinByCodeBtn'),
    otherRoomsList: $('otherRoomsList'),
    createRoomForm: $('createRoomForm'),
    newRoomNameInput: $('newRoomNameInput'),
    newRoomCodeInput: $('newRoomCodeInput'),
    createRoomBtn: $('createRoomBtn'),
    createRoomHint: $('createRoomHint'),
    createRoomError: $('createRoomError'),

    // Workspace
    workspaceView: $('workspaceView'),
    backToLobbyBtn: $('backToLobbyBtn'),
    roomTitleHeader: $('roomTitleHeader'),
    roomCodeHeader: $('roomCodeHeader'),
    currentMovieTitle: $('currentMovieTitle'),
    presenceList: $('presenceList'),
    openMediaBtn: $('openMediaBtn'),
    toggleChatBtn: $('toggleChatBtn'),
    chatUnreadBadge: $('chatUnreadBadge'),
    logoutBtn: $('logoutBtn'),

    // Player
    playerContainer: $('playerContainer'),
    video: $('videoPlayer'),
    tapZoneLeft: $('tapZoneLeft'),
    tapZoneRight: $('tapZoneRight'),
    emptyState: $('emptyState'),
    emptyAddBtn: $('emptyAddBtn'),
    preloadOverlay: $('preloadOverlay'),
    preloadTitle: $('preloadTitle'),
    preloadSub: $('preloadSub'),
    preloadSelfStats: $('preloadSelfStats'),
    preloadUsersList: $('preloadUsersList'),
    unlockAudioBtn: $('unlockAudioBtn'),
    audioUnlockedBadge: $('audioUnlockedBadge'),
    forceStartBtn: $('forceStartBtn'),
    unlockOverlay: $('unlockOverlay'),
    unlockText: $('unlockText'),
    bufferingOverlay: $('bufferingOverlay'),
    syncToast: $('syncToast'),
    stageMovieSource: $('stageMovieSource'),
    stageMovieTitle: $('stageMovieTitle'),
    stageMovieStatus: $('stageMovieStatus'),
    audioWarningBadge: $('audioWarningBadge'),
    quickPlaylistSelect: $('quickPlaylistSelect'),
    openMediaBarBtn: $('openMediaBarBtn'),
    bufferedBar: $('bufferedBar'),
    playedBar: $('playedBar'),
    seekSlider: $('seekSlider'),
    seekTooltip: $('seekTooltip'),
    playPauseBtn: $('playPauseBtn'),
    back10Btn: $('back10Btn'),
    fwd10Btn: $('fwd10Btn'),
    muteBtn: $('muteBtn'),
    volumeSlider: $('volumeSlider'),
    timeDisplay: $('timeDisplay'),
    speedSelect: $('speedSelect'),
    ccBtn: $('ccBtn'),
    bufferSyncBtn: $('bufferSyncBtn'),
    resyncBtn: $('resyncBtn'),
    syncDot: $('syncDot'),
    syncLabel: $('syncLabel'),
    fullscreenBtn: $('fullscreenBtn'),

    // Chat
    chatDrawer: $('chatDrawer'),
    closeChatBtn: $('closeChatBtn'),
    chatMessages: $('chatMessages'),
    chatForm: $('chatForm'),
    chatInput: $('chatInput'),

    // Modal
    mediaModal: $('mediaModal'),
    closeMediaModalBtn: $('closeMediaModalBtn'),
    driveForm: $('driveForm'),
    driveUrlInput: $('driveUrlInput'),
    driveTitleInput: $('driveTitleInput'),
    driveFeedback: $('driveFeedback'),
    driveSubmitBtn: $('driveSubmitBtn'),
    savedFoldersSection: $('savedFoldersSection'),
    savedFoldersTabs: $('savedFoldersTabs'),
    folderBrowser: $('folderBrowser'),
    folderBrowserTitle: $('folderBrowserTitle'),
    folderBrowserCount: $('folderBrowserCount'),
    filterVideoOnly: $('filterVideoOnly'),
    addAllFolderBtn: $('addAllFolderBtn'),
    removeFolderBtn: $('removeFolderBtn'),
    folderFilesList: $('folderFilesList'),

    dropZone: $('dropZone'),
    fileInput: $('fileInput'),
    pickFileBtn: $('pickFileBtn'),
    uploadTitleInput: $('uploadTitleInput'),
    uploadProgressWrap: $('uploadProgressWrap'),
    uploadFileName: $('uploadFileName'),
    uploadPercent: $('uploadPercent'),
    uploadProgressBar: $('uploadProgressBar'),
    uploadBytes: $('uploadBytes'),
    uploadSpeed: $('uploadSpeed'),
    uploadEta: $('uploadEta'),
    cancelUploadBtn: $('cancelUploadBtn'),
    uploadFeedback: $('uploadFeedback'),

    directUrlForm: $('directUrlForm'),
    directUrlInput: $('directUrlInput'),
    directTitleInput: $('directTitleInput'),
    directProxyCheck: $('directProxyCheck'),
    directFeedback: $('directFeedback'),
    storageText: $('storageText'),
    storageBar: $('storageBar'),
    libraryList: $('libraryList'),
    subtitleFileInput: $('subtitleFileInput'),
  };

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------
  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 Mo';
    const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
    let val = bytes;
    let i = 0;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i += 1;
    }
    return `${val.toFixed(i >= 3 ? 2 : i >= 1 ? 1 : 0)} ${units[i]}`;
  }

  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 360000) return '--:--';
    const s = Math.round(seconds);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function showNotice(el, message, type = 'error') {
    if (!el) return;
    el.textContent = message;
    el.className = `notice notice-${type}`;
    el.classList.remove('hidden');
  }

  function hideNotice(el) {
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  }

  function showSyncToast(text, duration = 2600) {
    dom.syncToast.textContent = text;
    dom.syncToast.classList.remove('hidden');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      dom.syncToast.classList.add('hidden');
    }, duration);
  }

  function appendTokenToUrl(rawUrl) {
    if (!rawUrl || !state.token) return rawUrl;
    if (rawUrl.startsWith('/api/')) {
      const sep = rawUrl.includes('?') ? '&' : '?';
      return `${rawUrl}${sep}token=${encodeURIComponent(state.token)}`;
    }
    return rawUrl;
  }

  function authHeaders(extra = {}) {
    const h = { ...extra };
    if (state.token) h['Authorization'] = `Bearer ${state.token}`;
    return h;
  }

  function getUserNameOrError() {
    const name = dom.nameInput.value.trim();
    if (!name) {
      showNotice(dom.lobbyError, 'Entrez votre prénom en haut de la page avant de continuer.');
      dom.nameInput.focus();
      return null;
    }
    state.userName = name;
    localStorage.setItem('cinema_name', name);
    hideNotice(dom.lobbyError);
    return name;
  }

  function getExpectedPosition(playback = state.playback) {
    if (!playback) return 0;
    if (!playback.isPlaying) return Math.max(0, Number(playback.position) || 0);
    const serverNowEstimate = Date.now() + state.clockOffset;
    const elapsedSec = Math.max(0, (serverNowEstimate - (Number(playback.updatedAt) || serverNowEstimate)) / 1000);
    return Math.max(0, (Number(playback.position) || 0) + elapsedSec * (Number(playback.playbackRate) || 1));
  }

  function setRemoteGuard(ms = 650) {
    state.isApplyingRemote = true;
    if (state.applyRemoteTimer) clearTimeout(state.applyRemoteTimer);
    state.applyRemoteTimer = setTimeout(() => {
      state.isApplyingRemote = false;
    }, ms);
  }

  function updateSyncIndicator(drifting = false) {
    dom.syncDot.classList.toggle('drifting', drifting);
    dom.syncLabel.textContent = drifting ? 'Rattrapage' : 'Synchro';
  }

  // -------------------------------------------------------------------------
  // Lobby Rendering & Room Actions
  // -------------------------------------------------------------------------
  async function refreshLobby() {
    try {
      const resp = await fetch('/api/rooms');
      if (!resp.ok) return;
      const data = await resp.json();
      state.maxRooms = Number(data.maxRooms) || 10;
      state.lobbyRooms = Array.isArray(data.rooms) ? data.rooms : [];
      renderLobby();
    } catch {
      // ignore temporary network glitch
    }
  }

  function renderLobby() {
    const rooms = state.lobbyRooms;
    dom.roomCounter.textContent = `${rooms.length} / ${state.maxRooms} salles`;

    const atLimit = rooms.length >= state.maxRooms;
    dom.createRoomBtn.disabled = atLimit;
    if (atLimit) {
      dom.createRoomHint.textContent = `Limite de ${state.maxRooms} salles atteinte. Supprimez une salle vide pour en ouvrir une autre.`;
    } else {
      dom.createRoomHint.textContent = `Sans mot de passe. Jusqu'à ${state.maxRooms} salles simultanées, nombre de personnes illimité.`;
    }

    // Special room (only shown when enabled on server)
    const special = rooms.find((r) => r.isSpecial);
    if (special) {
      dom.specialRoomCard.classList.remove('hidden');
      state.specialCode = special.code;
      dom.specialRoomTitle.textContent = special.name;
      dom.specialRoomCode.textContent = special.code;
      dom.specialOccupancy.textContent = `${special.occupied}/${special.maxUsers}`;
      if (special.activeTitle) {
        dom.specialActiveMovie.textContent = special.activeTitle;
        dom.specialActiveMovie.classList.remove('hidden');
      } else {
        dom.specialActiveMovie.classList.add('hidden');
      }
      dom.specialJoinBtn.disabled = special.occupied >= special.maxUsers;
      dom.specialJoinBtn.textContent = special.occupied >= special.maxUsers ? 'Complet' : 'Entrer';
      dom.otherRoomsTitle.textContent = 'Autres salles ouvertes (sans mot de passe)';
    } else {
      dom.specialRoomCard.classList.add('hidden');
      dom.otherRoomsTitle.textContent = 'Salles ouvertes';
    }

    // Other passwordless rooms
    const others = rooms.filter((r) => !r.isSpecial);
    dom.otherRoomsList.innerHTML = '';

    if (others.length === 0) {
      const p = document.createElement('p');
      p.className = 'room-list-empty';
      p.textContent = special
        ? 'Aucune autre salle ouverte pour le moment.'
        : 'Aucune salle ouverte pour le moment.';
      dom.otherRoomsList.appendChild(p);
      return;
    }

    for (const room of others) {
      const row = document.createElement('div');
      row.className = 'room-row';

      const info = document.createElement('div');
      info.className = 'room-row-info';

      const nameEl = document.createElement('div');
      nameEl.className = 'room-row-name';
      nameEl.textContent = room.name;

      const isFull = room.maxUsers !== null && room.occupied >= room.maxUsers;
      const occupancyText = room.maxUsers !== null
        ? `${room.occupied}/${room.maxUsers}`
        : `${room.occupied} connecté${room.occupied > 1 ? 's' : ''}`;

      const subEl = document.createElement('div');
      subEl.className = 'room-row-sub';
      subEl.textContent = `Code : ${room.code} | ${occupancyText}`;

      info.appendChild(nameEl);
      info.appendChild(subEl);

      if (room.activeTitle) {
        const movieEl = document.createElement('div');
        movieEl.className = 'room-now-playing';
        const statusTxt = room.waitingForAllReady
          ? 'Préchargement…'
          : room.isPlaying
            ? `En lecture ${formatTime(room.currentPosition || 0)}`
            : `En pause ${formatTime(room.currentPosition || 0)}`;
        movieEl.textContent = `Film : ${room.activeTitle} — ${statusTxt}`;
        info.appendChild(movieEl);
      }

      const actions = document.createElement('div');
      actions.className = 'room-row-actions';

      const enterBtn = document.createElement('button');
      enterBtn.type = 'button';
      enterBtn.className = 'btn btn-dark btn-sm';
      enterBtn.textContent = isFull ? 'Complet' : 'Entrer';
      enterBtn.disabled = isFull;
      enterBtn.addEventListener('click', () => {
        joinRoom(room.code, '');
      });

      actions.appendChild(enterBtn);

      if (room.occupied === 0) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger-outline btn-sm';
        delBtn.textContent = 'Supprimer';
        delBtn.addEventListener('click', async () => {
          hideNotice(dom.lobbyError);
          try {
            const resp = await fetch(`/api/rooms/${encodeURIComponent(room.code)}`, { method: 'DELETE' });
            const d = await resp.json().catch(() => ({}));
            if (!resp.ok) {
              showNotice(dom.lobbyError, d.message || 'Impossible de supprimer la salle.');
              return;
            }
            refreshLobby();
          } catch {
            showNotice(dom.lobbyError, 'Erreur réseau.');
          }
        });
        actions.appendChild(delBtn);
      }

      row.appendChild(info);
      row.appendChild(actions);
      dom.otherRoomsList.appendChild(row);
    }
  }

  async function joinRoom(roomCode, password) {
    const name = getUserNameOrError();
    if (!name) return;

    unlockAudio();
    hideNotice(dom.lobbyError);

    try {
      const resp = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomCode: String(roomCode).trim(),
          password: String(password || ''),
          name,
          clientId: state.clientId,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        showNotice(dom.lobbyError, data.message || 'Connexion impossible.');
        refreshLobby();
        return;
      }

      state.token = data.token;
      state.userName = data.name;
      state.currentRoom = data.room;
      dom.specialPasswordInput.value = '';
      dom.joinPasswordInput.value = '';
      connectSocket();
    } catch {
      showNotice(dom.lobbyError, 'Erreur réseau. Vérifiez que le serveur est actif.');
    }
  }

  dom.specialJoinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    joinRoom(state.specialCode, dom.specialPasswordInput.value);
  });

  dom.joinCodeInput.addEventListener('input', () => {
    const code = dom.joinCodeInput.value.trim().toLowerCase();
    const matched = state.lobbyRooms.find((r) => r.code.toLowerCase() === code);
    const needsPassword = Boolean(matched && matched.hasPassword);
    dom.joinPasswordInput.classList.toggle('hidden', !needsPassword);
    dom.joinPasswordInput.required = needsPassword;
  });

  dom.joinByCodeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = dom.joinCodeInput.value.trim();
    if (!code) return;
    joinRoom(code, dom.joinPasswordInput.value);
  });

  dom.createRoomForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideNotice(dom.createRoomError);
    const name = getUserNameOrError();
    if (!name) return;

    const roomName = dom.newRoomNameInput.value.trim();
    const customCode = dom.newRoomCodeInput.value.trim();
    if (!roomName) return;

    dom.createRoomBtn.disabled = true;
    try {
      const resp = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: roomName, customCode }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        showNotice(dom.createRoomError, data.message || 'Impossible de créer la salle.');
        return;
      }

      dom.newRoomNameInput.value = '';
      dom.newRoomCodeInput.value = '';
      await refreshLobby();
      await joinRoom(data.room.code, '');
    } catch {
      showNotice(dom.createRoomError, 'Erreur réseau.');
    } finally {
      dom.createRoomBtn.disabled = state.lobbyRooms.length >= state.maxRooms;
    }
  });

  async function leaveRoom() {
    if (state.uploadXhr) {
      state.uploadXhr.abort();
      state.uploadXhr = null;
    }
    state.uploadQueue = [];
    try {
      await fetch('/api/logout', { method: 'POST', headers: authHeaders() });
    } catch {
      // ignore
    }
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }
    state.token = null;
    state.currentRoom = null;
    state.activeMedia = null;
    state.selectedFolderId = null;
    state.pendingLiveSync = false;
    stopPreloadMonitor();
    cleanupCurrentDownloadAndBlob();
    dom.preloadOverlay.classList.add('hidden');
    clearAudioWarning();
    dom.video.pause();
    dom.video.removeAttribute('src');
    dom.video.load();
    closeMediaModal();
    dom.workspaceView.classList.add('hidden');
    dom.lobbyView.classList.remove('hidden');
    refreshLobby();
  }

  dom.backToLobbyBtn.addEventListener('click', leaveRoom);
  dom.logoutBtn.addEventListener('click', leaveRoom);

  // -------------------------------------------------------------------------
  // Socket.IO Real-Time Sync Engine
  // -------------------------------------------------------------------------
  function pingClockOffset() {
    if (!state.socket || !state.socket.connected) return;
    const t0 = Date.now();
    state.socket.emit('sync:ping', { t0, rtt: state.lastRtt }, (reply) => {
      if (!reply || typeof reply.serverNow !== 'number') return;
      const t1 = Date.now();
      const rtt = Math.max(0, t1 - t0);
      state.lastRtt = rtt;
      state.clockOffset = reply.serverNow - (t0 + rtt / 2);
    });
  }

  function connectSocket() {
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }

    const socket = io({
      auth: { token: state.token },
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
    });

    state.socket = socket;

    socket.on('connect', () => pingClockOffset());

    socket.on('connect_error', (err) => {
      if (err && (err.message === 'ROOM_FULL' || err.message === 'UNAUTHORIZED' || err.message === 'ROOM_NOT_FOUND')) {
        showNotice(
          dom.lobbyError,
          err.message === 'ROOM_FULL'
            ? 'Cette salle est déjà complète (2/2).'
            : 'Session expirée ou salle introuvable.'
        );
        socket.disconnect();
        dom.workspaceView.classList.add('hidden');
        dom.lobbyView.classList.remove('hidden');
        refreshLobby();
      }
    });

    socket.on('room:init', (data) => {
      if (typeof data.serverNow === 'number') {
        state.clockOffset = data.serverNow - Date.now();
      }
      state.currentRoom = data.room || state.currentRoom;
      state.users = data.users || [];
      state.library = data.library || [];
      state.driveFolders = data.driveFolders || [];
      if (!state.selectedFolderId && state.driveFolders.length > 0) {
        state.selectedFolderId = state.driveFolders[0].folderId;
      }
      state.storageUsedBytes = data.storageUsedBytes || 0;
      state.maxUploadBytes = data.maxUploadBytes || state.maxUploadBytes;
      state.playback = data.playbackState || state.playback;

      // Room header (red for special room 69!)
      dom.roomTitleHeader.textContent = state.currentRoom?.name || 'Salle';
      dom.roomTitleHeader.classList.toggle('special-red', Boolean(state.currentRoom?.isSpecial));
      dom.roomCodeHeader.textContent = state.currentRoom?.code || '';

      dom.lobbyView.classList.add('hidden');
      dom.workspaceView.classList.remove('hidden');
      applyChatDrawerVisibility();

      renderPresence();
      renderChatHistory(data.chatHistory || []);
      renderLibrary();
      renderDriveFolders();
      updateBufferSyncButton();

      const active = data.activeMedia || null;
      loadMediaSource(active, false, { deferAttach: Boolean(active) });
      if (active) {
        if (state.playback.waitingForAllReady) {
          startFullFilmPreload(active, { isLateJoiner: false });
        } else {
          // Late joiner MUST finish loading their own copy first, then jump straight to live position
          startFullFilmPreload(active, { isLateJoiner: true });
        }
      }
      updateMovieInfoBar();

      pingClockOffset();
    });

    socket.on('room:users', (data) => {
      state.users = data.users || [];
      renderPresence();
      if (!dom.preloadOverlay.classList.contains('hidden')) {
        renderPreloadUsers();
      }
    });

    socket.on('library:update', (data) => {
      state.library = data.library || [];
      if (Array.isArray(data.driveFolders)) {
        state.driveFolders = data.driveFolders;
        if (state.selectedFolderId && !state.driveFolders.some((f) => f.folderId === state.selectedFolderId)) {
          state.selectedFolderId = state.driveFolders[0]?.folderId || null;
        }
      }
      if (typeof data.storageUsedBytes === 'number') state.storageUsedBytes = data.storageUsedBytes;
      if (typeof data.maxUploadBytes === 'number') state.maxUploadBytes = data.maxUploadBytes;
      renderLibrary();
      renderDriveFolders();
    });

    socket.on('media:changed', (data) => {
      if (data.subtitleOnly && data.activeMedia && state.activeMedia && data.activeMedia.id === state.activeMedia.id) {
        state.activeMedia = data.activeMedia;
        attachSubtitleTrack(data.activeMedia, true);
        showSyncToast('Sous-titres mis à jour');
        return;
      }

      loadMediaSource(data.activeMedia || null, true, { deferAttach: Boolean(data.activeMedia) });
      if (data.activeMedia) {
        startFullFilmPreload(data.activeMedia, { isLateJoiner: false });
        if (data.actor) {
          showSyncToast(`${data.actor} a lancé : ${data.activeMedia.title} (chargement pour tous…)`, 3400);
        }
      } else {
        stopPreloadMonitor();
        cleanupCurrentDownloadAndBlob();
        dom.preloadOverlay.classList.add('hidden');
      }
      updateMovieInfoBar();
    });

    socket.on('playback:state', (data) => {
      if (!data || !data.playbackState) return;
      state.playback = data.playbackState;
      updateBufferSyncButton();
      updateMovieInfoBar();

      const actor = data.actor || 'Partenaire';
      const actionType = data.actionType;

      // If this client is still downloading the film (late joiner or initial load),
      // do NOT interrupt its download — it will jump straight to live position upon reaching 100%.
      if (state.isDownloadingFull && actionType !== 'allReadyStart') {
        if (actionType === 'play' || actionType === 'pause' || actionType === 'seek') {
          updatePreloadHeaderCopy();
        }
        return;
      }

      if (actionType === 'allReadyStart') {
        stopPreloadMonitor();
        dom.preloadOverlay.classList.add('hidden');
        showSyncToast('Tout le monde est prêt — lecture lancée !', 3000);
      } else if (state.playback.waitingForAllReady && state.activeMedia) {
        if (!state.isDownloadingFull && state.downloadedMediaId !== state.activeMedia.id) {
          startFullFilmPreload(state.activeMedia, { isLateJoiner: false });
        }
        return;
      } else if (!state.preloadIsLateJoiner) {
        stopPreloadMonitor();
        dom.preloadOverlay.classList.add('hidden');
      }

      if (actionType === 'bufferingPause') {
        showSyncToast(`Pause auto : ${actor} charge la vidéo`, 3200);
      } else if (actor !== state.userName && actor !== 'Salle') {
        if (actionType === 'play') showSyncToast(`${actor} a repris la lecture`);
        else if (actionType === 'pause') showSyncToast(`${actor} a mis en pause`);
        else if (actionType === 'seek') showSyncToast(`${actor} : ${formatTime(data.playbackState.position)}`);
        else if (actionType === 'rate') showSyncToast(`${actor} : vitesse ${data.playbackState.playbackRate}x`);
      }

      if (actionType === 'toggleBufferSync') {
        showSyncToast(data.playbackState.autoPauseOnBuffer ? 'Auto-pause activé' : 'Auto-pause désactivé');
        return;
      }

      applyRemoteState(data.playbackState, data.serverNow, {
        forceSeek: actionType === 'seek' || actionType === 'mediaChanged' || actionType === 'allReadyStart',
      });
    });

    socket.on('chat:message', (msg) => {
      appendChatMessage(msg);
      if (!state.chatOpen && msg.type === 'user' && msg.clientId !== state.clientId) {
        state.unreadCount += 1;
        updateChatBadge();
      }
    });
  }

  setInterval(() => pingClockOffset(), 30000);

  setInterval(() => {
    if (!state.activeMedia || state.isScrubbing || state.isApplyingRemote) return;
    if (!state.playback.isPlaying || dom.video.readyState < 2) {
      updateSyncIndicator(false);
      return;
    }

    const expected = getExpectedPosition(state.playback);
    const current = dom.video.currentTime || 0;
    const drift = Math.abs(expected - current);

    if (drift > 0.75) {
      updateSyncIndicator(true);
      setRemoteGuard(500);
      try {
        if (Number.isFinite(dom.video.duration) && expected <= dom.video.duration) {
          dom.video.currentTime = expected;
        } else if (!Number.isFinite(dom.video.duration)) {
          dom.video.currentTime = expected;
        }
      } catch {
        // ignore
      }
      setTimeout(() => updateSyncIndicator(false), 700);
    } else {
      updateSyncIndicator(false);
    }
  }, 2000);

  setInterval(() => {
    if (!dom.unlockOverlay.classList.contains('hidden') && state.activeMedia && state.playback.isPlaying) {
      const livePos = getExpectedPosition(state.playback);
      dom.unlockText.textContent = `Appuyer ici pour lancer avec le son (${formatTime(livePos)})`;
    }
    if (state.preloadIsLateJoiner && !dom.preloadOverlay.classList.contains('hidden')) {
      updatePreloadHeaderCopy();
    }
    updateMovieInfoBar();
  }, 1000);

  // -------------------------------------------------------------------------
  // Audio Unlock & Diagnostics (ensures sound works across PC / iPad / iPhone)
  // -------------------------------------------------------------------------
  function unlockAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        if (!state.audioCtx) state.audioCtx = new AudioCtx();
        if (state.audioCtx.state === 'suspended') {
          state.audioCtx.resume().catch(() => {});
        }
      }
    } catch {
      // ignore
    }

    if (!state.userMuted) {
      dom.video.muted = false;
      if (dom.video.volume === 0) {
        dom.video.volume = 1;
        dom.volumeSlider.value = '1';
      }
      dom.muteBtn.textContent = 'Son';
    }

    state.audioUnlocked = true;
    if (dom.unlockAudioBtn) dom.unlockAudioBtn.classList.add('hidden');
    if (dom.audioUnlockedBadge) dom.audioUnlockedBadge.classList.remove('hidden');
  }

  function clearAudioWarning() {
    if (state.audioCheckTimer) {
      clearTimeout(state.audioCheckTimer);
      state.audioCheckTimer = null;
    }
    if (dom.audioWarningBadge) {
      dom.audioWarningBadge.textContent = '';
      dom.audioWarningBadge.classList.add('hidden');
    }
  }

  function scheduleAudioTrackCheck() {
    clearAudioWarning();
    state.audioCheckTimer = setTimeout(() => {
      if (!state.activeMedia || dom.video.paused || dom.video.muted || dom.video.volume === 0) return;
      const noWebkitAudio = typeof dom.video.webkitAudioDecodedByteCount === 'number'
        && dom.video.currentTime > 1.5
        && dom.video.webkitAudioDecodedByteCount === 0;
      const noMozAudio = dom.video.mozHasAudio === false;
      const noAudioTracks = Boolean(dom.video.audioTracks && dom.video.audioTracks.length === 0);

      if (noWebkitAudio || noMozAudio || noAudioTracks) {
        dom.audioWarningBadge.textContent = 'Audio incompatible (utilisez un MP4 avec piste AAC)';
        dom.audioWarningBadge.classList.remove('hidden');
      }
    }, 2800);
  }

  // -------------------------------------------------------------------------
  // Full-Film Preload into Local Blob + Late-Joiner Catch-Up Engine
  // -------------------------------------------------------------------------
  function cleanupCurrentDownloadAndBlob() {
    if (state.downloadAbortController) {
      try { state.downloadAbortController.abort(); } catch { /* ignore */ }
      state.downloadAbortController = null;
    }
    state.isDownloadingFull = false;
    state.downloadedMediaId = null;
    if (state.blobUrl) {
      try { URL.revokeObjectURL(state.blobUrl); } catch { /* ignore */ }
      state.blobUrl = null;
    }
  }

  function updatePreloadHeaderCopy() {
    if (state.preloadIsLateJoiner) {
      const livePos = getExpectedPosition(state.playback);
      dom.preloadTitle.textContent = 'Chargement du film avant de rejoindre la salle…';
      dom.preloadSub.textContent = state.playback.isPlaying
        ? `Les autres sont actuellement à ${formatTime(livePos)}. Dès que votre chargement atteint 100%, vous les rejoindrez automatiquement à ce point.`
        : `La salle est en pause à ${formatTime(livePos)}. Dès que votre chargement atteint 100%, vous serez placé au même endroit.`;
      dom.forceStartBtn.classList.add('hidden');
    } else {
      dom.preloadTitle.textContent = 'Chargement du film pour tout le monde…';
      dom.preloadSub.textContent = 'Tout le monde charge le film avant de commencer. La lecture démarre ensuite ensemble sur Pause / Lecture.';
      dom.forceStartBtn.classList.remove('hidden');
    }
  }

  function renderPreloadUsers() {
    if (!dom.preloadUsersList) return;
    dom.preloadUsersList.innerHTML = '';
    const activeId = state.activeMedia?.id || state.playback?.mediaId;
    const connected = state.users.filter((u) => u.connected);

    for (const u of connected) {
      const sameMedia = u.readyMediaId === activeId;
      const ready = Boolean(sameMedia && u.isReady);
      const pct = ready ? 100 : (sameMedia ? Math.min(99, Math.max(0, Number(u.preloadPct) || 0)) : 0);
      const loaded = sameMedia ? Number(u.loadedBytes) || 0 : 0;
      const total = sameMedia ? Number(u.totalBytes) || 0 : 0;

      const row = document.createElement('div');
      row.className = 'preload-user-row';

      const meta = document.createElement('div');
      meta.className = 'preload-user-meta';

      const nameEl = document.createElement('span');
      nameEl.textContent = u.name;

      const statusEl = document.createElement('span');
      statusEl.className = 'preload-user-status mono' + (ready ? ' ready' : '');
      if (ready) {
        statusEl.textContent = '100% — Prêt';
      } else if (total > 0) {
        statusEl.textContent = `${pct}% (${formatBytes(loaded)} / ${formatBytes(total)})`;
      } else {
        statusEl.textContent = `${pct}%`;
      }

      meta.appendChild(nameEl);
      meta.appendChild(statusEl);

      const bar = document.createElement('div');
      bar.className = 'preload-bar';

      const fill = document.createElement('div');
      fill.className = 'preload-fill' + (ready ? ' ready' : '');
      fill.style.width = `${pct}%`;

      bar.appendChild(fill);
      row.appendChild(meta);
      row.appendChild(bar);
      dom.preloadUsersList.appendChild(row);
    }
  }

  function stopPreloadMonitor() {
    if (state.preloadTimer) {
      clearInterval(state.preloadTimer);
      state.preloadTimer = null;
    }
    state.preloadMediaId = null;
    state.preloadIsLateJoiner = false;
    state.preloadSentKey = '';
    state.preloadReadySent = false;
    if (dom.preloadSelfStats) dom.preloadSelfStats.classList.add('hidden');
  }

  function emitPreloadProgress(mediaId, percent, loadedBytes, totalBytes, ready) {
    if (!state.socket || !state.socket.connected) return;
    state.socket.emit('player:preload', {
      mediaId,
      percent: ready ? 100 : Math.max(0, Math.min(99, Math.round(percent))),
      loadedBytes: Math.max(0, Math.round(loadedBytes || 0)),
      totalBytes: Math.max(0, Math.round(totalBytes || 0)),
      ready: Boolean(ready),
    });
  }

  function finalizeLoadedMedia(media, isLateJoiner, loadedBytes, totalBytes) {
    state.isDownloadingFull = false;
    state.downloadedMediaId = media.id;
    state.preloadReadySent = true;
    dom.preloadSelfStats.textContent = totalBytes > 0
      ? `Téléchargement terminé : ${formatBytes(loadedBytes)} / ${formatBytes(totalBytes)}`
      : 'Vidéo prête en mémoire locale';
    dom.preloadSelfStats.classList.remove('hidden');

    if (!state.userMuted) {
      dom.video.muted = false;
      if (dom.video.volume === 0) dom.video.volume = 1;
    }

    emitPreloadProgress(media.id, 100, loadedBytes, totalBytes || loadedBytes, true);
    renderPreloadUsers();

    // Late joiner (or room already playing/paused past initial barrier): jump directly to everyone's live point
    if (isLateJoiner || !state.playback.waitingForAllReady) {
      stopPreloadMonitor();
      dom.preloadOverlay.classList.add('hidden');
      const livePos = getExpectedPosition(state.playback);
      applyRemoteState(state.playback, Date.now() + state.clockOffset, { forceSeek: true });
      showSyncToast(`Film chargé — synchronisé à ${formatTime(livePos)}`, 3200);
    }
  }

  function fallbackToDirectStreaming(media, isLateJoiner) {
    const streamUrl = appendTokenToUrl(media.streamUrl);
    dom.preloadSelfStats.textContent = 'Fichier volumineux — passage en préchargement direct…';
    dom.preloadSelfStats.classList.remove('hidden');

    setRemoteGuard(600);
    dom.video.pause();
    dom.video.setAttribute('src', streamUrl);
    dom.video.load();
    attachSubtitleTrack(media, false);

    let lastPct = 0;
    let lastEmit = 0;
    const stallStart = Date.now();
    if (state.preloadTimer) clearInterval(state.preloadTimer);
    state.preloadTimer = setInterval(() => {
      if (!state.activeMedia || state.activeMedia.id !== media.id) {
        stopPreloadMonitor();
        return;
      }
      const dur = Number.isFinite(dom.video.duration) && dom.video.duration > 0 ? dom.video.duration : 0;
      const buf = dom.video.buffered;
      const endSec = (buf && buf.length > 0) ? buf.end(buf.length - 1) : 0;
      const pct = dur > 0 ? Math.min(99, Math.round((endSec / dur) * 100)) : Math.min(95, lastPct + 10);
      lastPct = Math.max(lastPct, pct);

      const now = Date.now();
      if (now - lastEmit > 400) {
        lastEmit = now;
        emitPreloadProgress(media.id, lastPct, 0, 0, false);
        renderPreloadUsers();
      }

      const ready = dom.video.readyState >= 4 || (dom.video.readyState >= 3 && now - stallStart > 4000) || (dur > 0 && endSec >= dur - 1);
      if (ready) {
        clearInterval(state.preloadTimer);
        state.preloadTimer = null;
        finalizeLoadedMedia(media, isLateJoiner, 0, 0);
      }
    }, 450);
  }

  async function startFullFilmPreload(media, { isLateJoiner = false } = {}) {
    if (!media || !media.id) return;
    if (state.isDownloadingFull && state.preloadMediaId === media.id) return;

    cleanupCurrentDownloadAndBlob();
    stopPreloadMonitor();

    state.preloadMediaId = media.id;
    state.preloadIsLateJoiner = Boolean(isLateJoiner);
    state.isDownloadingFull = true;

    const ac = new AbortController();
    state.downloadAbortController = ac;

    setRemoteGuard(600);
    dom.video.pause();
    dom.unlockOverlay.classList.add('hidden');
    clearAudioWarning();
    updatePreloadHeaderCopy();
    dom.preloadSelfStats.textContent = 'Connexion au flux vidéo…';
    dom.preloadSelfStats.classList.remove('hidden');
    dom.preloadOverlay.classList.remove('hidden');

    emitPreloadProgress(media.id, 0, 0, Number(media.size) || 0, false);
    renderPreloadUsers();

    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    const MAX_BLOB_BYTES = isMobile ? 700 * 1024 * 1024 : 1500 * 1024 * 1024;
    const knownSize = Number(media.size) || 0;

    if (knownSize > MAX_BLOB_BYTES) {
      fallbackToDirectStreaming(media, isLateJoiner);
      return;
    }

    const streamUrl = appendTokenToUrl(media.streamUrl);
    const startedAt = Date.now();

    try {
      const resp = await fetch(streamUrl, { signal: ac.signal });
      if (!resp.ok || !resp.body) {
        fallbackToDirectStreaming(media, isLateJoiner);
        return;
      }

      const contentLengthHeader = Number(resp.headers.get('content-length') || 0);
      const totalBytes = contentLengthHeader || knownSize || 0;
      if (totalBytes > MAX_BLOB_BYTES) {
        ac.abort();
        fallbackToDirectStreaming(media, isLateJoiner);
        return;
      }

      const rawType = (resp.headers.get('content-type') || '').split(';')[0].trim();
      const mimeType = (!rawType || rawType === 'application/octet-stream')
        ? (media.mimeType || 'video/mp4')
        : rawType;

      const reader = resp.body.getReader();
      let chunks = [];
      let loadedBytes = 0;
      let lastEmitAt = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loadedBytes += value.byteLength;
          if (loadedBytes > MAX_BLOB_BYTES) {
            chunks = null;
            ac.abort();
            fallbackToDirectStreaming(media, isLateJoiner);
            return;
          }

          const now = Date.now();
          if (now - lastEmitAt >= 320) {
            lastEmitAt = now;
            const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
            const speedBps = loadedBytes / elapsedSec;
            const pct = totalBytes > 0 ? Math.min(99, Math.round((loadedBytes / totalBytes) * 100)) : 50;
            const etaSec = totalBytes > 0 && speedBps > 0 ? Math.max(0, totalBytes - loadedBytes) / speedBps : 0;

            dom.preloadSelfStats.textContent = totalBytes > 0
              ? `${formatBytes(loadedBytes)} / ${formatBytes(totalBytes)} · ${formatBytes(speedBps)}/s · ETA ${formatEta(etaSec)}`
              : `${formatBytes(loadedBytes)} reçus · ${formatBytes(speedBps)}/s`;
            emitPreloadProgress(media.id, pct, loadedBytes, totalBytes, false);
            renderPreloadUsers();
          }
        }
      }

      if (ac.signal.aborted || !state.activeMedia || state.activeMedia.id !== media.id) {
        chunks = null;
        return;
      }

      const blob = new Blob(chunks, { type: mimeType });
      chunks = null;
      state.blobUrl = URL.createObjectURL(blob);

      setRemoteGuard(700);
      dom.video.pause();
      dom.video.setAttribute('src', state.blobUrl);
      dom.video.load();
      attachSubtitleTrack(media, false);

      await new Promise((resolve) => {
        if (dom.video.readyState >= 1) return resolve();
        const done = () => {
          dom.video.removeEventListener('loadedmetadata', done);
          dom.video.removeEventListener('canplay', done);
          dom.video.removeEventListener('error', done);
          resolve();
        };
        dom.video.addEventListener('loadedmetadata', done, { once: true });
        dom.video.addEventListener('canplay', done, { once: true });
        dom.video.addEventListener('error', done, { once: true });
        setTimeout(done, 4000);
      });

      finalizeLoadedMedia(media, isLateJoiner, loadedBytes, totalBytes || loadedBytes);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.warn('Full-film fetch failed, falling back to direct stream:', err);
      fallbackToDirectStreaming(media, isLateJoiner);
    }
  }

  dom.unlockAudioBtn.addEventListener('click', () => {
    unlockAudio();
    showSyncToast('Son activé', 1800);
  });

  function updateMovieInfoBar() {
    if (!dom.stageMovieTitle) return;
    const media = state.activeMedia;
    if (!media) {
      dom.stageMovieTitle.textContent = 'Aucune vidéo chargée';
      dom.stageMovieSource.classList.add('hidden');
      dom.stageMovieStatus.textContent = '';
      dom.quickPlaylistSelect.classList.add('hidden');
      return;
    }

    dom.stageMovieTitle.textContent = media.title;
    dom.stageMovieSource.textContent = media.type === 'drive' ? 'DRIVE' : media.type === 'local' ? 'MP4' : 'URL';
    dom.stageMovieSource.classList.remove('hidden');

    if (state.playback.waitingForAllReady) {
      dom.stageMovieStatus.textContent = 'Chargement du film…';
    } else if (state.isDownloadingFull) {
      dom.stageMovieStatus.textContent = 'Chargement avant synchronisation…';
    } else {
      const pos = dom.video.readyState >= 1 ? (dom.video.currentTime || 0) : getExpectedPosition(state.playback);
      dom.stageMovieStatus.textContent = state.playback.isPlaying
        ? `En lecture · ${formatTime(pos)}`
        : `En pause · ${formatTime(pos)}`;
    }

    if (state.library.length > 1) {
      dom.quickPlaylistSelect.classList.remove('hidden');
      const currentValue = media.id;
      const existingOpts = Array.from(dom.quickPlaylistSelect.options).map((o) => `${o.value}:${o.textContent}`).join('|');
      const nextOpts = state.library.map((m) => `${m.id}:${m.title}`).join('|');
      if (existingOpts !== nextOpts) {
        dom.quickPlaylistSelect.innerHTML = '';
        for (const m of state.library) {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.title;
          dom.quickPlaylistSelect.appendChild(opt);
        }
      }
      dom.quickPlaylistSelect.value = currentValue;
    } else {
      dom.quickPlaylistSelect.classList.add('hidden');
    }
  }

  dom.forceStartBtn.addEventListener('click', () => {
    emitPlaybackAction('forceStart', { position: 0 });
  });

  dom.openMediaBarBtn.addEventListener('click', () => openMediaModal());

  dom.quickPlaylistSelect.addEventListener('change', async () => {
    const id = dom.quickPlaylistSelect.value;
    if (!id || (state.activeMedia && state.activeMedia.id === id)) return;
    await fetch(`/api/media/${encodeURIComponent(id)}/select`, {
      method: 'POST',
      headers: authHeaders(),
    });
  });

  // -------------------------------------------------------------------------
  // Video Playback & Sync Controls
  // -------------------------------------------------------------------------
  function clearSubtitleTracks() {
    dom.video.querySelectorAll('track').forEach((t) => t.remove());
  }

  function attachSubtitleTrack(media, autoEnable = false) {
    clearSubtitleTracks();
    if (!media || !media.hasSubtitle) {
      dom.ccBtn.classList.add('hidden');
      dom.ccBtn.classList.remove('active');
      state.subtitlesEnabled = false;
      return;
    }

    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = media.subtitleLabel || 'Français';
    track.srclang = 'fr';
    track.src = appendTokenToUrl(`/api/subtitles/${encodeURIComponent(media.id)}`);
    if (autoEnable || state.subtitlesEnabled) {
      track.default = true;
      state.subtitlesEnabled = true;
    }
    dom.video.appendChild(track);
    dom.ccBtn.classList.remove('hidden');
    dom.ccBtn.classList.toggle('active', state.subtitlesEnabled);

    setTimeout(() => {
      if (dom.video.textTracks && dom.video.textTracks[0]) {
        dom.video.textTracks[0].mode = state.subtitlesEnabled ? 'showing' : 'hidden';
      }
    }, 150);
  }

  function loadMediaSource(media, resetTime, { deferAttach = false } = {}) {
    state.activeMedia = media;
    dom.unlockOverlay.classList.add('hidden');
    clearAudioWarning();

    if (!media) {
      cleanupCurrentDownloadAndBlob();
      dom.currentMovieTitle.textContent = 'Aucune vidéo chargée';
      dom.emptyState.classList.remove('hidden');
      clearSubtitleTracks();
      dom.ccBtn.classList.add('hidden');
      setRemoteGuard(500);
      dom.video.pause();
      dom.video.removeAttribute('src');
      dom.video.load();
      renderLibrary();
      updatePlayPauseUi();
      updateMovieInfoBar();
      return;
    }

    dom.currentMovieTitle.textContent = media.title;
    dom.emptyState.classList.add('hidden');

    if (!deferAttach) {
      const newSrc = appendTokenToUrl(media.streamUrl);
      if (dom.video.getAttribute('src') !== newSrc) {
        setRemoteGuard(700);
        dom.video.pause();
        dom.video.setAttribute('src', newSrc);
        dom.video.load();
        if (resetTime) dom.video.currentTime = 0;
      }
    }

    attachSubtitleTrack(media, false);
    renderLibrary();
    updatePlayPauseUi();
    updateMovieInfoBar();
  }

  function applyRemoteState(playback, serverNow, { forceSeek = false, silent = false } = {}) {
    if (typeof serverNow === 'number') state.clockOffset = serverNow - Date.now();
    if (!state.activeMedia) return;

    const targetRate = Number(playback.playbackRate) || 1;
    const expectedPos = getExpectedPosition(playback);

    setRemoteGuard(750);

    if (Math.abs((dom.video.playbackRate || 1) - targetRate) > 0.01) {
      dom.video.playbackRate = targetRate;
      dom.speedSelect.value = String(targetRate);
    }

    if (dom.video.readyState >= 1) {
      const diff = Math.abs(expectedPos - (dom.video.currentTime || 0));
      if (forceSeek || diff > 0.6) {
        try {
          dom.video.currentTime = Number.isFinite(dom.video.duration)
            ? Math.min(Math.max(0, expectedPos), dom.video.duration)
            : Math.max(0, expectedPos);
        } catch {
          // ignore
        }
      }
    } else {
      state.pendingSeekPosition = expectedPos;
    }

    if (playback.isPlaying) {
      if (!state.userMuted) {
        dom.video.muted = false;
        if (dom.video.volume === 0) {
          dom.video.volume = 1;
          dom.volumeSlider.value = '1';
        }
        dom.muteBtn.textContent = 'Son';
      }
      const p = dom.video.play();
      if (p && typeof p.catch === 'function') {
        p.then(() => {
          dom.unlockOverlay.classList.add('hidden');
          updatePlayPauseUi();
          scheduleAudioTrackCheck();
        }).catch((err) => {
          if (err && err.name === 'NotAllowedError') {
            const livePos = getExpectedPosition(playback);
            dom.unlockText.textContent = `Appuyer ici pour lancer avec le son (${formatTime(livePos)})`;
            dom.unlockOverlay.classList.remove('hidden');
          } else if (!silent) {
            console.warn('video.play() error:', err);
          }
        });
      }
    } else {
      dom.video.pause();
      dom.unlockOverlay.classList.add('hidden');
      updatePlayPauseUi();
    }
  }

  function emitPlaybackAction(type, extra = {}) {
    if (!state.socket || !state.socket.connected || !state.activeMedia) return;
    state.socket.emit('playback:action', { type, ...extra });
  }

  function updatePlayPauseUi() {
    dom.playPauseBtn.textContent = dom.video.paused ? 'Lecture' : 'Pause';
  }

  function updateBufferSyncButton() {
    dom.bufferSyncBtn.classList.toggle('active', Boolean(state.playback.autoPauseOnBuffer));
  }

  function togglePlayPause() {
    if (!state.activeMedia) return;
    unlockAudio();
    showControlsTemporarily();
    if (dom.video.paused) {
      const p = dom.video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } else {
      dom.video.pause();
    }
  }

  function seekRelative(deltaSec) {
    if (!state.activeMedia) return;
    const duration = Number.isFinite(dom.video.duration) ? dom.video.duration : Infinity;
    dom.video.currentTime = Math.min(Math.max(0, (dom.video.currentTime || 0) + deltaSec), duration);
    showControlsTemporarily();
  }

  function toggleFullscreen() {
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      return;
    }

    if (dom.playerContainer.requestFullscreen) {
      dom.playerContainer.requestFullscreen().catch(() => {
        if (dom.video.webkitEnterFullscreen) dom.video.webkitEnterFullscreen();
      });
    } else if (dom.playerContainer.webkitRequestFullscreen) {
      dom.playerContainer.webkitRequestFullscreen();
    } else if (dom.video.webkitEnterFullscreen) {
      dom.video.webkitEnterFullscreen();
    }
  }

  function showControlsTemporarily() {
    dom.playerContainer.classList.remove('controls-hidden');
    if (state.controlsHideTimer) clearTimeout(state.controlsHideTimer);
    if (!dom.video.paused) {
      state.controlsHideTimer = setTimeout(() => {
        dom.playerContainer.classList.add('controls-hidden');
      }, 3200);
    }
  }

  dom.video.addEventListener('loadedmetadata', () => {
    if (state.pendingLiveSync && state.activeMedia && !state.playback.waitingForAllReady) {
      state.pendingLiveSync = false;
      applyRemoteState(state.playback, Date.now() + state.clockOffset, { forceSeek: true, silent: true });
    } else if (state.pendingSeekPosition !== null) {
      setRemoteGuard(500);
      try {
        dom.video.currentTime = Math.min(
          Math.max(0, state.pendingSeekPosition),
          dom.video.duration || state.pendingSeekPosition
        );
      } catch {
        // ignore
      }
      state.pendingSeekPosition = null;
    }
    updateTimeUi();
  });

  dom.video.addEventListener('play', () => {
    updatePlayPauseUi();
    showControlsTemporarily();
    if (state.isApplyingRemote) return;
    const now = Date.now();
    if (now - state.lastLocalPlayEmit < 150) return;
    state.lastLocalPlayEmit = now;
    emitPlaybackAction('play', { position: dom.video.currentTime || 0 });
  });

  dom.video.addEventListener('pause', () => {
    updatePlayPauseUi();
    dom.playerContainer.classList.remove('controls-hidden');
    if (state.isApplyingRemote || dom.video.ended) return;
    const now = Date.now();
    if (now - state.lastLocalPauseEmit < 150) return;
    state.lastLocalPauseEmit = now;
    emitPlaybackAction('pause', { position: dom.video.currentTime || 0 });
  });

  dom.video.addEventListener('seeked', () => {
    updateTimeUi();
    if (state.isApplyingRemote) return;
    const now = Date.now();
    if (now - state.lastLocalSeekEmit < 180) return;
    state.lastLocalSeekEmit = now;
    emitPlaybackAction('seek', { position: dom.video.currentTime || 0 });
  });

  dom.video.addEventListener('ratechange', () => {
    const rate = dom.video.playbackRate || 1;
    dom.speedSelect.value = String(rate);
    if (state.isApplyingRemote) return;
    emitPlaybackAction('rate', { playbackRate: rate });
  });

  dom.video.addEventListener('waiting', () => {
    dom.bufferingOverlay.classList.remove('hidden');
    if (!state.isBufferingLocal && state.activeMedia && !dom.video.paused) {
      state.isBufferingLocal = true;
      state.socket?.emit('player:buffering', { buffering: true });
    }
  });

  dom.video.addEventListener('playing', () => {
    dom.bufferingOverlay.classList.add('hidden');
    scheduleAudioTrackCheck();
    if (state.isBufferingLocal) {
      state.isBufferingLocal = false;
      state.socket?.emit('player:buffering', { buffering: false });
    }
  });

  dom.video.addEventListener('canplay', () => {
    dom.bufferingOverlay.classList.add('hidden');
    if (state.pendingLiveSync && state.activeMedia && !state.playback.waitingForAllReady) {
      state.pendingLiveSync = false;
      applyRemoteState(state.playback, Date.now() + state.clockOffset, { forceSeek: true, silent: true });
    }
  });

  dom.video.addEventListener('error', () => {
    dom.bufferingOverlay.classList.add('hidden');
    if (state.activeMedia) {
      showSyncToast('Erreur de lecture vidéo. Vérifiez le format MP4 ou le partage Drive.', 4500);
    }
  });

  function updateTimeUi() {
    const current = dom.video.currentTime || 0;
    const duration = Number.isFinite(dom.video.duration) && dom.video.duration > 0 ? dom.video.duration : 0;
    dom.timeDisplay.textContent = `${formatTime(current)} / ${formatTime(duration)}`;

    if (!state.isScrubbing && duration > 0) {
      const pct = (current / duration) * 100;
      dom.playedBar.style.width = `${pct}%`;
      dom.seekSlider.value = String(Math.round(pct * 10));
    }

    if (duration > 0 && dom.video.buffered && dom.video.buffered.length > 0) {
      const bufferedEnd = dom.video.buffered.end(dom.video.buffered.length - 1);
      dom.bufferedBar.style.width = `${Math.min(100, (bufferedEnd / duration) * 100)}%`;
    }
  }

  dom.video.addEventListener('timeupdate', updateTimeUi);
  dom.video.addEventListener('progress', updateTimeUi);

  dom.seekSlider.addEventListener('input', () => {
    state.isScrubbing = true;
    const pct = Number(dom.seekSlider.value) / 1000;
    dom.playedBar.style.width = `${pct * 100}%`;
    const duration = Number.isFinite(dom.video.duration) ? dom.video.duration : 0;
    dom.seekTooltip.textContent = formatTime(pct * duration);
    dom.seekTooltip.style.left = `${pct * 100}%`;
    dom.seekTooltip.classList.remove('hidden');
  });

  dom.seekSlider.addEventListener('change', () => {
    const pct = Number(dom.seekSlider.value) / 1000;
    const duration = Number.isFinite(dom.video.duration) ? dom.video.duration : 0;
    dom.seekTooltip.classList.add('hidden');
    state.isScrubbing = false;
    if (duration > 0) dom.video.currentTime = pct * duration;
  });

  dom.unlockOverlay.addEventListener('click', () => {
    unlockAudio();
    dom.unlockOverlay.classList.add('hidden');
    applyRemoteState(state.playback, Date.now() + state.clockOffset, { forceSeek: true });
  });

  dom.playPauseBtn.addEventListener('click', togglePlayPause);
  dom.back10Btn.addEventListener('click', () => seekRelative(-10));
  dom.fwd10Btn.addEventListener('click', () => seekRelative(10));

  dom.muteBtn.addEventListener('click', () => {
    unlockAudio();
    dom.video.muted = !dom.video.muted;
    state.userMuted = dom.video.muted;
    dom.muteBtn.textContent = dom.video.muted || dom.video.volume === 0 ? 'Muet' : 'Son';
  });

  dom.volumeSlider.addEventListener('input', () => {
    const v = Number(dom.volumeSlider.value);
    dom.video.volume = v;
    dom.video.muted = v === 0;
    state.userMuted = v === 0;
    dom.muteBtn.textContent = v === 0 ? 'Muet' : 'Son';
  });

  dom.speedSelect.addEventListener('change', () => {
    dom.video.playbackRate = Number(dom.speedSelect.value) || 1;
  });

  dom.ccBtn.addEventListener('click', () => {
    state.subtitlesEnabled = !state.subtitlesEnabled;
    dom.ccBtn.classList.toggle('active', state.subtitlesEnabled);
    if (dom.video.textTracks && dom.video.textTracks[0]) {
      dom.video.textTracks[0].mode = state.subtitlesEnabled ? 'showing' : 'hidden';
    }
  });

  dom.bufferSyncBtn.addEventListener('click', () => {
    emitPlaybackAction('toggleBufferSync', { enabled: !state.playback.autoPauseOnBuffer });
  });

  dom.resyncBtn.addEventListener('click', () => {
    pingClockOffset();
    applyRemoteState(state.playback, Date.now() + state.clockOffset, { forceSeek: true });
    showSyncToast('Synchronisé');
  });

  dom.fullscreenBtn.addEventListener('click', toggleFullscreen);

  function handleTapZone(side, zoneEl) {
    const now = Date.now();
    const last = side === 'left' ? state.lastTapLeft : state.lastTapRight;
    if (now - last < 320) {
      seekRelative(side === 'left' ? -10 : 10);
      zoneEl.classList.add('show-ripple');
      setTimeout(() => zoneEl.classList.remove('show-ripple'), 480);
      if (side === 'left') state.lastTapLeft = 0;
      else state.lastTapRight = 0;
    } else {
      if (side === 'left') state.lastTapLeft = now;
      else state.lastTapRight = now;
      showControlsTemporarily();
    }
  }

  dom.tapZoneLeft.addEventListener('click', () => handleTapZone('left', dom.tapZoneLeft));
  dom.tapZoneRight.addEventListener('click', () => handleTapZone('right', dom.tapZoneRight));
  dom.video.addEventListener('click', () => {
    if (window.matchMedia('(pointer: fine)').matches) togglePlayPause();
    else showControlsTemporarily();
  });
  dom.playerContainer.addEventListener('mousemove', showControlsTemporarily);
  dom.playerContainer.addEventListener('touchstart', showControlsTemporarily, { passive: true });

  document.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || !dom.mediaModal.classList.contains('hidden')) {
      return;
    }
    if (dom.workspaceView.classList.contains('hidden')) return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlayPause();
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      seekRelative(-10);
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      seekRelative(10);
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      toggleFullscreen();
    } else if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      dom.muteBtn.click();
    }
  });

  // -------------------------------------------------------------------------
  // Presence & Chat (XSS-safe textContent)
  // -------------------------------------------------------------------------
  function renderPresence() {
    dom.presenceList.innerHTML = '';
    for (const user of state.users) {
      const item = document.createElement('span');
      item.className = 'presence-item';
      if (!user.connected) item.classList.add('offline');
      if (user.buffering) item.classList.add('buffering');

      const sq = document.createElement('span');
      sq.className = 'presence-square';

      const name = document.createElement('span');
      name.textContent = user.name + (user.buffering ? ' (charge)' : '');

      item.appendChild(sq);
      item.appendChild(name);
      dom.presenceList.appendChild(item);
    }
  }

  function applyChatDrawerVisibility() {
    dom.chatDrawer.classList.toggle('open', state.chatOpen);
    if (state.chatOpen) {
      state.unreadCount = 0;
      updateChatBadge();
    }
  }

  function updateChatBadge() {
    if (state.unreadCount > 0) {
      dom.chatUnreadBadge.textContent = String(state.unreadCount);
      dom.chatUnreadBadge.classList.remove('hidden');
    } else {
      dom.chatUnreadBadge.classList.add('hidden');
    }
  }

  function renderChatHistory(list) {
    dom.chatMessages.innerHTML = '';
    for (const msg of list) appendChatMessage(msg);
  }

  function appendChatMessage(msg) {
    if (!msg) return;
    if (msg.type === 'system') {
      const sys = document.createElement('div');
      sys.className = 'chat-system';
      sys.textContent = msg.text;
      dom.chatMessages.appendChild(sys);
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'chat-msg' + (msg.clientId === state.clientId ? ' mine' : '');

      const meta = document.createElement('div');
      meta.className = 'chat-msg-meta';

      const author = document.createElement('span');
      author.textContent = msg.name;

      const time = document.createElement('span');
      time.className = 'chat-msg-time mono';
      const d = new Date(msg.timestamp || Date.now());
      time.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

      meta.appendChild(author);
      meta.appendChild(time);

      const text = document.createElement('div');
      text.className = 'chat-msg-text';
      text.textContent = msg.text;

      wrap.appendChild(meta);
      wrap.appendChild(text);
      dom.chatMessages.appendChild(wrap);
    }
    dom.chatMessages.scrollTop = dom.chatMessages.scrollHeight;
  }

  dom.toggleChatBtn.addEventListener('click', () => {
    state.chatOpen = !state.chatOpen;
    applyChatDrawerVisibility();
  });
  dom.closeChatBtn.addEventListener('click', () => {
    state.chatOpen = false;
    applyChatDrawerVisibility();
  });
  dom.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = dom.chatInput.value.trim();
    if (!text || !state.socket) return;
    state.socket.emit('chat:message', { text });
    dom.chatInput.value = '';
  });

  // -------------------------------------------------------------------------
  // Media Modal (Google Drive Folders / Upload MP4 / Direct URL & Playlist)
  // -------------------------------------------------------------------------
  function openMediaModal(tabName) {
    dom.mediaModal.classList.remove('hidden');
    if (tabName) switchModalTab(tabName);
    renderLibrary();
    renderDriveFolders();
  }

  function closeMediaModal() {
    dom.mediaModal.classList.add('hidden');
  }

  function switchModalTab(tabName) {
    document.querySelectorAll('.tab').forEach((t) => {
      const active = t.getAttribute('data-tab') === tabName;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tabName}`);
    });
  }

  dom.openMediaBtn.addEventListener('click', () => openMediaModal());
  dom.emptyAddBtn.addEventListener('click', () => openMediaModal('drive'));
  dom.closeMediaModalBtn.addEventListener('click', closeMediaModal);
  dom.mediaModal.addEventListener('click', (e) => {
    if (e.target === dom.mediaModal) closeMediaModal();
  });
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => switchModalTab(tab.getAttribute('data-tab')));
  });

  // Google Drive Form (supports folder, multi-links, or single file)
  dom.driveForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideNotice(dom.driveFeedback);
    const input = dom.driveUrlInput.value.trim();
    const title = dom.driveTitleInput.value.trim();
    if (!input) return;

    dom.driveSubmitBtn.disabled = true;
    dom.driveSubmitBtn.textContent = 'Chargement…';

    try {
      const resp = await fetch('/api/source/drive', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ input, title }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        showNotice(dom.driveFeedback, data.message || 'Impossible de charger ce lien Google Drive.');
        return;
      }

      dom.driveUrlInput.value = '';
      dom.driveTitleInput.value = '';

      if (data.kind === 'folder' && data.folder) {
        state.selectedFolderId = data.folder.folderId;
        const count = (data.folder.files || []).length;
        showNotice(
          dom.driveFeedback,
          count > 0
            ? `Dossier chargé (${count} fichier${count > 1 ? 's' : ''}). Choisissez le MP4 ci-dessous.`
            : 'Dossier chargé, mais aucun fichier visible trouvé (vérifiez le partage public).',
          count > 0 ? 'success' : 'warning'
        );
        renderDriveFolders();
      } else if (data.kind === 'multi') {
        const count = (data.items || []).length;
        showNotice(dom.driveFeedback, `${count} fichiers Drive ajoutés à la salle.`, 'success');
        switchModalTab('library');
      } else if (data.warning) {
        showNotice(dom.driveFeedback, data.warning, 'warning');
      } else {
        showNotice(dom.driveFeedback, 'Vidéo Google Drive lancée.', 'success');
        setTimeout(closeMediaModal, 500);
      }
    } catch {
      showNotice(dom.driveFeedback, 'Erreur réseau.');
    } finally {
      dom.driveSubmitBtn.disabled = false;
      dom.driveSubmitBtn.textContent = 'Charger';
    }
  });

  function renderDriveFolders() {
    const folders = state.driveFolders || [];
    if (folders.length === 0) {
      dom.savedFoldersSection.classList.add('hidden');
      dom.folderBrowser.classList.add('hidden');
      return;
    }

    dom.savedFoldersSection.classList.remove('hidden');
    dom.savedFoldersTabs.innerHTML = '';

    let activeFolder = folders.find((f) => f.folderId === state.selectedFolderId) || folders[0];
    state.selectedFolderId = activeFolder.folderId;

    for (const folder of folders) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = folder.folderId === activeFolder.folderId ? 'btn btn-dark btn-xs' : 'btn btn-outline btn-xs';
      btn.textContent = `${folder.title} (${(folder.files || []).length})`;
      btn.addEventListener('click', () => {
        state.selectedFolderId = folder.folderId;
        renderDriveFolders();
      });
      dom.savedFoldersTabs.appendChild(btn);
    }

    dom.folderBrowser.classList.remove('hidden');
    dom.folderBrowserTitle.textContent = activeFolder.title;

    const onlyVideo = dom.filterVideoOnly.checked;
    const allFiles = Array.isArray(activeFolder.files) ? activeFolder.files : [];
    const shown = onlyVideo ? allFiles.filter((f) => f.isVideo) : allFiles;
    dom.folderBrowserCount.textContent = ` (${shown.length} / ${allFiles.length})`;

    dom.folderFilesList.innerHTML = '';
    if (shown.length === 0) {
      const empty = document.createElement('div');
      empty.style.padding = '12px';
      empty.className = 'muted-text';
      empty.textContent = onlyVideo
        ? 'Aucun fichier .mp4/.mkv/.webm détecté. Décochez « MP4 / vidéos uniquement » pour voir tous les fichiers.'
        : 'Aucun fichier dans ce dossier.';
      dom.folderFilesList.appendChild(empty);
      return;
    }

    for (const file of shown) {
      const row = document.createElement('div');
      row.className = 'folder-file-row';

      const nameWrap = document.createElement('div');
      nameWrap.className = 'folder-file-name';

      const extMatch = (file.name || '').match(/\.([a-z0-9]{2,5})$/i);
      if (extMatch) {
        const tag = document.createElement('span');
        tag.className = 'file-ext-tag mono';
        tag.textContent = extMatch[1].toUpperCase();
        nameWrap.appendChild(tag);
      }
      const txt = document.createTextNode(file.name);
      nameWrap.appendChild(txt);

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'btn btn-dark btn-xs';
      pickBtn.textContent = 'Lire ce MP4';
      pickBtn.addEventListener('click', async () => {
        pickBtn.disabled = true;
        pickBtn.textContent = 'Lancement…';
        try {
          const resp = await fetch('/api/source/drive/pick', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ driveId: file.id, title: file.name, autoSelect: true }),
          });
          if (resp.ok) {
            closeMediaModal();
          } else {
            const d = await resp.json().catch(() => ({}));
            showNotice(dom.driveFeedback, d.message || 'Erreur lors du lancement.');
          }
        } catch {
          showNotice(dom.driveFeedback, 'Erreur réseau.');
        } finally {
          pickBtn.disabled = false;
          pickBtn.textContent = 'Lire ce MP4';
        }
      });

      row.appendChild(nameWrap);
      row.appendChild(pickBtn);
      dom.folderFilesList.appendChild(row);
    }
  }

  dom.filterVideoOnly.addEventListener('change', renderDriveFolders);

  dom.addAllFolderBtn.addEventListener('click', async () => {
    const folder = (state.driveFolders || []).find((f) => f.folderId === state.selectedFolderId);
    if (!folder) return;
    const onlyVideo = dom.filterVideoOnly.checked;
    const files = (folder.files || []).filter((f) => (!onlyVideo || f.isVideo));
    if (files.length === 0) return;

    try {
      const resp = await fetch('/api/source/drive/add-all', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ files, selectFirst: !state.activeMedia }),
      });
      const d = await resp.json().catch(() => ({}));
      if (resp.ok) {
        showNotice(dom.driveFeedback, `${d.addedCount} fichier(s) ajouté(s) à la playlist.`, 'success');
      }
    } catch {
      showNotice(dom.driveFeedback, 'Erreur réseau.');
    }
  });

  dom.removeFolderBtn.addEventListener('click', async () => {
    if (!state.selectedFolderId) return;
    await fetch(`/api/source/drive/folder/${encodeURIComponent(state.selectedFolderId)}`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
  });

  // Direct URL Form
  dom.directUrlForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideNotice(dom.directFeedback);
    const url = dom.directUrlInput.value.trim();
    const title = dom.directTitleInput.value.trim();
    const proxy = Boolean(dom.directProxyCheck.checked);
    if (!url) return;

    try {
      const resp = await fetch('/api/source/url', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url, title, proxy }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        showNotice(dom.directFeedback, data.message || 'Lien vidéo invalide.');
        return;
      }
      dom.directUrlInput.value = '';
      dom.directTitleInput.value = '';
      dom.directProxyCheck.checked = false;
      showNotice(dom.directFeedback, 'Lien ajouté et lancé.', 'success');
      setTimeout(closeMediaModal, 450);
    } catch {
      showNotice(dom.directFeedback, 'Erreur réseau.');
    }
  });

  // Sequential Multi-file XHR Upload
  function enqueueFilesUpload(fileList) {
    const arr = Array.from(fileList || []).filter(Boolean);
    if (arr.length === 0) return;
    state.uploadQueue.push(...arr);
    if (!state.uploadXhr) processNextUpload();
  }

  function processNextUpload() {
    if (state.uploadQueue.length === 0) return;
    const file = state.uploadQueue.shift();
    const isSingle = state.uploadQueue.length === 0;
    hideNotice(dom.uploadFeedback);

    const formData = new FormData();
    const customTitle = dom.uploadTitleInput.value.trim();
    if (customTitle && isSingle) formData.append('title', customTitle);
    formData.append('autoSelect', isSingle ? 'true' : 'false');
    formData.append('video', file);

    const xhr = new XMLHttpRequest();
    state.uploadXhr = xhr;
    const startTime = Date.now();

    dom.uploadProgressWrap.classList.remove('hidden');
    dom.uploadFileName.textContent = state.uploadQueue.length > 0
      ? `${file.name} (${state.uploadQueue.length} en attente)`
      : file.name;
    dom.uploadPercent.textContent = '0%';
    dom.uploadProgressBar.style.width = '0%';
    dom.uploadBytes.textContent = `0 / ${formatBytes(file.size)}`;
    dom.uploadSpeed.textContent = '0 Mo/s';
    dom.uploadEta.textContent = 'ETA --:--';

    xhr.upload.addEventListener('progress', (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.min(100, (e.loaded / e.total) * 100);
      const elapsedSec = Math.max(0.2, (Date.now() - startTime) / 1000);
      const speedBps = e.loaded / elapsedSec;
      const etaSec = speedBps > 0 ? Math.max(0, e.total - e.loaded) / speedBps : 0;

      dom.uploadPercent.textContent = `${pct.toFixed(1)}%`;
      dom.uploadProgressBar.style.width = `${pct}%`;
      dom.uploadBytes.textContent = `${formatBytes(e.loaded)} / ${formatBytes(e.total)}`;
      dom.uploadSpeed.textContent = `${formatBytes(speedBps)}/s`;
      dom.uploadEta.textContent = `ETA ${formatEta(etaSec)}`;
    });

    xhr.addEventListener('load', () => {
      state.uploadXhr = null;
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch { /* ignore */ }

      if (xhr.status >= 200 && xhr.status < 300) {
        if (state.uploadQueue.length > 0) {
          processNextUpload();
        } else {
          dom.uploadTitleInput.value = '';
          dom.uploadProgressBar.style.width = '100%';
          dom.uploadPercent.textContent = '100%';
          showNotice(dom.uploadFeedback, 'Envoi terminé.', 'success');
          setTimeout(() => {
            dom.uploadProgressWrap.classList.add('hidden');
            closeMediaModal();
          }, 600);
        }
      } else {
        state.uploadQueue = [];
        showNotice(dom.uploadFeedback, data.message || `Erreur d'envoi (HTTP ${xhr.status}).`);
      }
    });

    xhr.addEventListener('error', () => {
      state.uploadXhr = null;
      state.uploadQueue = [];
      showNotice(dom.uploadFeedback, 'Erreur réseau pendant l’envoi.');
    });

    xhr.addEventListener('abort', () => {
      state.uploadXhr = null;
      state.uploadQueue = [];
      dom.uploadProgressWrap.classList.add('hidden');
      showNotice(dom.uploadFeedback, 'Envoi annulé.', 'warning');
    });

    xhr.open('POST', '/api/upload');
    if (state.token) xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
    xhr.send(formData);
  }

  dom.pickFileBtn.addEventListener('click', () => dom.fileInput.click());
  dom.fileInput.addEventListener('change', () => {
    enqueueFilesUpload(dom.fileInput.files);
    dom.fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    dom.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dom.dropZone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dom.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dom.dropZone.classList.remove('dragover');
    });
  });
  dom.dropZone.addEventListener('drop', (e) => {
    enqueueFilesUpload(e.dataTransfer?.files);
  });
  dom.cancelUploadBtn.addEventListener('click', () => {
    if (state.uploadXhr) state.uploadXhr.abort();
  });

  // Subtitles
  dom.subtitleFileInput.addEventListener('change', async () => {
    const file = dom.subtitleFileInput.files?.[0];
    const mediaId = state.subtitleTargetMediaId;
    dom.subtitleFileInput.value = '';
    if (!file || !mediaId) return;

    const formData = new FormData();
    formData.append('label', 'Français');
    formData.append('subtitle', file);

    try {
      const resp = await fetch(`/api/subtitles/${encodeURIComponent(mediaId)}`, {
        method: 'POST',
        headers: authHeaders(),
        body: formData,
      });
      if (!resp.ok) {
        const d = await resp.json().catch(() => ({}));
        showSyncToast(d.message || 'Erreur sous-titres.', 3500);
        return;
      }
      showSyncToast('Sous-titres ajoutés');
    } catch {
      showSyncToast('Erreur réseau (sous-titres).');
    }
  });

  // Playlist rendering
  function renderLibrary() {
    const used = state.storageUsedBytes || 0;
    const max = state.maxUploadBytes || 20 * 1024 * 1024 * 1024;
    dom.storageText.textContent = `${formatBytes(used)} / ${formatBytes(max)}`;
    dom.storageBar.style.width = `${Math.min(100, (used / max) * 100)}%`;

    dom.libraryList.innerHTML = '';
    if (!state.library.length) {
      const empty = document.createElement('p');
      empty.className = 'library-empty';
      empty.textContent = 'Aucune vidéo dans la playlist de cette salle.';
      dom.libraryList.appendChild(empty);
      return;
    }

    const activeId = state.activeMedia?.id || state.playback?.mediaId;

    for (const item of state.library) {
      const card = document.createElement('div');
      card.className = 'lib-item' + (item.id === activeId ? ' active' : '');

      const top = document.createElement('div');
      top.className = 'lib-item-top';

      const title = document.createElement('div');
      title.className = 'lib-title';
      title.textContent = item.title;

      const tag = document.createElement('span');
      tag.className = 'source-tag mono';
      tag.textContent = item.type === 'drive' ? 'DRIVE' : item.type === 'local' ? 'MP4' : 'URL';

      top.appendChild(title);
      top.appendChild(tag);

      const meta = document.createElement('div');
      meta.className = 'lib-meta';
      const parts = [`Ajouté par ${item.addedBy || 'Membre'}`];
      if (item.size) parts.push(formatBytes(item.size));
      if (item.hasSubtitle) parts.push('Sous-titres OK');
      meta.textContent = parts.join(' | ');

      const actions = document.createElement('div');
      actions.className = 'lib-actions';

      const watchBtn = document.createElement('button');
      watchBtn.type = 'button';
      watchBtn.className = item.id === activeId ? 'btn btn-dark btn-xs' : 'btn btn-outline btn-xs';
      watchBtn.textContent = item.id === activeId ? 'En cours' : 'Regarder';
      watchBtn.addEventListener('click', async () => {
        await fetch(`/api/media/${encodeURIComponent(item.id)}/select`, {
          method: 'POST',
          headers: authHeaders(),
        });
        closeMediaModal();
      });

      const subBtn = document.createElement('button');
      subBtn.type = 'button';
      subBtn.className = 'btn btn-outline btn-xs';
      subBtn.textContent = item.hasSubtitle ? 'Changer .srt/.vtt' : 'Ajouter .srt/.vtt';
      subBtn.addEventListener('click', () => {
        state.subtitleTargetMediaId = item.id;
        dom.subtitleFileInput.click();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger-outline btn-xs';
      delBtn.textContent = 'Supprimer';
      delBtn.addEventListener('click', async () => {
        await fetch(`/api/media/${encodeURIComponent(item.id)}`, {
          method: 'DELETE',
          headers: authHeaders(),
        });
      });

      actions.appendChild(watchBtn);
      actions.appendChild(subBtn);
      actions.appendChild(delBtn);

      card.appendChild(top);
      card.appendChild(meta);
      card.appendChild(actions);
      dom.libraryList.appendChild(card);
    }
  }

  // -------------------------------------------------------------------------
  // Init (plus live lobby polling)
  // -------------------------------------------------------------------------
  if (state.userName) dom.nameInput.value = state.userName;
  refreshLobby();
  setInterval(() => {
    if (!dom.lobbyView.classList.contains('hidden')) {
      refreshLobby();
    }
  }, 4000);
})();
