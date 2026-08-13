(() => {
  'use strict';

  const STORAGE_KEY = 'x1-range-state-v1';
  const CLOUD_CONFIG_KEY = 'x1-range-cloud-config-v1';
  const CLOUD_SESSION_KEY = 'x1-range-cloud-session-v1';
  const THEME_KEY = 'x1-theme-v1';
  const AUTH_CHOICE_KEY = 'x1-auth-choice-v1';
  const LOW_RANGE_ALERT_KEY = 'x1-low-range-alert-v1';
  const CHARGE_TIMER_KEY = 'x1-charge-timer-v1';
  const CHARGE_NOTIFICATION_ID = 42001;
  const APP_VERSION = 1;

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  const defaultState = () => ({
    version: APP_VERSION,
    updatedAt: Date.now(),
    scooter: {
      name: 'Komaki X1',
      batteryKwh: 1.75,
      safeRangeKm: 50,
      bestRangeKm: 60,
      fullChargeMinutes: 240,
      lowRangeWarningKm: 10
    },
    events: []
  });

  let state = loadJSON(STORAGE_KEY, defaultState());
  if (!state?.scooter || !Array.isArray(state?.events)) state = defaultState();
  if (!Number.isFinite(Number(state.scooter.lowRangeWarningKm))) state.scooter.lowRangeWarningKm = 10;
  const bundledCloudConfig = {
    projectId: 'komaki-battery',
    apiKey: 'AIzaSyBNDvu6rZynUKHptNkhjxMpRsSEQPq2FZM',
    authDomain: 'komaki-battery.firebaseapp.com',
    storageBucket: 'komaki-battery.firebasestorage.app',
    messagingSenderId: '292063549890',
    appId: '1:292063549890:web:ddccc5e4764e2d9c739e5b'
  };
  const savedCloudConfig = loadJSON(CLOUD_CONFIG_KEY, {});
  let cloudConfig = {
    projectId: savedCloudConfig.projectId || bundledCloudConfig.projectId,
    apiKey: savedCloudConfig.apiKey || bundledCloudConfig.apiKey,
    lastSyncedAt: savedCloudConfig.lastSyncedAt || 0
  };
  let cloudSession = loadJSON(CLOUD_SESSION_KEY, null);
  let activityFilter = 'all';
  let toastTimer;
  let cloudTimer;
  let applyingRemote = false;
  let deferredInstallPrompt = null;
  let syncState = cloudSession ? 'idle' : 'local';
  let realtimeUnsubscribe = null;
  let realtimeDocRef = null;
  let realtimeWriteTimer = null;
  let realtimeStartedForUid = null;
  let chargeTimerInterval = null;
  const undoStack = [];

  function loadJSON(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value ? JSON.parse(value) : fallback;
    } catch {
      return fallback;
    }
  }

  function persistState({ render = true, sync = true } = {}) {
    if (!applyingRemote) state.updatedAt = Date.now();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    if (render) renderAll();
    if (sync && cloudSession && !applyingRemote) scheduleCloudSync();
  }

  function uid() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }

  function esc(value = '') {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function round1(value) {
    return Math.round((Number(value) + Number.EPSILON) * 10) / 10;
  }

  function formatNumber(value, digits = 1) {
    if (!Number.isFinite(Number(value))) return '—';
    return Number(value).toLocaleString('en-IN', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
  }

  function formatDate(iso, withTime = false) {
    if (!iso) return 'Not recorded';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return 'Unknown';
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    const sameDay = (a, b) => a.toDateString() === b.toDateString();
    const day = sameDay(date, today) ? 'Today' : sameDay(date, yesterday) ? 'Yesterday' : date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: date.getFullYear() !== today.getFullYear() ? 'numeric' : undefined });
    return withTime ? `${day}, ${date.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}` : day;
  }

  function toLocalInput(date = new Date()) {
    const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return shifted.toISOString().slice(0, 16);
  }

  function sortedEvents() {
    return [...state.events].sort((a, b) => {
      const timeDiff = new Date(a.at).getTime() - new Date(b.at).getTime();
      return timeDiff || String(a.id).localeCompare(String(b.id));
    });
  }

  function computeForRange(rangeKm) {
    let soc = null;
    let previousOdo = null;
    return sortedEvents().map((event) => {
      const odo = Number(event.odometer);
      const distance = previousOdo === null ? 0 : Math.max(0, odo - previousOdo);
      if (soc === null) soc = event.type === 'baseline' ? Number(event.initialSoc ?? 100) : 100;
      const socBeforeAction = clamp(soc - (distance / rangeKm) * 100, 0, 100);
      soc = socBeforeAction;

      if (event.type === 'baseline') {
        soc = clamp(Number(event.initialSoc ?? soc), 0, 100);
      } else if (event.type === 'charge') {
        if (event.chargeType === 'full') {
          soc = 100;
        } else {
          const durationEstimate = Number(event.durationMin || 0) / Number(state.scooter.fullChargeMinutes || 240) * 100;
          const added = Number(event.addedPercent || durationEstimate || 0);
          soc = clamp(soc + added, 0, 100);
        }
      }
      previousOdo = odo;
      return { ...event, distance, socBeforeAction, socAfter: soc };
    });
  }

  function getModels() {
    const safe = computeForRange(Number(state.scooter.safeRangeKm || 50));
    const best = computeForRange(Number(state.scooter.bestRangeKm || 60));
    return {
      safe,
      best,
      safeMap: new Map(safe.map((item) => [item.id, item])),
      bestMap: new Map(best.map((item) => [item.id, item]))
    };
  }

  function latestEvent() {
    const events = sortedEvents();
    return events.at(-1) || null;
  }

  function currentOdometer() {
    if (!state.events.length) return null;
    return Math.max(...state.events.map((event) => Number(event.odometer) || 0));
  }

  function chargeEvents() {
    return sortedEvents().filter((event) => event.type === 'charge');
  }

  function getRangeTests() {
    const events = sortedEvents();
    return events.filter((event) => event.type === 'rangeCheck').map((marker) => {
      const markerIndex = events.findIndex((event) => event.id === marker.id);
      const earlier = events.slice(0, markerIndex);
      let fullIndex = -1;
      for (let index = earlier.length - 1; index >= 0; index -= 1) {
        if (earlier[index].type === 'charge' && earlier[index].chargeType === 'full') {
          fullIndex = index;
          break;
        }
      }
      const full = fullIndex >= 0 ? earlier[fullIndex] : null;
      const hasPartial = full ? earlier.slice(fullIndex + 1).some((event) => event.type === 'charge' && event.chargeType === 'partial') : false;
      const km = full ? Number(marker.odometer) - Number(full.odometer) : 0;
      return { marker, full, km: Math.max(0, km), valid: Boolean(full && !hasPartial && km > 0), hasPartial };
    });
  }

  function calibratedRange() {
    const valid = getRangeTests().filter((test) => test.valid).slice(-5);
    if (!valid.length) return null;
    return valid.reduce((sum, test) => sum + test.km, 0) / valid.length;
  }

  function pushUndo() {
    undoStack.push(JSON.stringify(state));
    if (undoStack.length > 10) undoStack.shift();
  }

  function undoLast() {
    const previous = undoStack.pop();
    if (!previous) return;
    state = JSON.parse(previous);
    persistState();
    showToast('Last change undone.');
  }

  function showToast(message, type = 'normal', offerUndo = false) {
    const toast = $('#toast');
    $('#toastMessage').textContent = message;
    $('#toastUndo').hidden = !offerUndo || !undoStack.length;
    toast.className = `toast show ${type === 'error' ? 'error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.className = 'toast'; }, offerUndo ? 5200 : 3200);
  }

  function navigate(page) {
    const validPage = ['dashboard', 'activity', 'insights', 'settings'].includes(page) ? page : 'dashboard';
    $$('.page').forEach((panel) => panel.classList.toggle('active', panel.dataset.pagePanel === validPage));
    $$('[data-page]').forEach((button) => {
      const active = button.dataset.page === validPage;
      button.classList.toggle('active', active);
      if (button.classList.contains('nav-item')) button.setAttribute('aria-current', active ? 'page' : 'false');
    });
    const titles = {
      dashboard: ['YOUR SCOOTER', 'Dashboard'],
      activity: ['LOGBOOK', 'Activity'],
      insights: ['YOUR REAL RANGE', 'Insights'],
      settings: ['PREFERENCES', 'Settings']
    };
    $('#pageEyebrow').textContent = titles[validPage][0];
    $('#pageTitle').textContent = titles[validPage][1];
    history.replaceState(null, '', `#${validPage}`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderAll() {
    renderDashboard();
    renderActivity();
    renderInsights();
    renderSettings();
    renderCloudStatus();
    updateNotificationUI();
  }

  function nativeLocalNotifications() {
    return window.Capacitor?.Plugins?.LocalNotifications || null;
  }

  function nativeFirebaseAuthentication() {
    return window.Capacitor?.Plugins?.FirebaseAuthentication || null;
  }

  function nativeChargeTimer() {
    return window.Capacitor?.Plugins?.ChargeTimer || null;
  }

  function isNativeAndroidApp() {
    try {
      return window.Capacitor?.isNativePlatform?.() && window.Capacitor?.getPlatform?.() === 'android';
    } catch {
      return false;
    }
  }

  function getChargeTimer() {
    const fallback = { status: 'ready', durationMin: Number(state.scooter.fullChargeMinutes || 240), startedAt: null, endAt: null };
    const timer = loadJSON(CHARGE_TIMER_KEY, fallback);
    return timer && ['ready', 'running', 'complete'].includes(timer.status) ? timer : fallback;
  }

  function saveChargeTimer(timer) {
    localStorage.setItem(CHARGE_TIMER_KEY, JSON.stringify(timer));
  }

  function setTimerMinutes(minutes) {
    const value = Math.max(1, Math.min(1440, Number(minutes) || 1));
    $('#chargeTimerMinutes').value = value;
    $$('.timer-presets button').forEach((button) => button.classList.toggle('active', Number(button.dataset.timerMinutes) === value));
    if (getChargeTimer().status !== 'running') renderChargeTimer();
  }

  function formatCountdown(milliseconds) {
    const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
  }

  async function requestNativeNotificationPermission() {
    const plugin = nativeLocalNotifications();
    if (!plugin) return false;
    try {
      let permission = await plugin.checkPermissions();
      if (permission.display !== 'granted') permission = await plugin.requestPermissions();
      return permission.display === 'granted';
    } catch (error) {
      console.warn('Native notification permission failed', error);
      return false;
    }
  }

  async function scheduleNativeChargeNotification(timer) {
    const notificationPlugin = nativeLocalNotifications();
    if (!notificationPlugin || !(await requestNativeNotificationPermission())) return false;
    const liveTimerPlugin = nativeChargeTimer();
    try {
      if (liveTimerPlugin) {
        await liveTimerPlugin.start({ endAt: Number(timer.endAt), durationMin: Number(timer.durationMin) });
        return true;
      }
      // Fallback for a Capacitor build without the custom live-countdown plugin.
      await notificationPlugin.createChannel?.({ id: 'charging', name: 'Charging timers', description: 'Scooter charging timer alerts', importance: 4, visibility: 1, vibration: true });
      await notificationPlugin.cancel({ notifications: [{ id: CHARGE_NOTIFICATION_ID }] });
      await notificationPlugin.schedule({
        notifications: [{
          id: CHARGE_NOTIFICATION_ID,
          title: 'Scooter charging timer finished',
          body: `The ${timer.durationMin}-minute charging timer is complete. Check the charger and log the charge.`,
          channelId: 'charging',
          schedule: { at: new Date(timer.endAt), allowWhileIdle: true },
          extra: { action: 'log-charge' }
        }]
      });
      return true;
    } catch (error) {
      console.warn('Could not schedule native charge notification', error);
      return false;
    }
  }

  async function cancelNativeChargeNotification() {
    const liveTimerPlugin = nativeChargeTimer();
    const notificationPlugin = nativeLocalNotifications();
    try {
      if (liveTimerPlugin) await liveTimerPlugin.cancel();
      if (notificationPlugin) await notificationPlugin.cancel({ notifications: [{ id: CHARGE_NOTIFICATION_ID }] });
    } catch (error) {
      console.warn('Could not cancel native timer notification', error);
    }
  }

  function initializeNativeNotificationActions() {
    const plugin = nativeLocalNotifications();
    if (!plugin) return;
    plugin.addListener('localNotificationActionPerformed', (event) => {
      const action = event.notification?.extra?.action;
      if (action === 'log-charge' && state.events.length) {
        navigate('dashboard');
        setTimeout(() => openDialog('chargeDialog'), 150);
      } else {
        navigate('dashboard');
      }
    });
  }

  async function showWebChargeCompleteNotification() {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      const registration = await navigator.serviceWorker.ready;
      await registration.showNotification('Scooter charging timer finished', {
        body: 'Check the charger and log the charge in X1 Range Log.',
        icon: 'icons/icon-192.png',
        badge: 'icons/icon-192.png',
        tag: 'x1-charge-timer',
        data: { url: './#log-charge' }
      });
    } catch (error) {
      console.warn('Could not show charge timer notification', error);
    }
  }

  function renderChargeTimer() {
    const display = $('#chargeTimerDisplay');
    if (!display) return;
    let timer = getChargeTimer();
    if (timer.status === 'running' && Number(timer.endAt) <= Date.now()) {
      timer = { ...timer, status: 'complete' };
      saveChargeTimer(timer);
      if (!isNativeAndroidApp()) showWebChargeCompleteNotification();
    }

    const card = $('.charge-timer-panel');
    const running = timer.status === 'running';
    const complete = timer.status === 'complete';
    card.classList.toggle('timer-running', running);
    card.classList.toggle('timer-complete', complete);
    display.textContent = running ? formatCountdown(Number(timer.endAt) - Date.now()) : complete ? '00:00:00' : formatCountdown(Number($('#chargeTimerMinutes').value || timer.durationMin) * 60000);
    $('#chargeTimerStatus').className = `cloud-pill ${running ? 'on' : complete ? 'error' : 'off'}`;
    $('#chargeTimerStatus').textContent = running ? 'Charging' : complete ? 'Complete' : 'Ready';
    $('#startChargeTimer').textContent = complete ? 'Start again' : 'Start timer';
    $('#cancelChargeTimer').hidden = !running && !complete;
    $('#cancelChargeTimer').textContent = complete ? 'Clear' : 'Cancel';
    $('#timerLogCharge').hidden = !complete;
    $('#chargeTimerMinutes').disabled = running;
    $$('.timer-presets button').forEach((button) => { button.disabled = running; });
    $('#chargeTimerHelp').textContent = running
      ? `Finishes ${new Date(timer.endAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}. ${isNativeAndroidApp() ? 'Android will notify you even if the app is closed.' : 'Keep browser notifications enabled for an alert.'}`
      : complete ? 'Charging time is complete. Check the charger, then record a full or partial charge.'
      : `${isNativeAndroidApp() ? 'Android' : 'The app'} can notify you when charging time is complete.`;
  }

  function beginChargeTimerUpdates() {
    clearInterval(chargeTimerInterval);
    const timer = getChargeTimer();
    if ($('#chargeTimerMinutes')) {
      $('#chargeTimerMinutes').value = timer.durationMin || Number(state.scooter.fullChargeMinutes || 240);
      $$('.timer-presets button').forEach((button) => button.classList.toggle('active', Number(button.dataset.timerMinutes) === Number($('#chargeTimerMinutes').value)));
    }
    renderChargeTimer();
    if (timer.status === 'running') {
      chargeTimerInterval = setInterval(() => {
        renderChargeTimer();
        if (getChargeTimer().status !== 'running') clearInterval(chargeTimerInterval);
      }, 1000);
    }
  }

  async function startChargeTimer() {
    const minutes = Number($('#chargeTimerMinutes').value);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) return showToast('Enter a charging time between 1 and 1,440 minutes.', 'error');
    const now = Date.now();
    const timer = { status: 'running', durationMin: minutes, startedAt: now, endAt: now + minutes * 60000 };
    saveChargeTimer(timer);
    const nativeScheduled = await scheduleNativeChargeNotification(timer);
    beginChargeTimerUpdates();
    showToast(`Charging timer started for ${formatNumber(minutes, 0)} minutes${isNativeAndroidApp() && !nativeScheduled ? '; enable Android notifications for the finish alert' : ''}.`);
  }

  async function cancelChargeTimer() {
    const previous = getChargeTimer();
    await cancelNativeChargeNotification();
    saveChargeTimer({ status: 'ready', durationMin: previous.durationMin || Number(state.scooter.fullChargeMinutes || 240), startedAt: null, endAt: null });
    clearInterval(chargeTimerInterval);
    $('#chargeTimerMinutes').value = previous.durationMin || Number(state.scooter.fullChargeMinutes || 240);
    renderChargeTimer();
    showToast(previous.status === 'complete' ? 'Charging timer cleared.' : 'Charging timer cancelled.');
  }

  function updateNotificationUI() {
    const button = $('#enableNotifications');
    const status = $('#notificationStatus');
    if (!button || !status) return;
    if (nativeLocalNotifications()) {
      button.disabled = false;
      button.textContent = 'Enable Android alerts';
      status.textContent = 'Native timer and low-range notifications';
    } else if (!('Notification' in window)) {
      button.disabled = true;
      button.textContent = 'Unavailable';
      status.textContent = 'This browser does not support device alerts';
    } else if (Notification.permission === 'granted') {
      button.disabled = true;
      button.textContent = 'Enabled';
      status.textContent = 'Low-range device alerts are enabled';
    } else if (Notification.permission === 'denied') {
      button.disabled = true;
      button.textContent = 'Blocked';
      status.textContent = 'Allow notifications in your browser settings';
    } else {
      button.disabled = false;
      button.textContent = 'Enable alerts';
      status.textContent = 'In-app warning is on; device alerts are optional';
    }
  }

  async function enableDeviceNotifications() {
    if (nativeLocalNotifications()) {
      const granted = await requestNativeNotificationPermission();
      if (granted) {
        $('#enableNotifications').disabled = true;
        $('#enableNotifications').textContent = 'Enabled';
        $('#notificationStatus').textContent = 'Android timer and low-range alerts are enabled';
        localStorage.removeItem(LOW_RANGE_ALERT_KEY);
        renderDashboard();
        showToast('Android notifications enabled.');
      } else {
        showToast('Android notifications were not enabled. In-app warnings will still work.', 'error');
      }
      return;
    }
    if (!('Notification' in window)) return showToast('Device notifications are not supported by this browser.', 'error');
    const permission = await Notification.requestPermission();
    updateNotificationUI();
    if (permission === 'granted') {
      localStorage.removeItem(LOW_RANGE_ALERT_KEY);
      renderDashboard();
      showToast('Low-range device alerts enabled.');
    } else {
      showToast('Notifications were not enabled. In-app warnings will still work.', 'error');
    }
  }

  async function sendLowRangeNotification(safeRemaining, critical) {
    const title = critical ? 'Critical scooter range' : 'Low scooter range';
    const body = `About ${formatNumber(safeRemaining, 1)} km of safe range remains. Charge the scooter soon.`;
    const nativePlugin = nativeLocalNotifications();
    if (nativePlugin) {
      try {
        const permission = await nativePlugin.checkPermissions();
        if (permission.display !== 'granted') return;
        await nativePlugin.createChannel?.({ id: 'range-alerts', name: 'Low range alerts', importance: 4, visibility: 1, vibration: true });
        await nativePlugin.schedule({ notifications: [{ id: 42002, title, body, channelId: 'range-alerts', extra: { action: 'dashboard' } }] });
      } catch (error) {
        console.warn('Could not show native low-range notification', error);
      }
      return;
    }
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.ready;
        await registration.showNotification(title, {
          body,
          icon: 'icons/icon-192.png',
          badge: 'icons/icon-192.png',
          tag: 'x1-low-range',
          renotify: true,
          data: { url: './#dashboard' }
        });
      } else {
        new Notification(title, { body, icon: 'icons/icon-192.png', tag: 'x1-low-range' });
      }
    } catch (error) {
      console.warn('Could not show low-range notification', error);
    }
  }

  function renderRangeWarning(safeRemaining, bestRemaining, cycleKey) {
    const warning = $('#rangeWarning');
    if (!warning) return;
    const threshold = Number(state.scooter.lowRangeWarningKm || 10);
    const low = safeRemaining < threshold;
    if (!low) {
      warning.hidden = true;
      warning.classList.remove('critical');
      localStorage.removeItem(LOW_RANGE_ALERT_KEY);
      return;
    }
    const critical = safeRemaining <= Math.max(3, threshold / 2);
    warning.hidden = false;
    warning.classList.toggle('critical', critical);
    $('#rangeWarningTitle').textContent = critical ? 'Critical range—charge now' : 'Low range—charge soon';
    $('#rangeWarningText').textContent = `${formatNumber(safeRemaining, 1)} km safe range remains${bestRemaining > safeRemaining ? ` (up to ${formatNumber(bestRemaining, 1)} km best case)` : ''}. Warning threshold: ${formatNumber(threshold, 0)} km.`;

    const alertKey = `${cycleKey || 'no-charge'}:${threshold}`;
    if (localStorage.getItem(LOW_RANGE_ALERT_KEY) !== alertKey) {
      localStorage.setItem(LOW_RANGE_ALERT_KEY, alertKey);
      sendLowRangeNotification(safeRemaining, critical);
    }
  }

  function renderDashboard() {
    const hasData = state.events.length > 0;
    $('#emptyDashboard').hidden = hasData;
    $('#dashboardContent').hidden = !hasData;
    if (!hasData) return;

    const models = getModels();
    const safeCurrent = models.safe.at(-1);
    const bestCurrent = models.best.at(-1);
    const safeSoc = safeCurrent?.socAfter ?? 100;
    const bestSoc = bestCurrent?.socAfter ?? 100;
    const safeRemaining = safeSoc / 100 * Number(state.scooter.safeRangeKm);
    const bestRemaining = bestSoc / 100 * Number(state.scooter.bestRangeKm);
    const odo = currentOdometer();
    const charges = chargeEvents();
    const lastCharge = charges.at(-1);
    const lastFull = [...charges].reverse().find((event) => event.chargeType === 'full');
    const sinceCharge = lastCharge ? Math.max(0, odo - Number(lastCharge.odometer)) : 0;
    const displaySoc = (safeSoc + bestSoc) / 2;

    $('#safeRangeValue').textContent = formatNumber(safeRemaining, 1);
    $('#possibleRangeLabel').textContent = `up to ${formatNumber(bestRemaining, 1)} km remaining`;
    $('#socBand').textContent = `${Math.round(safeSoc)}–${Math.round(bestSoc)}%`;
    $('#batteryFill').style.width = `${clamp(displaySoc, 1, 100)}%`;
    $('#rangeTrackFill').style.width = `${clamp(displaySoc, 0, 100)}%`;
    $('#currentOdometer').textContent = formatNumber(odo, 1);
    $('#sinceCharge').textContent = `${formatNumber(sinceCharge, 1)} km`;
    $('#lastRecorded').textContent = formatDate(latestEvent()?.at);
    $('#lastFullCharge').textContent = lastFull ? formatDate(lastFull.at, true) : 'Not recorded';
    $('#lastFullOdo').textContent = lastFull ? `at ${formatNumber(lastFull.odometer, 1)} km` : 'Log a full charge to anchor the estimate';
    $('#lastCharge').textContent = lastCharge ? formatDate(lastCharge.at, true) : 'Not recorded';
    $('#lastChargeType').textContent = lastCharge ? `${lastCharge.chargeType === 'full' ? 'Full' : 'Partial'} · ${formatNumber(lastCharge.odometer, 1)} km` : 'No charge sessions yet';
    $('#cycleDistance').textContent = `${formatNumber(sinceCharge, 1)} km`;
    $('#batteryProfile').textContent = `${formatNumber(state.scooter.batteryKwh, 2)} kWh`;
    $('#rangeProfile').textContent = `${state.scooter.safeRangeKm}–${state.scooter.bestRangeKm} km practical`;
    renderRangeWarning(safeRemaining, bestRemaining, lastCharge?.id || sortedEvents()[0]?.id);

    const tests = getRangeTests().filter((test) => test.valid);
    const calibrated = calibratedRange();
    $('#rangeModelLabel').textContent = tests.length ? `${tests.length} real range test${tests.length === 1 ? '' : 's'}` : `${state.scooter.safeRangeKm}–${state.scooter.bestRangeKm} km model`;
    $('#calibratedRangeDash').textContent = calibrated === null ? '—' : formatNumber(calibrated, 0);
    $('#calibrationMessage').textContent = calibrated === null
      ? 'After a full charge, mark the point where you would normally recharge. No need to run the battery empty.'
      : `Your last ${Math.min(tests.length, 5)} valid test${tests.length === 1 ? '' : 's'} average ${formatNumber(calibrated, 1)} km to your normal recharge point.`;
    renderTripPlanner(safeRemaining, bestRemaining);

    renderChargeChart($('#dashboardChart'), false);
    const recent = sortedEvents().reverse().slice(0, 4);
    $('#recentActivity').innerHTML = recent.length ? recent.map((event) => activityItemHTML(event, models, false)).join('') : '<div class="list-empty">No activity yet.</div>';
  }

  function renderTripPlanner(safeRemainingArg, bestRemainingArg) {
    const models = getModels();
    const safeCurrent = models.safe.at(-1);
    const bestCurrent = models.best.at(-1);
    const safeRemaining = safeRemainingArg ?? ((safeCurrent?.socAfter ?? 0) / 100 * Number(state.scooter.safeRangeKm));
    const bestRemaining = bestRemainingArg ?? ((bestCurrent?.socAfter ?? 0) / 100 * Number(state.scooter.bestRangeKm));
    const oneWay = Math.max(0, Number($('#tripDistance')?.value || 0));
    const reserve = Math.max(0, Number($('#tripReserve')?.value || 0));
    const roundTrip = Boolean($('#tripRoundTrip')?.checked);
    const travel = oneWay * (roundTrip ? 2 : 1);
    const needed = travel + reserve;
    const deficit = Math.max(0, needed - safeRemaining);
    const percentNeeded = deficit / Number(state.scooter.safeRangeKm || 50) * 100;
    const minutes = Math.ceil(percentNeeded / 100 * Number(state.scooter.fullChargeMinutes || 240) / 5) * 5;
    const afterSafe = safeRemaining - travel;
    const afterBest = bestRemaining - travel;
    let status;
    let className;
    let explanation;
    if (oneWay <= 0) {
      status = 'Enter your trip distance';
      className = '';
      explanation = 'The result uses your latest odometer estimate.';
    } else if (safeRemaining >= needed) {
      status = 'Safe to ride';
      className = 'safe';
      explanation = `${formatNumber(Math.max(0, afterSafe), 1)}–${formatNumber(Math.max(0, afterBest), 1)} km should remain after the trip.`;
    } else if (bestRemaining >= needed) {
      status = 'Possible, but tight';
      className = 'tight';
      explanation = `The safe model is short by ${formatNumber(deficit, 1)} km. About ${minutes} minutes of charging adds a safer margin.`;
    } else {
      status = 'Charge before leaving';
      className = 'charge-first';
      explanation = `Add at least ${formatNumber(deficit, 1)} km of range—approximately ${minutes} charging minutes.`;
    }
    $('#tripResult').className = `trip-result ${className}`;
    $('#tripResult').innerHTML = `<div><strong>${status}</strong><span>${formatNumber(travel, 1)} km trip + ${formatNumber(reserve, 1)} km reserve</span></div><small>${explanation}</small>`;
  }

  function activityItemHTML(event, models, allowDelete) {
    const safe = models.safeMap.get(event.id);
    const best = models.bestMap.get(event.id);
    const isCharge = event.type === 'charge';
    const isBaseline = event.type === 'baseline';
    const isRange = event.type === 'rangeCheck';
    const rangeTest = isRange ? getRangeTests().find((test) => test.marker.id === event.id) : null;
    const title = isCharge
      ? `${event.chargeType === 'full' ? 'Full' : 'Partial'} charge`
      : isBaseline ? 'Starting point' : isRange ? 'Normal low point' : (event.note || 'Odometer updated');
    const detailParts = [formatDate(event.at, true)];
    if (event.note && (isCharge || isBaseline || isRange)) detailParts.push(esc(event.note));
    if (isCharge && event.chargeType === 'partial') {
      const added = Number(event.addedPercent || (Number(event.durationMin || 0) / Number(state.scooter.fullChargeMinutes || 240) * 100));
      detailParts.push(`≈${Math.round(added)}% added`);
    }
    if (rangeTest?.valid) detailParts.push(`${formatNumber(rangeTest.km, 1)} km practical range`);
    const band = safe && best ? `${Math.round(safe.socAfter)}–${Math.round(best.socAfter)}% est.` : '—';
    return `
      <article class="activity-item">
        <div class="activity-badge ${isCharge ? 'charge' : ''}">${isCharge ? '↯' : isBaseline ? '●' : isRange ? '◎' : '↗'}</div>
        <div class="activity-body"><strong>${esc(title)}</strong><span>${detailParts.join(' · ')}</span></div>
        <div class="activity-value"><strong>${formatNumber(event.odometer, 1)} km</strong><span>${band}</span></div>
        ${allowDelete ? `<div class="activity-actions"><button class="activity-edit" data-edit-event="${esc(event.id)}" title="Edit entry" aria-label="Edit entry">✎</button><button class="activity-delete" data-delete-event="${esc(event.id)}" title="Delete entry" aria-label="Delete entry">×</button></div>` : ''}
      </article>`;
  }

  function renderActivity() {
    const models = getModels();
    const events = sortedEvents().reverse().filter((event) => {
      if (activityFilter === 'all') return true;
      if (activityFilter === 'charge') return event.type === 'charge';
      return event.type === 'reading' || event.type === 'baseline' || event.type === 'rangeCheck';
    });
    $('#activityList').innerHTML = events.length
      ? events.map((event) => activityItemHTML(event, models, true)).join('')
      : '<div class="list-empty">No matching activity yet.</div>';
  }

  function getChargeIntervals() {
    const charges = chargeEvents();
    const current = currentOdometer();
    return charges.map((charge, index) => {
      const next = charges[index + 1];
      const endOdo = next ? Number(next.odometer) : Number(current);
      return {
        id: charge.id,
        start: Number(charge.odometer),
        end: endOdo,
        km: Math.max(0, endOdo - Number(charge.odometer)),
        at: charge.at,
        current: !next,
        type: charge.chargeType
      };
    }).filter((item) => item.km > 0 || item.current);
  }

  function renderInsights() {
    const events = sortedEvents();
    const odoValues = events.map((event) => Number(event.odometer));
    const tracked = odoValues.length > 1 ? Math.max(...odoValues) - Math.min(...odoValues) : 0;
    const intervals = getChargeIntervals();
    const completed = intervals.filter((item) => !item.current && item.km > 0);
    const average = completed.length ? completed.reduce((sum, item) => sum + item.km, 0) / completed.length : null;

    const calibrated = calibratedRange();
    $('#totalTracked').textContent = `${formatNumber(tracked, 1)} km`;
    $('#chargeCount').textContent = String(chargeEvents().length);
    $('#avgBetweenCharges').textContent = average === null ? 'Need 2 charges' : `${formatNumber(average, 1)} km`;
    $('#calibratedRangeInsight').textContent = calibrated === null ? 'Need a test' : `${formatNumber(calibrated, 1)} km`;
    renderChargeChart($('#insightsChart'), true);
    renderRangeTests();

    const bars = intervals.slice(-10);
    if (!bars.length) {
      $('#chargeBars').innerHTML = '<div class="chart-empty">Log at least one charge and a later odometer reading to see charge intervals.</div>';
    } else {
      const max = Math.max(Number(state.scooter.bestRangeKm), ...bars.map((bar) => bar.km), 1);
      $('#chargeBars').innerHTML = bars.map((bar) => `
        <div class="bar-item" title="${formatNumber(bar.km, 1)} km ${bar.current ? 'so far' : ''}">
          <strong>${formatNumber(bar.km, 1)}</strong>
          <i style="height:${Math.max(4, bar.km / max * 125)}px"></i>
          <span>${formatDate(bar.at)}${bar.current ? ' *' : ''}</span>
        </div>`).join('');
    }
  }

  function renderRangeTests() {
    const tests = getRangeTests().slice().reverse();
    const valid = tests.filter((test) => test.valid);
    $('#applyCalibratedRange').hidden = valid.length === 0;
    if (!tests.length) {
      $('#rangeTestsList').innerHTML = '<div class="chart-empty">No practical range tests yet. Mark your normal low point after a full charge.</div>';
      return;
    }
    $('#rangeTestsList').innerHTML = tests.slice(0, 6).map((test) => `
      <div class="range-test-item">
        <div class="test-number">${test.valid ? formatNumber(test.km, 0) : '—'}</div>
        <div><strong>${test.valid ? `${formatNumber(test.km, 1)} km from full` : 'Test not usable'}</strong><span>${formatDate(test.marker.at, true)}${test.marker.note ? ` · ${esc(test.marker.note)}` : ''}</span></div>
        <small>${test.hasPartial ? 'partial charge occurred' : test.valid ? 'valid' : 'no full-charge anchor'}</small>
      </div>`).join('');
  }

  function chartSeries() {
    const models = getModels();
    if (!models.safe.length) return null;
    let anchorIndex = -1;
    for (let index = models.safe.length - 1; index >= 0; index -= 1) {
      if (models.safe[index].type === 'charge' && models.safe[index].chargeType === 'full') {
        anchorIndex = index;
        break;
      }
    }
    if (anchorIndex < 0) anchorIndex = 0;
    const anchorOdo = Number(models.safe[anchorIndex].odometer);
    const points = models.safe.slice(anchorIndex).map((safeItem, offset) => {
      const bestItem = models.best[anchorIndex + offset];
      return {
        x: Math.max(0, Number(safeItem.odometer) - anchorOdo),
        safe: safeItem.socAfter,
        best: bestItem.socAfter,
        label: formatDate(safeItem.at, true),
        actual: true
      };
    });
    return points;
  }

  function renderChargeChart(container, large) {
    const actual = chartSeries();
    if (!actual?.length) {
      container.innerHTML = '<div class="chart-empty">Log a full charge and odometer readings to build this graph.</div>';
      return;
    }

    const width = 680;
    const height = large ? 320 : 245;
    const margin = { top: 14, right: 18, bottom: 35, left: 40 };
    const plotW = width - margin.left - margin.right;
    const plotH = height - margin.top - margin.bottom;
    const last = actual.at(-1);
    const safeForecastX = last.x + (last.safe / 100) * Number(state.scooter.safeRangeKm);
    const bestForecastX = last.x + (last.best / 100) * Number(state.scooter.bestRangeKm);
    const safePoints = [...actual.map((point) => ({ x: point.x, y: point.safe, label: point.label, actual: true })), { x: safeForecastX, y: 0, label: 'Safe range limit', actual: false }];
    const bestPoints = [...actual.map((point) => ({ x: point.x, y: point.best, label: point.label, actual: true })), { x: bestForecastX, y: 0, label: 'Best-case range limit', actual: false }];
    const xMaxRaw = Math.max(Number(state.scooter.bestRangeKm), safeForecastX, bestForecastX, ...actual.map((point) => point.x), 1);
    const xMax = Math.ceil(xMaxRaw / 10) * 10;
    const px = (x) => margin.left + (x / xMax) * plotW;
    const py = (y) => margin.top + ((100 - clamp(y, 0, 100)) / 100) * plotH;
    const line = (points) => points.map((point) => `${px(point.x).toFixed(1)},${py(point.y).toFixed(1)}`).join(' ');
    const areaPoints = [...bestPoints.map((point) => `${px(point.x)},${py(point.y)}`), ...safePoints.slice().reverse().map((point) => `${px(point.x)},${py(point.y)}`)].join(' ');
    const yTicks = [100, 75, 50, 25, 0];
    const xTicks = [0, .25, .5, .75, 1].map((part) => Math.round(xMax * part));
    const actualSafeCircles = safePoints.filter((point) => point.actual).map((point) => `<circle cx="${px(point.x)}" cy="${py(point.y)}" r="3.4" fill="#ed7658" stroke="#fffefa" stroke-width="2"><title>${esc(point.label)}: ${Math.round(point.y)}% safe estimate at ${formatNumber(point.x, 1)} km</title></circle>`).join('');
    const actualBestCircles = bestPoints.filter((point) => point.actual).map((point) => `<circle cx="${px(point.x)}" cy="${py(point.y)}" r="3.4" fill="#368a70" stroke="#fffefa" stroke-width="2"><title>${esc(point.label)}: ${Math.round(point.y)}% best estimate at ${formatNumber(point.x, 1)} km</title></circle>`).join('');

    container.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Estimated charge from zero to ${xMax} kilometres">
        <defs>
          <linearGradient id="estimateBand-${large ? 'l' : 's'}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9fd84d" stop-opacity=".15"/><stop offset="1" stop-color="#ed7658" stop-opacity=".03"/></linearGradient>
        </defs>
        ${yTicks.map((tick) => `<line x1="${margin.left}" y1="${py(tick)}" x2="${width - margin.right}" y2="${py(tick)}" stroke="#e7e6df" stroke-width="1"/><text x="${margin.left - 9}" y="${py(tick) + 3}" text-anchor="end" fill="#8b9590" font-size="9">${tick}%</text>`).join('')}
        ${xTicks.map((tick) => `<text x="${px(tick)}" y="${height - 10}" text-anchor="middle" fill="#8b9590" font-size="9">${tick} km</text>`).join('')}
        <polygon points="${areaPoints}" fill="url(#estimateBand-${large ? 'l' : 's'})"/>
        <polyline points="${line(bestPoints)}" fill="none" stroke="#368a70" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
        <polyline points="${line(safePoints)}" fill="none" stroke="#ed7658" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
        ${actualBestCircles}${actualSafeCircles}
        <circle cx="${px(safeForecastX)}" cy="${py(0)}" r="3" fill="#fffefa" stroke="#ed7658" stroke-width="2"/><circle cx="${px(bestForecastX)}" cy="${py(0)}" r="3" fill="#fffefa" stroke="#368a70" stroke-width="2"/>
      </svg>`;
  }

  function renderSettings() {
    $('#settingsName').value = state.scooter.name;
    $('#settingsBattery').value = state.scooter.batteryKwh;
    $('#settingsSafeRange').value = state.scooter.safeRangeKm;
    $('#settingsBestRange').value = state.scooter.bestRangeKm;
    $('#settingsChargeMinutes').value = state.scooter.fullChargeMinutes;
    $('#settingsWarningRange').value = Number(state.scooter.lowRangeWarningKm || 10);
    if (cloudSession?.email && !$('#cloudEmail').value) $('#cloudEmail').value = cloudSession.email;
  }

  function openDialog(id) {
    if (!state.events.length && id !== 'setupDialog') {
      $('#setupDialog').showModal();
      return;
    }
    const dialog = $(`#${id}`);
    if (!dialog) return;
    const odo = currentOdometer();
    if (id === 'readingDialog') {
      $('#readingOdometer').value = odo === null ? '' : round1(odo);
      $('#readingOdometer').min = odo === null ? 0 : odo;
      $('#readingAt').value = toLocalInput();
      $('#readingNote').value = '';
      updateReadingPreview();
    }
    if (id === 'chargeDialog') {
      $('#chargeOdometer').value = odo === null ? '' : round1(odo);
      $('#chargeOdometer').min = odo === null ? 0 : odo;
      $('#chargeAt').value = toLocalInput();
      $('#chargeAdded').value = '';
      $('#chargeDuration').value = '';
      $('#chargeNote').value = '';
      $('input[name="chargeType"][value="full"]').checked = true;
      $('#partialFields').hidden = true;
    }
    if (id === 'rangeDialog') {
      $('#rangeOdometer').value = odo === null ? '' : round1(odo);
      $('#rangeOdometer').min = odo === null ? 0 : odo;
      $('#rangeAt').value = toLocalInput();
      $('#rangeNote').value = '';
      updateRangePreview();
    }
    dialog.showModal();
  }

  function updateReadingPreview() {
    const value = Number($('#readingOdometer').value);
    const previous = currentOdometer();
    const preview = $('#readingPreview');
    if (!Number.isFinite(value) || previous === null) {
      preview.textContent = 'Enter the new reading';
      return;
    }
    const difference = value - previous;
    preview.textContent = difference < 0
      ? 'The new ODO cannot be lower than the previous reading.'
      : difference === 0 ? 'No additional kilometres since the last entry.' : `＋ ${formatNumber(difference, 1)} km since your last entry`;
  }

  function rangeCandidate(odometer = currentOdometer()) {
    const events = sortedEvents();
    let fullIndex = -1;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index].type === 'charge' && events[index].chargeType === 'full') {
        fullIndex = index;
        break;
      }
    }
    if (fullIndex < 0) return { valid: false, reason: 'Log a full charge before creating a range test.' };
    const full = events[fullIndex];
    if (events.slice(fullIndex + 1).some((event) => event.type === 'charge' && event.chargeType === 'partial')) {
      return { valid: false, reason: 'A partial charge occurred after the last full charge. Start the test after your next full charge.' };
    }
    if (events.slice(fullIndex + 1).some((event) => event.type === 'rangeCheck')) {
      return { valid: false, reason: 'This full-charge cycle already has a range test. Edit that test or start again after the next full charge.' };
    }
    const km = Number(odometer) - Number(full.odometer);
    if (!Number.isFinite(km) || km <= 0) return { valid: false, reason: 'Enter an odometer higher than the full-charge starting point.' };
    return { valid: true, full, km };
  }

  function updateRangePreview() {
    const candidate = rangeCandidate(Number($('#rangeOdometer').value));
    $('#rangePreview').textContent = candidate.valid
      ? `${formatNumber(candidate.km, 1)} km since the full charge at ${formatNumber(candidate.full.odometer, 1)} km`
      : candidate.reason;
  }

  function addEvent(event) {
    pushUndo();
    state.events.push({ id: uid(), ...event });
    persistState();
  }

  function openEditDialog(id) {
    const event = state.events.find((item) => item.id === id);
    if (!event) return;
    const title = event.type === 'charge'
      ? `Edit ${event.chargeType} charge`
      : event.type === 'rangeCheck' ? 'Edit range test' : event.type === 'baseline' ? 'Edit starting point' : 'Edit odometer entry';
    $('#editTitle').textContent = title;
    $('#editEventId').value = event.id;
    $('#editOdometer').value = event.odometer;
    $('#editAt').value = toLocalInput(new Date(event.at));
    $('#editNote').value = event.note || '';
    if (event.type === 'charge' && event.chargeType === 'partial') {
      $('#editExtraFields').innerHTML = `<div class="two-fields"><label>Estimated % added<input id="editAdded" type="number" min="1" max="100" value="${event.addedPercent || ''}" /></label><label>Minutes charged<input id="editDuration" type="number" min="1" value="${event.durationMin || ''}" /></label></div>`;
    } else if (event.type === 'baseline') {
      $('#editExtraFields').innerHTML = `<label>Starting charge estimate (%)<input id="editInitialSoc" type="number" min="0" max="100" value="${Number(event.initialSoc ?? 100)}" /></label>`;
    } else {
      $('#editExtraFields').innerHTML = '';
    }
    $('#editDialog').showModal();
  }

  function validateEditedEvent(updated) {
    if (!Number.isFinite(Number(updated.odometer)) || Number(updated.odometer) < 0) return { valid: false, reason: 'Enter a valid odometer.' };
    const proposed = state.events.map((event) => event.id === updated.id ? updated : event).sort((a, b) => new Date(a.at) - new Date(b.at) || String(a.id).localeCompare(String(b.id)));
    const index = proposed.findIndex((event) => event.id === updated.id);
    const previous = proposed[index - 1];
    const next = proposed[index + 1];
    if (previous && Number(updated.odometer) < Number(previous.odometer)) return { valid: false, reason: `The odometer cannot be below the previous entry (${formatNumber(previous.odometer, 1)} km).` };
    if (next && Number(updated.odometer) > Number(next.odometer)) return { valid: false, reason: `The odometer cannot exceed the next entry (${formatNumber(next.odometer, 1)} km).` };
    return { valid: true };
  }

  function currentThemePreference() {
    const value = localStorage.getItem(THEME_KEY) || document.documentElement.dataset.themePreference || 'system';
    return ['system', 'light', 'dark'].includes(value) ? value : 'system';
  }

  function applyTheme(preference, { save = true } = {}) {
    const selected = ['system', 'light', 'dark'].includes(preference) ? preference : 'system';
    const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const resolved = selected === 'system' ? (systemDark ? 'dark' : 'light') : selected;
    if (save) localStorage.setItem(THEME_KEY, selected);
    document.documentElement.dataset.themePreference = selected;
    document.documentElement.dataset.theme = resolved;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', resolved === 'dark' ? '#07130f' : '#12211c');

    $$('input[name="themePreference"]').forEach((input) => { input.checked = input.value === selected; });
    const status = $('#themeStatus');
    if (status) {
      status.className = `cloud-pill ${resolved === 'dark' ? 'on' : 'off'}`;
      status.textContent = selected === 'system' ? `System · ${resolved}` : selected[0].toUpperCase() + selected.slice(1);
    }
    const toggle = $('#themeToggleBtn');
    if (toggle) {
      const next = resolved === 'dark' ? 'light' : 'dark';
      toggle.textContent = resolved === 'dark' ? '☀' : '☾';
      toggle.title = `Switch to ${next} theme`;
      toggle.setAttribute('aria-label', `Switch to ${next} theme`);
    }
  }

  function toggleTheme() {
    const resolved = document.documentElement.dataset.theme || 'light';
    applyTheme(resolved === 'dark' ? 'light' : 'dark');
  }

  function continueToScooterSetup() {
    const welcome = $('#welcomeDialog');
    const setup = $('#setupDialog');
    if (welcome?.open) welcome.close();
    if (state.events.length) {
      if (setup?.open) setup.close();
      navigate('dashboard');
      return;
    }
    if (setup && !setup.open) setup.showModal();
  }

  function completeAuthenticatedEntry() {
    localStorage.setItem(AUTH_CHOICE_KEY, 'signed-in');
    continueToScooterSetup();
  }

  function skipAuthentication() {
    localStorage.setItem(AUTH_CHOICE_KEY, 'skipped');
    continueToScooterSetup();
  }

  async function startInitialEntryFlow() {
    if (cloudSession) {
      await syncNow({ firstLogin: false });
      completeAuthenticatedEntry();
      return;
    }
    if (localStorage.getItem(AUTH_CHOICE_KEY) === 'skipped') {
      continueToScooterSetup();
      return;
    }
    const welcome = $('#welcomeDialog');
    if (welcome && !welcome.open) welcome.showModal();
  }

  function isStandalonePwa() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function isIosDevice() {
    return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function updatePwaInstallUI() {
    const button = $('#pwaInstallButton');
    const topButton = $('#installBtn');
    const status = $('#pwaStatus');
    const help = $('#pwaInstallHelp');
    const card = $('#installCard');
    if (!button || !status || !help) return;
    if (isNativeAndroidApp()) {
      card.hidden = true;
      topButton.hidden = true;
      return;
    }
    card.hidden = false;

    const installed = isStandalonePwa();
    card.classList.toggle('installed', installed);
    topButton.hidden = installed;
    if (installed) {
      button.textContent = 'Installed on this device';
      button.disabled = true;
      status.className = 'cloud-pill on';
      status.textContent = 'Installed';
      help.textContent = 'X1 Range Log is running as a standalone app and remains available from your home screen.';
    } else if (deferredInstallPrompt) {
      button.textContent = 'Install app';
      button.disabled = false;
      status.className = 'cloud-pill on';
      status.textContent = 'Ready';
      help.textContent = 'Install now for a home-screen icon, full-screen display and faster access.';
    } else if (isIosDevice()) {
      button.textContent = 'Show iPhone install steps';
      button.disabled = false;
      status.className = 'cloud-pill off';
      status.textContent = 'Safari';
      help.textContent = 'In Safari, tap Share, then choose Add to Home Screen.';
    } else {
      button.textContent = 'Install from browser menu';
      button.disabled = false;
      status.className = 'cloud-pill off';
      status.textContent = 'Browser';
      help.textContent = 'After deployment, open the HTTPS website in Chrome and choose Install app from the browser menu.';
    }
  }

  async function promptPwaInstall() {
    if (isStandalonePwa()) return;
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice.outcome === 'accepted') showToast('Installing X1 Range Log…');
      updatePwaInstallUI();
      return;
    }
    navigate('settings');
    if (isIosDevice()) {
      showToast('In Safari: tap Share, then Add to Home Screen.');
    } else {
      showToast('Open the deployed site in Chrome, then choose Install app from the menu.');
    }
  }

  function setupEventListeners() {
    $$('[data-page]').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.page)));
    $$('[data-go]').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.go)));
    $$('[data-open]').forEach((button) => button.addEventListener('click', () => openDialog(button.dataset.open)));
    $('#themeToggleBtn').addEventListener('click', toggleTheme);
    $$('input[name="themePreference"]').forEach((input) => input.addEventListener('change', () => applyTheme(input.value)));
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
      if (currentThemePreference() === 'system') applyTheme('system', { save: false });
    });
    $$('dialog.modal').forEach((dialog) => dialog.addEventListener('click', (event) => {
      if (dialog.hasAttribute('data-static') || event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const outside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
      if (outside) dialog.close();
    }));
    $('#startSetupBtn').addEventListener('click', () => $('#setupDialog').showModal());

    $('#setupDialog').addEventListener('cancel', (event) => event.preventDefault());
    $$('input[name="setupCharge"]').forEach((input) => input.addEventListener('change', () => {
      $('#setupSocLabel').hidden = $('input[name="setupCharge"]:checked').value !== 'estimate';
    }));
    $$('input[name="chargeType"]').forEach((input) => input.addEventListener('change', () => {
      $('#partialFields').hidden = $('input[name="chargeType"]:checked').value !== 'partial';
    }));
    $('#readingOdometer').addEventListener('input', updateReadingPreview);
    $('#rangeOdometer').addEventListener('input', updateRangePreview);
    $('#toastUndo').addEventListener('click', undoLast);
    ['#tripDistance', '#tripReserve', '#tripRoundTrip'].forEach((selector) => {
      $(selector).addEventListener('input', () => state.events.length && renderTripPlanner());
      $(selector).addEventListener('change', () => state.events.length && renderTripPlanner());
    });
    $$('.timer-presets button').forEach((button) => button.addEventListener('click', () => setTimerMinutes(button.dataset.timerMinutes)));
    $('#chargeTimerMinutes').addEventListener('input', () => setTimerMinutes($('#chargeTimerMinutes').value));
    $('#startChargeTimer').addEventListener('click', startChargeTimer);
    $('#cancelChargeTimer').addEventListener('click', cancelChargeTimer);
    $('#timerLogCharge').addEventListener('click', () => openDialog('chargeDialog'));

    $('#setupForm').addEventListener('submit', (event) => {
      event.preventDefault();
      const name = $('#setupName').value.trim() || 'Komaki X1';
      const odometer = Number($('#setupOdometer').value);
      const mode = $('input[name="setupCharge"]:checked').value;
      if (!Number.isFinite(odometer) || odometer < 0) return showToast('Enter a valid odometer.', 'error');
      state.scooter.name = name;
      const now = new Date().toISOString();
      state.events = [mode === 'full'
        ? { id: uid(), type: 'charge', chargeType: 'full', odometer, at: now, note: 'Initial setup' }
        : { id: uid(), type: 'baseline', initialSoc: clamp(Number($('#setupSoc').value), 0, 100), odometer, at: now, note: 'Initial setup' }];
      persistState();
      $('#setupDialog').close();
      showToast('Your X1 range log is ready.');
    });

    $('#readingForm').addEventListener('submit', (event) => {
      event.preventDefault();
      if (event.submitter?.value === 'cancel') return $('#readingDialog').close();
      const odometer = Number($('#readingOdometer').value);
      const current = currentOdometer();
      if (!Number.isFinite(odometer) || odometer < Number(current)) return showToast('The ODO cannot be lower than the previous reading.', 'error');
      addEvent({
        type: 'reading',
        odometer,
        at: new Date($('#readingAt').value).toISOString(),
        note: $('#readingNote').value.trim()
      });
      $('#readingDialog').close();
      showToast(`Odometer updated: +${formatNumber(odometer - current, 1)} km`, 'normal', true);
    });

    $('#chargeForm').addEventListener('submit', (event) => {
      event.preventDefault();
      if (event.submitter?.value === 'cancel') return $('#chargeDialog').close();
      const odometer = Number($('#chargeOdometer').value);
      const current = currentOdometer();
      const type = $('input[name="chargeType"]:checked').value;
      const addedPercent = Number($('#chargeAdded').value || 0);
      const durationMin = Number($('#chargeDuration').value || 0);
      if (!Number.isFinite(odometer) || odometer < Number(current)) return showToast('The ODO cannot be lower than the previous reading.', 'error');
      if (type === 'partial' && addedPercent <= 0 && durationMin <= 0) return showToast('For a partial charge, enter percentage added or charging minutes.', 'error');
      addEvent({
        type: 'charge',
        chargeType: type,
        odometer,
        at: new Date($('#chargeAt').value).toISOString(),
        addedPercent: type === 'partial' && addedPercent > 0 ? clamp(addedPercent, 1, 100) : null,
        durationMin: type === 'partial' && durationMin > 0 ? durationMin : null,
        note: $('#chargeNote').value.trim()
      });
      if (getChargeTimer().status === 'complete') {
        cancelNativeChargeNotification();
        saveChargeTimer({ status: 'ready', durationMin: Number(state.scooter.fullChargeMinutes || 240), startedAt: null, endAt: null });
        beginChargeTimerUpdates();
      }
      $('#chargeDialog').close();
      showToast(type === 'full' ? 'Full charge recorded—estimate reset to 100%.' : 'Partial charge recorded.', 'normal', true);
    });

    $('#rangeForm').addEventListener('submit', (event) => {
      event.preventDefault();
      if (event.submitter?.value === 'cancel') return $('#rangeDialog').close();
      const odometer = Number($('#rangeOdometer').value);
      const candidate = rangeCandidate(odometer);
      if (!candidate.valid) return showToast(candidate.reason, 'error');
      addEvent({
        type: 'rangeCheck',
        odometer,
        at: new Date($('#rangeAt').value).toISOString(),
        note: $('#rangeNote').value.trim()
      });
      $('#rangeDialog').close();
      showToast(`Practical range recorded: ${formatNumber(candidate.km, 1)} km.`, 'normal', true);
    });

    $('#editForm').addEventListener('submit', (event) => {
      event.preventDefault();
      if (event.submitter?.value === 'cancel') return $('#editDialog').close();
      const id = $('#editEventId').value;
      const index = state.events.findIndex((item) => item.id === id);
      if (index < 0) return $('#editDialog').close();
      const updated = {
        ...state.events[index],
        odometer: Number($('#editOdometer').value),
        at: new Date($('#editAt').value).toISOString(),
        note: $('#editNote').value.trim()
      };
      if (updated.type === 'charge' && updated.chargeType === 'partial') {
        updated.addedPercent = Number($('#editAdded')?.value || 0) || null;
        updated.durationMin = Number($('#editDuration')?.value || 0) || null;
        if (!updated.addedPercent && !updated.durationMin) return showToast('Enter percentage added or charging minutes.', 'error');
      }
      if (updated.type === 'baseline') updated.initialSoc = clamp(Number($('#editInitialSoc')?.value || 0), 0, 100);
      const validation = validateEditedEvent(updated);
      if (!validation.valid) return showToast(validation.reason, 'error');
      pushUndo();
      state.events[index] = updated;
      persistState();
      $('#editDialog').close();
      showToast('Entry corrected.', 'normal', true);
    });

    $$('.segmented [data-filter]').forEach((button) => button.addEventListener('click', () => {
      activityFilter = button.dataset.filter;
      $$('.segmented [data-filter]').forEach((item) => item.classList.toggle('active', item === button));
      renderActivity();
    }));

    $('#activityList').addEventListener('click', (event) => {
      const editButton = event.target.closest('[data-edit-event]');
      if (editButton) return openEditDialog(editButton.dataset.editEvent);
      const deleteButton = event.target.closest('[data-delete-event]');
      if (!deleteButton) return;
      const target = state.events.find((item) => item.id === deleteButton.dataset.deleteEvent);
      if (!target || !confirm(`Delete this ${target.type === 'charge' ? 'charge' : 'odometer'} entry?`)) return;
      pushUndo();
      state.events = state.events.filter((item) => item.id !== target.id);
      persistState();
      showToast('Entry deleted.', 'normal', true);
    });

    $('#scooterSettingsForm').addEventListener('submit', (event) => {
      event.preventDefault();
      const safe = Number($('#settingsSafeRange').value);
      const best = Number($('#settingsBestRange').value);
      if (best < safe) return showToast('Best-case range must be at least the safe range.', 'error');
      state.scooter = {
        name: $('#settingsName').value.trim() || 'Komaki X1',
        batteryKwh: Number($('#settingsBattery').value),
        safeRangeKm: safe,
        bestRangeKm: best,
        fullChargeMinutes: Number($('#settingsChargeMinutes').value),
        lowRangeWarningKm: Number($('#settingsWarningRange').value || 10)
      };
      persistState();
      showToast('Scooter profile saved.');
    });

    $('#applyCalibratedRange').addEventListener('click', () => {
      const average = calibratedRange();
      if (average === null) return;
      pushUndo();
      state.scooter.safeRangeKm = Math.max(1, Math.round(average));
      state.scooter.bestRangeKm = Math.max(state.scooter.safeRangeKm + 5, Number(state.scooter.bestRangeKm));
      persistState();
      showToast(`Safe range updated to ${state.scooter.safeRangeKm} km.`, 'normal', true);
    });

    $('#exportData').addEventListener('click', exportData);
    $('#exportCsv').addEventListener('click', exportCsv);
    $('#importData').addEventListener('change', importData);
    $('#clearData').addEventListener('click', clearData);
    $('#enableNotifications').addEventListener('click', enableDeviceNotifications);
    $('#welcomeDialog').addEventListener('cancel', (event) => event.preventDefault());
    $('#welcomeEmailToggle').addEventListener('click', () => {
      const fields = $('#welcomeEmailFields');
      fields.hidden = !fields.hidden;
      $('#welcomeEmailToggle').textContent = fields.hidden ? 'Continue with email' : 'Hide email options';
      if (!fields.hidden) setTimeout(() => $('#welcomeEmail').focus(), 50);
    });
    $('#showWelcomePasswords').addEventListener('change', (event) => setPasswordVisibility(['welcomePassword', 'welcomeConfirmPassword'], event.target.checked));
    $('#welcomeGoogle').addEventListener('click', () => handleGoogleAuth('welcome'));
    $('#welcomeSignIn').addEventListener('click', () => handleCloudAuth(false, 'welcome'));
    $('#welcomeSignUp').addEventListener('click', () => handleCloudAuth(true, 'welcome'));
    $('#welcomeSkip').addEventListener('click', skipAuthentication);

    $('#showCloudPasswords').addEventListener('change', (event) => setPasswordVisibility(['cloudPassword', 'cloudConfirmPassword'], event.target.checked));
    $('#showLinkPasswords').addEventListener('change', (event) => setPasswordVisibility(['cloudLinkPassword', 'cloudLinkConfirmPassword'], event.target.checked));
    $('#cloudGoogleSignIn').addEventListener('click', () => handleGoogleAuth('settings'));
    $('#cloudSignIn').addEventListener('click', () => handleCloudAuth(false, 'settings'));
    $('#cloudSignUp').addEventListener('click', () => handleCloudAuth(true, 'settings'));
    $('#cloudLinkGoogle').addEventListener('click', linkGoogleLogin);
    $('#cloudLinkEmail').addEventListener('click', linkEmailLogin);
    $('#cloudSignOut').addEventListener('click', cloudSignOut);

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      deferredInstallPrompt = event;
      updatePwaInstallUI();
    });
    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      updatePwaInstallUI();
      showToast('X1 Range Log installed successfully.');
    });
    $('#installBtn').addEventListener('click', promptPwaInstall);
    $('#pwaInstallButton').addEventListener('click', promptPwaInstall);
    window.matchMedia('(display-mode: standalone)').addEventListener?.('change', updatePwaInstallUI);
    window.addEventListener('online', () => { if (cloudSession) syncNow(); });
  }

  function exportData() {
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), state }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `x1-range-backup-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
    showToast('Backup exported.');
  }

  function exportCsv() {
    const models = getModels();
    const tests = new Map(getRangeTests().map((test) => [test.marker.id, test]));
    const headers = ['Date and time', 'Entry type', 'Charge type', 'Odometer km', 'Distance since previous km', 'Safe SOC estimate %', 'Best SOC estimate %', 'Charge added %', 'Charging minutes', 'Practical range test km', 'Note'];
    const csvCell = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
    const rows = sortedEvents().map((event) => {
      const safe = models.safeMap.get(event.id);
      const best = models.bestMap.get(event.id);
      const test = tests.get(event.id);
      return [
        event.at,
        event.type,
        event.chargeType || '',
        event.odometer,
        safe?.distance ?? '',
        safe ? round1(safe.socAfter) : '',
        best ? round1(best.socAfter) : '',
        event.addedPercent || '',
        event.durationMin || '',
        test?.valid ? round1(test.km) : '',
        event.note || ''
      ].map(csvCell).join(',');
    });
    const blob = new Blob([`\ufeff${headers.map(csvCell).join(',')}\n${rows.join('\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `x1-range-log-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    showToast('CSV exported for Excel.');
  }

  async function importData(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const incoming = parsed.state || parsed;
      if (!incoming?.scooter || !Array.isArray(incoming?.events)) throw new Error('Invalid backup');
      if (!confirm(`Import ${incoming.events.length} entries and replace the current log?`)) return;
      state = incoming;
      state.version = APP_VERSION;
      persistState();
      showToast('Backup imported.');
    } catch {
      showToast('This does not look like a valid X1 Range Log backup.', 'error');
    }
  }

  function clearData() {
    if (!confirm('Clear every odometer and charging entry? This will also sync the empty log if cloud sync is connected.')) return;
    const profile = { ...state.scooter };
    state = defaultState();
    state.scooter = profile;
    persistState();
    showToast('Scooter log cleared.');
    setTimeout(() => $('#setupDialog').showModal(), 250);
  }

  // Firebase Authentication handles Google and email login; Firestore sync uses its REST API.
  function readCloudFields() {
    cloudConfig.projectId = bundledCloudConfig.projectId;
    cloudConfig.apiKey = bundledCloudConfig.apiKey;
    localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(cloudConfig));
  }

  function getFirebaseAuth() {
    if (!window.firebase?.auth) throw new Error('Firebase Authentication did not load. Refresh the app and try again.');
    if (!window.firebase.apps.length) {
      const options = {
        apiKey: cloudConfig.apiKey || bundledCloudConfig.apiKey,
        projectId: cloudConfig.projectId || bundledCloudConfig.projectId,
        authDomain: `${cloudConfig.projectId || bundledCloudConfig.projectId}.firebaseapp.com`
      };
      if (options.projectId === bundledCloudConfig.projectId) Object.assign(options, bundledCloudConfig);
      window.firebase.initializeApp(options);
    }
    return window.firebase.auth();
  }

  function getFirebaseFirestore() {
    getFirebaseAuth();
    if (!window.firebase?.firestore) throw new Error('Live cloud sync did not load. Refresh the app and try again.');
    return window.firebase.firestore();
  }

  async function updateSessionFromFirebaseUser(user) {
    const tokenResult = await user.getIdTokenResult();
    cloudSession = {
      email: user.email || '',
      localId: user.uid,
      idToken: tokenResult.token,
      refreshToken: user.refreshToken || null,
      expiresAt: new Date(tokenResult.expirationTime).getTime(),
      providers: user.providerData.map((provider) => provider.providerId)
    };
    localStorage.setItem(CLOUD_SESSION_KEY, JSON.stringify(cloudSession));
    return cloudSession;
  }

  async function waitForFirebaseUser() {
    const auth = getFirebaseAuth();
    if (auth.currentUser) return auth.currentUser;
    return new Promise((resolve) => {
      let finished = false;
      let unsubscribe = () => {};
      const finish = (user) => {
        if (finished) return;
        finished = true;
        unsubscribe();
        resolve(user || null);
      };
      unsubscribe = auth.onAuthStateChanged(finish, () => finish(null));
      setTimeout(() => finish(auth.currentUser), 3500);
    });
  }

  function friendlyFirebaseError(message = '') {
    const map = {
      EMAIL_EXISTS: 'An account already exists for this email.',
      INVALID_LOGIN_CREDENTIALS: 'Incorrect email or password.',
      EMAIL_NOT_FOUND: 'No account exists for this email.',
      INVALID_PASSWORD: 'Incorrect email or password.',
      WEAK_PASSWORD: 'Use a password with at least 6 characters.',
      OPERATION_NOT_ALLOWED: 'Enable this sign-in provider in Firebase Authentication.',
      API_KEY_INVALID: 'The Firebase API key is invalid.',
      PROJECT_NOT_FOUND: 'The Firebase Project ID was not found.',
      'auth/email-already-in-use': 'An account already exists for this email. Sign in instead.',
      'auth/invalid-email': 'That email address is not valid. Check for typos such as a comma instead of a dot.',
      'auth/invalid-credential': 'Incorrect email or password.',
      'auth/wrong-password': 'Incorrect email or password.',
      'auth/user-not-found': 'No account exists for this email.',
      'auth/weak-password': 'Use a password with at least 6 characters.',
      'auth/operation-not-allowed': 'Enable this sign-in provider in Firebase Authentication.',
      'auth/unauthorized-domain': 'Add this website domain under Authentication → Settings → Authorized domains.',
      'auth/popup-closed-by-user': 'Google sign-in was cancelled.',
      'auth/popup-blocked': 'The browser blocked Google sign-in. Allow pop-ups and try again.',
      'auth/account-exists-with-different-credential': 'This email already uses email login. Sign in with email, then select Link Google login.',
      'auth/credential-already-in-use': 'This Google or email login is already attached to another account.',
      'auth/provider-already-linked': 'That login method is already linked.'
    };
    const key = Object.keys(map).find((item) => message.includes(item));
    return key ? map[key] : message.replaceAll('_', ' ').toLowerCase() || 'Cloud request failed.';
  }

  function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email).trim());
  }

  function reportAuthFeedback(message, type = 'error', source = 'settings') {
    if (source === 'welcome') {
      const box = $('#welcomeAuthMessage');
      box.textContent = message;
      box.className = `form-preview welcome-auth-message ${type === 'error' ? 'error' : ''}`;
      box.hidden = false;
    } else {
      showToast(message, type);
    }
  }

  function clearWelcomeAuthFeedback() {
    const box = $('#welcomeAuthMessage');
    if (box) {
      box.hidden = true;
      box.textContent = '';
    }
  }

  function setPasswordVisibility(ids, visible) {
    ids.forEach((id) => {
      const input = $(`#${id}`);
      if (input) input.type = visible ? 'text' : 'password';
    });
  }

  async function handleCloudAuth(createAccount, source = 'settings') {
    readCloudFields();
    const welcome = source === 'welcome';
    if (welcome) clearWelcomeAuthFeedback();
    const emailInput = welcome ? $('#welcomeEmail') : $('#cloudEmail');
    const passwordInput = welcome ? $('#welcomePassword') : $('#cloudPassword');
    const confirmInput = welcome ? $('#welcomeConfirmPassword') : $('#cloudConfirmPassword');
    const showInput = welcome ? $('#showWelcomePasswords') : $('#showCloudPasswords');
    const passwordIds = welcome ? ['welcomePassword', 'welcomeConfirmPassword'] : ['cloudPassword', 'cloudConfirmPassword'];
    const email = emailInput.value.trim();
    const password = passwordInput.value;
    const confirmPassword = confirmInput.value;
    if (!cloudConfig.projectId || !cloudConfig.apiKey) return reportAuthFeedback('Cloud configuration is unavailable. Refresh the app.', 'error', source);
    if (!isValidEmail(email)) return reportAuthFeedback('Check your email address. Use a dot before “com”, not a comma.', 'error', source);
    if (password.length < 6) return reportAuthFeedback('Enter a password of at least 6 characters.', 'error', source);
    if (createAccount && password !== confirmPassword) return reportAuthFeedback('The password and confirmation do not match.', 'error', source);
    const button = welcome
      ? (createAccount ? $('#welcomeSignUp') : $('#welcomeSignIn'))
      : (createAccount ? $('#cloudSignUp') : $('#cloudSignIn'));
    button.disabled = true;
    setSyncStatus('syncing', createAccount ? 'Creating account…' : 'Signing in…');
    try {
      const auth = getFirebaseAuth();
      const result = createAccount
        ? await auth.createUserWithEmailAndPassword(email, password)
        : await auth.signInWithEmailAndPassword(email, password);
      await updateSessionFromFirebaseUser(result.user);
      passwordInput.value = '';
      confirmInput.value = '';
      showInput.checked = false;
      setPasswordVisibility(passwordIds, false);
      renderCloudStatus();
      await syncNow({ firstLogin: true });
      completeAuthenticatedEntry();
      showToast(createAccount ? 'Account created and live sync connected.' : 'Signed in and live sync connected.');
      return true;
    } catch (error) {
      setSyncStatus('error', 'Cloud error');
      reportAuthFeedback(friendlyFirebaseError(`${error.code || ''} ${error.message || ''}`), 'error', source);
      return false;
    } finally {
      button.disabled = false;
      renderCloudStatus();
    }
  }

  async function handleGoogleAuth(source = 'settings') {
    readCloudFields();
    if (source === 'welcome') clearWelcomeAuthFeedback();
    if (!cloudConfig.projectId || !cloudConfig.apiKey) return reportAuthFeedback('Cloud configuration is unavailable. Refresh the app.', 'error', source);
    if (isNativeAndroidApp() && window.X1_NATIVE_GOOGLE_CONFIGURED === false) {
      return reportAuthFeedback('Google sign-in needs the Firebase Android configuration file. Use your linked email login for now.', 'error', source);
    }
    const button = source === 'welcome' ? $('#welcomeGoogle') : $('#cloudGoogleSignIn');
    button.disabled = true;
    setSyncStatus('syncing', 'Opening Google…');
    try {
      const auth = getFirebaseAuth();
      let result;
      const nativeAuth = nativeFirebaseAuthentication();
      if (nativeAuth && isNativeAndroidApp()) {
        const nativeResult = await nativeAuth.signInWithGoogle({ useCredentialManager: true });
        const idToken = nativeResult.credential?.idToken;
        if (!idToken) throw new Error('Native Google sign-in did not return an ID token. Check the Firebase Android configuration.');
        const credential = window.firebase.auth.GoogleAuthProvider.credential(idToken, nativeResult.credential?.accessToken || null);
        result = await auth.signInWithCredential(credential);
      } else {
        const provider = new window.firebase.auth.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        result = await auth.signInWithPopup(provider);
      }
      await updateSessionFromFirebaseUser(result.user);
      renderCloudStatus();
      await syncNow({ firstLogin: true });
      completeAuthenticatedEntry();
      showToast('Signed in with Google. Live sync is active.');
      return true;
    } catch (error) {
      setSyncStatus('error', 'Google sign-in failed');
      reportAuthFeedback(friendlyFirebaseError(`${error.code || ''} ${error.message || ''}`), 'error', source);
      return false;
    } finally {
      button.disabled = false;
      renderCloudStatus();
    }
  }

  async function linkGoogleLogin() {
    const button = $('#cloudLinkGoogle');
    button.disabled = true;
    try {
      const user = await waitForFirebaseUser();
      if (!user) throw new Error('Sign in with email again before linking Google.');
      let result;
      const nativeAuth = nativeFirebaseAuthentication();
      if (nativeAuth && isNativeAndroidApp()) {
        const nativeResult = await nativeAuth.signInWithGoogle({ useCredentialManager: true });
        const idToken = nativeResult.credential?.idToken;
        if (!idToken) throw new Error('Native Google sign-in did not return an ID token.');
        const credential = window.firebase.auth.GoogleAuthProvider.credential(idToken, nativeResult.credential?.accessToken || null);
        result = await user.linkWithCredential(credential);
      } else {
        const provider = new window.firebase.auth.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        result = await user.linkWithPopup(provider);
      }
      await updateSessionFromFirebaseUser(result.user);
      renderCloudStatus();
      showToast('Google login linked to the same cloud account.');
    } catch (error) {
      showToast(friendlyFirebaseError(`${error.code || ''} ${error.message || ''}`), 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function linkEmailLogin() {
    const button = $('#cloudLinkEmail');
    const password = $('#cloudLinkPassword').value;
    const confirmPassword = $('#cloudLinkConfirmPassword').value;
    if (password.length < 6) return showToast('Choose a password with at least 6 characters.', 'error');
    if (password !== confirmPassword) return showToast('The password and confirmation do not match.', 'error');
    button.disabled = true;
    try {
      const user = await waitForFirebaseUser();
      if (!user?.email) throw new Error('Your Google account does not provide an email address.');
      const credential = window.firebase.auth.EmailAuthProvider.credential(user.email, password);
      const result = await user.linkWithCredential(credential);
      await updateSessionFromFirebaseUser(result.user);
      $('#cloudLinkPassword').value = '';
      $('#cloudLinkConfirmPassword').value = '';
      $('#showLinkPasswords').checked = false;
      setPasswordVisibility(['cloudLinkPassword', 'cloudLinkConfirmPassword'], false);
      renderCloudStatus();
      showToast('Email/password login linked to the same cloud account.');
    } catch (error) {
      showToast(friendlyFirebaseError(`${error.code || ''} ${error.message || ''}`), 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function validIdToken() {
    if (!cloudSession) throw new Error('Not signed in');
    const firebaseUser = await waitForFirebaseUser();
    if (firebaseUser && firebaseUser.uid === cloudSession.localId) {
      const forceRefresh = Date.now() >= Number(cloudSession.expiresAt || 0) - 60000;
      const token = await firebaseUser.getIdToken(forceRefresh);
      await updateSessionFromFirebaseUser(firebaseUser);
      return token;
    }
    if (Date.now() < Number(cloudSession.expiresAt || 0) - 60000) return cloudSession.idToken;
    if (!cloudSession.refreshToken) throw new Error('Your sign-in expired. Please sign in again.');
    const response = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(cloudConfig.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: cloudSession.refreshToken })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error?.message || 'Session refresh failed');
    cloudSession.idToken = data.id_token;
    cloudSession.refreshToken = data.refresh_token;
    cloudSession.localId = data.user_id;
    cloudSession.expiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
    localStorage.setItem(CLOUD_SESSION_KEY, JSON.stringify(cloudSession));
    return cloudSession.idToken;
  }

  function cloudDocumentUrl() {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cloudConfig.projectId)}/databases/(default)/documents/users/${encodeURIComponent(cloudSession.localId)}/state/main`;
  }

  async function fetchCloudState(token) {
    const response = await fetch(cloudDocumentUrl(), { headers: { Authorization: `Bearer ${token}` } });
    if (response.status === 404) return null;
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error?.message || 'Could not read cloud data');
    try {
      return {
        state: JSON.parse(data.fields.payload.stringValue),
        updatedAt: Number(data.fields.updatedAt.integerValue || 0)
      };
    } catch {
      throw new Error('Cloud data is not valid');
    }
  }

  async function uploadCloudState(token) {
    const body = {
      fields: {
        payload: { stringValue: JSON.stringify(state) },
        updatedAt: { integerValue: String(state.updatedAt || Date.now()) },
        appVersion: { integerValue: String(APP_VERSION) }
      }
    };
    const response = await fetch(cloudDocumentUrl(), {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error?.message || 'Could not upload cloud data');
  }

  function stopRealtimeSync() {
    if (realtimeUnsubscribe) realtimeUnsubscribe();
    realtimeUnsubscribe = null;
    realtimeDocRef = null;
    realtimeStartedForUid = null;
    clearTimeout(realtimeWriteTimer);
  }

  function startRealtimeSync() {
    if (!cloudSession?.localId) return;
    if (realtimeStartedForUid === cloudSession.localId && realtimeUnsubscribe) return;
    stopRealtimeSync();
    try {
      realtimeDocRef = getFirebaseFirestore().doc(`users/${cloudSession.localId}/state/main`);
      realtimeStartedForUid = cloudSession.localId;
      realtimeUnsubscribe = realtimeDocRef.onSnapshot({ includeMetadataChanges: true }, (snapshot) => {
        if (!snapshot.exists) return;
        const remote = snapshot.data() || {};
        const remoteUpdatedAt = Number(remote.updatedAt || 0);
        if (remote.payload && remoteUpdatedAt > Number(state.updatedAt || 0)) {
          try {
            const incoming = JSON.parse(remote.payload);
            if (incoming?.scooter && Array.isArray(incoming?.events)) {
              applyingRemote = true;
              state = incoming;
              localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
              applyingRemote = false;
              renderAll();
              showToast('Updated live from your other device.');
            }
          } catch (error) {
            console.warn('Ignored invalid live cloud data', error);
          }
        }
        if (snapshot.metadata.hasPendingWrites) {
          setSyncStatus('syncing', 'Saving changes…');
        } else {
          cloudConfig.lastSyncedAt = Date.now();
          localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(cloudConfig));
          setSyncStatus('synced', 'Live sync active');
          renderCloudStatus();
        }
      }, (error) => {
        setSyncStatus('error', 'Live sync interrupted');
        renderCloudStatus();
        console.error('Realtime sync error', error);
      });
    } catch (error) {
      setSyncStatus('error', 'Live sync unavailable');
      console.error(error);
    }
  }

  function writeRealtimeState() {
    if (!cloudSession?.localId) return;
    if (!realtimeDocRef) startRealtimeSync();
    if (!realtimeDocRef) return syncNow();
    setSyncStatus('syncing', 'Saving changes…');
    realtimeDocRef.set({
      payload: JSON.stringify(state),
      updatedAt: Number(state.updatedAt || Date.now()),
      appVersion: APP_VERSION
    }, { merge: true }).catch((error) => {
      setSyncStatus('error', navigator.onLine ? 'Sync failed' : 'Offline—save pending');
      console.error('Realtime write failed', error);
    });
  }

  function scheduleCloudSync() {
    clearTimeout(cloudTimer);
    clearTimeout(realtimeWriteTimer);
    setSyncStatus('syncing', 'Saving changes…');
    realtimeWriteTimer = setTimeout(() => writeRealtimeState(), 350);
  }

  async function syncNow({ interactive = false, firstLogin = false } = {}) {
    if (!cloudSession || !cloudConfig.projectId || !cloudConfig.apiKey || !navigator.onLine) {
      if (cloudSession && !navigator.onLine) setSyncStatus('error', 'Offline—sync pending');
      return;
    }
    clearTimeout(cloudTimer);
    setSyncStatus('syncing', 'Syncing…');
    try {
      const token = await validIdToken();
      const remote = await fetchCloudState(token);
      let useRemote = false;
      if (remote) {
        if (firstLogin && remote.state?.events?.length) {
          // On a newly signed-in device, an existing cloud log is the source of truth.
          // No confirmation is needed because subsequent changes sync live.
          useRemote = true;
        } else {
          useRemote = remote.updatedAt > Number(state.updatedAt || 0);
        }
      }
      if (useRemote) {
        applyingRemote = true;
        state = remote.state;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        applyingRemote = false;
        renderAll();
      } else if (!remote || Number(state.updatedAt || 0) >= remote.updatedAt) {
        await uploadCloudState(token);
      }
      cloudConfig.lastSyncedAt = Date.now();
      localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(cloudConfig));
      setSyncStatus('synced', 'Live sync active');
      startRealtimeSync();
      renderCloudStatus();
      if (interactive) showToast('Live cloud sync is active.');
    } catch (error) {
      setSyncStatus('error', 'Sync failed');
      if (interactive) showToast(friendlyFirebaseError(error.message), 'error');
      console.error(error);
    }
  }

  async function cloudSignOut() {
    stopRealtimeSync();
    try {
      if (nativeFirebaseAuthentication() && isNativeAndroidApp()) await nativeFirebaseAuthentication().signOut();
      if (window.firebase?.apps?.length) await getFirebaseAuth().signOut();
    } catch (error) {
      console.warn(error);
    }
    cloudSession = null;
    localStorage.removeItem(CLOUD_SESSION_KEY);
    localStorage.removeItem(AUTH_CHOICE_KEY);
    setSyncStatus('local', 'Saved locally');
    renderCloudStatus();
    showToast('Signed out. Your local data remains on this device.');
  }

  function setSyncStatus(status, label) {
    syncState = status;
    const badge = $('#syncBadge');
    if (badge) {
      badge.className = `sync-badge ${status}`;
      badge.innerHTML = `<span></span> ${esc(label)}`;
    }
  }

  function renderCloudStatus() {
    const signedIn = Boolean(cloudSession);
    $('#cloudSignedOut').hidden = signedIn;
    $('#cloudSignedIn').hidden = !signedIn;
    const pill = $('#cloudStatusPill');
    if (signedIn) {
      pill.className = `cloud-pill ${syncState === 'error' ? 'error' : 'on'}`;
      pill.textContent = syncState === 'syncing' ? 'Saving…' : syncState === 'error' ? 'Needs attention' : 'Live';
      const providers = cloudSession.providers || [];
      const hasGoogle = providers.includes('google.com');
      const hasPassword = providers.includes('password');
      const methods = hasGoogle && hasPassword ? ' · Google + email' : hasGoogle ? ' · Google' : hasPassword ? ' · Email' : '';
      $('#cloudAccount').textContent = `${cloudSession.email || 'Firebase account'}${methods}`;
      $('#lastSynced').textContent = cloudConfig.lastSyncedAt ? `Live sync confirmed ${formatDate(new Date(cloudConfig.lastSyncedAt).toISOString(), true)}` : 'Connecting live sync…';
      $('#cloudLinkGoogle').hidden = !hasPassword || hasGoogle;
      $('#linkEmailBox').hidden = !hasGoogle || hasPassword;
      if (syncState === 'idle' || syncState === 'local') setSyncStatus('syncing', 'Connecting live sync…');
    } else {
      pill.className = 'cloud-pill off';
      pill.textContent = 'Not connected';
      setSyncStatus('local', 'Saved locally');
    }
  }

  function initializeFirebaseAuthState() {
    try {
      const auth = getFirebaseAuth();
      auth.onAuthStateChanged(async (user) => {
        if (user) {
          const firstLogin = !cloudSession || cloudSession.localId !== user.uid;
          try {
            await updateSessionFromFirebaseUser(user);
            renderCloudStatus();
            if (firstLogin && navigator.onLine) {
              await syncNow({ firstLogin: true });
              completeAuthenticatedEntry();
            }
          } catch (error) {
            console.warn('Could not restore Firebase session', error);
          }
        } else if (cloudSession?.providers?.length) {
          cloudSession = null;
          localStorage.removeItem(CLOUD_SESSION_KEY);
          localStorage.removeItem(AUTH_CHOICE_KEY);
          renderCloudStatus();
        }
      });
    } catch (error) {
      console.warn('Firebase Authentication unavailable', error);
    }
  }

  function init() {
    setupEventListeners();
    applyTheme(currentThemePreference(), { save: false });
    initializeFirebaseAuthState();
    renderAll();
    beginChargeTimerUpdates();
    initializeNativeNotificationActions();
    updatePwaInstallUI();
    const launchTarget = location.hash.replace('#', '') || 'dashboard';
    const launchAction = launchTarget === 'log-charge' ? 'chargeDialog' : launchTarget === 'update-odometer' ? 'readingDialog' : null;
    navigate(launchAction ? 'dashboard' : launchTarget);
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', async () => {
        try {
          const registration = await navigator.serviceWorker.register('sw.js');
          registration.update();
        } catch (error) {
          console.warn('Offline mode could not be prepared', error);
        }
      });
    }
    setTimeout(async () => {
      await startInitialEntryFlow();
      if (launchAction && state.events.length && !$('#welcomeDialog').open && !$('#setupDialog').open) openDialog(launchAction);
    }, 350);
  }

  init();
})();
