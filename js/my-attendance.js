// ═══════════════════════════════════════════════════════
//   My Attendance (سجل حضورك بنفسك) — Events
//   ⚡ Location Gate إجباري + Smart GPS + Anti-Spoofing
//   ⚡ محاولة فتح إعدادات الصلاحيات + مهلة أمان (مفيش تعليق)
// ═══════════════════════════════════════════════════════

import {
  collection,
  doc,
  getDoc,
  getDocs,
  addDoc,
  query,
  where
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

import {
  db,
  COLLECTIONS,
  SETTINGS_DOC
} from './firebase-config.js';

import {
  checkEventConflict
} from './conflict-checker.js';

// ═══ State ═══
let maUser = null;
let maPerson = null;
let maSettings = {};
let maEvents = [];
let maSelectedEvent = null;
let maHtml5QrCode = null;
let maIsScanning = false;
let maLastScanTime = 0;
let maUserLocation = null;
let maAvailableLocations = [];
let maAvailableEventTypes = [];
let maLocationWatchId = null;

// ═══ ⚡ Location Gate State ═══
let maLocationPermissionStatus = 'unknown';
let maGpsAvailable = false;
let maLocationGateBlocked = false;
let maGateAttemptCount = 0;
let maGlobalListenersAttached = false;
let maIpLocationCache = null;

// ═══ Constants ═══
const MA_SCAN_COOLDOWN = 2000;
const MA_GOOD_ACCURACY = 20;
const MA_FAIR_ACCURACY = 50;
const MA_MEDIUM_ACCURACY = 100;
const MA_WEAK_ACCURACY = 200;
const MA_REJECT_ACCURACY = 200;
const MA_MAX_ALLOWED_DISTANCE = 80;
const MA_MAX_RADIUS_EXPANSION = 30;
const MA_STRICT_RADIUS = false;
const MA_LOCATION_TIMEOUT = 20000;
const MA_MIN_ATTEMPTS = 3;
const MA_GATE_TIMEOUT = 8000;

// ═══ Platform Detection ═══
function detectPlatform() {
  const ua = navigator.userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  return 'desktop';
}

function isStandalonePWA() {
  return window.matchMedia('(display-mode: standalone)').matches ||
         window.navigator.standalone === true;
}

// ═══════════════════════════════════════════════════════
//   Load Page
// ═══════════════════════════════════════════════════════

async function loadMyAttendancePage(area) {
  area.innerHTML = '<div class="loading-state"><div class="spinner"></div><div>جاري التحميل...</div></div>';

  try {
    maUser = JSON.parse(localStorage.getItem('currentUser'));
    if (!maUser) {
      window.location.href = '../index.html';
      return;
    }

    const [settingsDoc, locationsSnap, eventTypesSnap] = await Promise.all([
      getDoc(doc(db, COLLECTIONS.SETTINGS, SETTINGS_DOC)),
      getDocs(collection(db, 'locations')).catch(() => ({ docs: [] })),
      getDocs(collection(db, 'eventTypes')).catch(() => ({ docs: [] }))
    ]);

    maSettings = settingsDoc.exists() ? settingsDoc.data() : {};

    maAvailableLocations = locationsSnap.docs
      ? locationsSnap.docs.map(d => ({ id: d.id, ...d.data() }))
      : [];

    maAvailableEventTypes = eventTypesSnap.docs
      ? eventTypesSnap.docs.map(d => ({ id: d.id, ...d.data() }))
      : [];

    maPerson = null;
    const personId = maUser.personId || maUser.account?.PersonID;

    if (personId) {
      const pDoc = await getDoc(doc(db, COLLECTIONS.PEOPLE, personId));
      if (pDoc.exists()) {
        maPerson = { id: pDoc.id, ...pDoc.data() };
      }
    }

    if (!maPerson && maUser.email) {
      const q = query(
        collection(db, COLLECTIONS.PEOPLE),
        where('Email', '==', maUser.email)
      );
      const snap = await getDocs(q);
      if (!snap.empty) {
        const docSnap = snap.docs[0];
        maPerson = { id: docSnap.id, ...docSnap.data() };

        maUser.personId = maPerson.id;
        localStorage.setItem('currentUser', JSON.stringify(maUser));
      }
    }

    const eventsSnap = await getDocs(collection(db, 'events'));

    maEvents = eventsSnap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(e => String(e.Status || '').toLowerCase() === 'active')
      .filter(e => getTodayOccurrence(e) !== null)
      .sort((a, b) => String(a.Time || '').localeCompare(String(b.Time || '')));

    renderMyAttendancePage(area);

  } catch (err) {
    console.error('❌ Load my-attendance error:', err);
    area.innerHTML = `<div class="placeholder-page">
      <h2>خطأ</h2>
      <p>${err.message}</p>
      <button class="btn-primary" onclick="loadMyAttendancePage(document.getElementById('contentArea'))" style="margin-top:16px;">إعادة المحاولة</button>
    </div>`;
  }
}

// ═══════════════════════════════════════════════════════
//   Render Page (with Location Gate)
// ═══════════════════════════════════════════════════════

async function renderMyAttendancePage(area) {
  const container = document.createElement('div');
  container.className = 'ma-container';
  area.innerHTML = '';
  area.appendChild(container);

  if (!maPerson) {
    container.innerHTML = `
      <div class="ma-empty">
        <div class="ma-empty-icon">👤</div>
        <h2>لا يوجد ملف شخصي</h2>
        <p>لم يتم ربط حسابك بأي شخص في النظام.</p>
        <p style="margin-top:8px;">تواصل مع المسؤول لربط حسابك.</p>
      </div>
    `;
    return;
  }

  const personStatus = String(maPerson.Status || 'active').toLowerCase();
  if (personStatus !== 'active') {
    container.innerHTML = `
      <div class="ma-empty">
        <div class="ma-empty-icon">⛔</div>
        <h2>الحساب معطل</h2>
        <p>تواصل مع المسؤول لتفعيل حسابك.</p>
      </div>
    `;
    return;
  }

  const gateResult = await checkLocationGate();

  if (gateResult.blocked) {
    renderLocationGate(container, gateResult);
    return;
  }

  renderMyAttendanceContent(container);
}

// ═══════════════════════════════════════════════════════
//   ⚡ Location Permission & GPS Gate
// ═══════════════════════════════════════════════════════

async function checkLocationPermissionStatus() {
  try {
    if (!navigator.permissions || !navigator.permissions.query) {
      return 'unknown';
    }
    const result = await navigator.permissions.query({ name: 'geolocation' });
    maLocationPermissionStatus = result.state;
    return result.state;
  } catch (e) {
    console.warn('permissions.query error:', e);
    return 'unknown';
  }
}

function testGpsAvailable() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve({ ok: false, reason: 'no_geolocation' });
      return;
    }

    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({ ok: false, reason: 'timeout' });
      }
    }, MA_GATE_TIMEOUT);

    const platform = detectPlatform();

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        maGpsAvailable = true;
        resolve({ ok: true, position: pos });
      },
      (err) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);

        let reason = 'unknown';
        if (err.code === 1) reason = 'permission_denied';
        else if (err.code === 2) reason = 'position_unavailable';
        else if (err.code === 3) reason = 'timeout';

        resolve({ ok: false, reason, err, platform });
      },
      {
        enableHighAccuracy: true,
        timeout: MA_GATE_TIMEOUT,
        maximumAge: 0
      }
    );
  });
}

async function checkLocationGate() {
  maGateAttemptCount++;

  const permissionStatus = await checkLocationPermissionStatus();

  if (permissionStatus === 'denied') {
    maLocationGateBlocked = true;
    return {
      blocked: true,
      reason: 'permission_denied',
      message: 'تم رفض صلاحية الموقع. لازم تسمح بالموقع عشان تكمل.'
    };
  }

  const gpsTest = await testGpsAvailable();

  if (gpsTest.ok) {
    const accuracy = gpsTest.position.coords.accuracy;

    if (accuracy <= MA_REJECT_ACCURACY) {
      maLocationGateBlocked = false;
      maUserLocation = {
        lat: gpsTest.position.coords.latitude,
        lng: gpsTest.position.coords.longitude,
        accuracy: gpsTest.position.coords.accuracy
      };

      console.log(`✅ Gate passed with accuracy=${Math.round(accuracy)}m (${getAccuracyLevelLabel(accuracy)})`);
      return { blocked: false, position: gpsTest.position, accuracy };
    }

    maLocationGateBlocked = true;
    return {
      blocked: true,
      reason: 'very_low_accuracy',
      message: `دقة GPS ضعيفة جداً (${Math.round(accuracy)}م). اقترب من مكان مفتوح وحاول تاني.`,
      accuracy
    };
  }

  maLocationGateBlocked = true;

  if (gpsTest.reason === 'permission_denied') {
    return {
      blocked: true,
      reason: 'permission_denied',
      message: 'تم رفض صلاحية الموقع. لازم تسمح بالموقع عشان تكمل.',
      platform: gpsTest.platform
    };
  }

  if (gpsTest.reason === 'position_unavailable') {
    return {
      blocked: true,
      reason: 'gps_off',
      message: 'الـ GPS مقفول. افتح الـ GPS من إعدادات الموبايل وحاول تاني.',
      platform: gpsTest.platform
    };
  }

  if (gpsTest.reason === 'timeout') {
    return {
      blocked: true,
      reason: 'timeout',
      message: 'تحديد الموقع أخد وقت طويل. اتأكد إن الـ GPS شغال وإنك في مكان مفتوح.',
      platform: gpsTest.platform
    };
  }

  return {
    blocked: true,
    reason: 'unknown',
    message: 'مش قادرين نحدد موقعك. تأكد من صلاحيات الموقع والـ GPS.',
    platform: gpsTest.platform
  };
}

// ═══════════════════════════════════════════════════════
//   ⚡ Render Location Gate
// ═══════════════════════════════════════════════════════

function renderLocationGate(container, gateResult) {
  const fullName = [
    maPerson.FirstName, maPerson.SecondName, maPerson.ThirdName, maPerson.FourthName
  ].filter(Boolean).join(' ');

  const platform = gateResult.platform || detectPlatform();
  const standalone = isStandalonePWA();

  let icon = '📍';
  let title = 'مطلوب صلاحية الموقع';
  let message = 'لازم تسمح بالموقع عشان تقدر تسجل حضورك.';
  let helpHtml = '';
  let showReloadBtn = false;
  let showSettingsBtn = false;

  if (gateResult.reason === 'permission_denied') {
    icon = '🚫';
    title = 'مطلوب السماح بالموقع';
    message = 'صلاحية الموقع مرفوضة. لازم تسمح بالموقع عشان تكمل.';
    showReloadBtn = true;
    showSettingsBtn = true;

    if (platform === 'ios') {
      helpHtml = `
        <div class="ma-gate-help-box">
          <strong>📱 طريقة السماح على iPhone:</strong>
          <ol>
            <li>افتح <strong>Settings</strong> (الإعدادات)</li>
            <li>روح لـ <strong>Safari</strong> → <strong>Location</strong> → <strong>Allow</strong></li>
            <li>أو <strong>Settings</strong> → <strong>Privacy & Security</strong> → <strong>Location Services</strong> → فعّلها</li>
            <li>ارجع هنا واضغط <strong>"إعادة المحاولة"</strong></li>
          </ol>
        </div>
      `;
    } else if (platform === 'android') {
      helpHtml = `
        <div class="ma-gate-help-box">
          <strong>📱 طريقة السماح على Android:</strong>
          <ol>
            <li>اضغط على أيقونة القفل 🔒 بجانب الرابط</li>
            <li>اختار <strong>Permissions</strong> أو <strong>Site settings</strong></li>
            <li>اختار <strong>Location</strong> → <strong>Allow</strong></li>
            <li>ارجع هنا واضغط <strong>"إعادة المحاولة"</strong></li>
          </ol>
          ${standalone ? `<p style="margin-top:8px;font-size:12px;">💡 PWA: Settings → Apps → التطبيق → Permissions → Location → Allow</p>` : ''}
        </div>
      `;
    } else {
      helpHtml = `
        <div class="ma-gate-help-box">
          <strong>💻 طريقة السماح:</strong>
          <ol>
            <li>اضغط على أيقونة القفل 🔒 بجانب الرابط</li>
            <li>اختار <strong>Site settings</strong> → <strong>Location</strong> → <strong>Allow</strong></li>
            <li>ارجع هنا واضغط <strong>"إعادة المحاولة"</strong></li>
          </ol>
        </div>
      `;
    }
  } else if (gateResult.reason === 'gps_off') {
    icon = '📡';
    title = 'مطلوب تشغيل الـ GPS';
    message = 'الـ GPS مقفول. افتحه من إعدادات الموبايل وحاول تاني.';
    showReloadBtn = true;
    showSettingsBtn = false;

    if (platform === 'ios') {
      helpHtml = `
        <div class="ma-gate-help-box">
          <strong>📱 طريقة فتح الـ GPS على iPhone:</strong>
          <ol>
            <li>افتح <strong>Settings</strong> → <strong>Privacy & Security</strong></li>
            <li>اختار <strong>Location Services</strong> → فعّلها</li>
            <li>ارجع هنا واضغط <strong>"إعادة المحاولة"</strong></li>
          </ol>
        </div>
      `;
    } else if (platform === 'android') {
      helpHtml = `
        <div class="ma-gate-help-box">
          <strong>📱 طريقة فتح الـ GPS على Android:</strong>
          <ol>
            <li>اسحب من فوق لتحت → Quick Settings</li>
            <li>اضغط على أيقونة <strong>Location</strong></li>
            <li>أو من <strong>Settings</strong> → <strong>Location</strong> → شغّله</li>
            <li>ارجع هنا واضغط <strong>"إعادة المحاولة"</strong></li>
          </ol>
        </div>
      `;
    } else {
      helpHtml = `
        <div class="ma-gate-help-box">
          <strong>💻 طريقة فتح الـ GPS:</strong>
          <ol>
            <li>فعّل الـ Location Services من إعدادات جهازك</li>
            <li>اضغط <strong>"إعادة المحاولة"</strong></li>
          </ol>
        </div>
      `;
    }
  } else if (gateResult.reason === 'very_low_accuracy') {
    icon = '📡';
    title = 'دقة GPS ضعيفة جداً';
    message = gateResult.message || 'اقترب من مكان مفتوح وحاول تاني.';
  } else if (gateResult.reason === 'timeout') {
    icon = '⏱️';
    title = 'تحديد الموقع أخد وقت طويل';
    message = 'اتأكد إن الـ GPS شغال وإنك في مكان مفتوح.';
  }

  let overlay = document.getElementById('maLocationGateOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'maLocationGateOverlay';
    document.body.appendChild(overlay);
  }

  const allowBtnText = gateResult.reason === 'permission_denied'
    ? '🔄 إعادة المحاولة بعد السماح'
    : '🔄 إعادة المحاولة';

  const settingsBtnHtml = showSettingsBtn ? `
    <button class="ma-gate-btn secondary" onclick="openSiteLocationSettings()">
      🔒 فتح إعدادات الموقع
    </button>
  ` : '';

  const reloadBtnHtml = showReloadBtn ? `
    <button class="ma-gate-btn secondary" onclick="location.reload()">
      🔄 إعادة تحميل الصفحة
    </button>
  ` : '';

  overlay.innerHTML = `
    <div class="ma-location-gate-fullscreen">
      <div class="ma-location-gate-card">
        <div class="ma-location-gate-icon">${icon}</div>
        <h2>${title}</h2>
        <p>${escapeHtml(message)}</p>

        ${helpHtml}

        <div class="ma-location-gate-actions">
          <button class="ma-gate-btn primary" id="maGateAllowBtn" onclick="requestLocationPermission()">
            ${allowBtnText}
          </button>
          ${settingsBtnHtml}
          ${reloadBtnHtml}
        </div>

        <div class="ma-gate-user">👤 ${escapeHtml(fullName)}</div>
      </div>
    </div>
  `;

  overlay.style.display = 'flex';
  document.body.classList.add('ma-gate-active');

  lockEverythingExceptGate();
  attachGlobalBlockListeners();
}

// ═══════════════════════════════════════════════════════
//   ⚡ محاولة فتح إعدادات الموقع (Site Settings)
// ═══════════════════════════════════════════════════════

window.openSiteLocationSettings = function() {
  const platform = detectPlatform();
  const standalone = isStandalonePWA();

  // ═══ لو Android Chrome ═══
  if (platform === 'android' && !standalone) {
    try {
      window.open('chrome://settings/content/location', '_blank');
    } catch (e) {}

    setTimeout(() => {
      alert(
        'لو الإعدادات مفتحتش تلقائيًا:\n\n' +
        '1. اضغط على أيقونة القفل 🔒 بجانب رابط الموقع\n' +
        '2. اختار Permissions أو Site settings\n' +
        '3. Location → Allow\n' +
        '4. ارجع هنا واضغط "إعادة المحاولة"'
      );
    }, 300);
    return;
  }

  // ═══ لو iOS Safari ═══
  if (platform === 'ios') {
    alert(
      '📱 على iPhone:\n\n' +
      '1. Settings → Safari → Location → Allow\n' +
      'أو:\n' +
      'Settings → Privacy & Security → Location Services → فعّلها\n\n' +
      'بعد السماح، ارجع هنا واضغط "إعادة المحاولة".'
    );
    return;
  }

  // ═══ Desktop / PWA ═══
  alert(
    '🔒 طريقة السماح بالموقع:\n\n' +
    '1. اضغط على أيقونة القفل 🔒 بجانب الرابط\n' +
    '2. Site settings → Location → Allow\n' +
    '3. ارجع هنا واضغط "إعادة المحاولة"'
  );
};

// ═══════════════════════════════════════════════════════
//   ⚡ Lock Everything Except Gate
// ═══════════════════════════════════════════════════════

function lockEverythingExceptGate() {
  document.querySelectorAll('button, a, input, select, textarea').forEach(el => {
    if (el.closest('#maLocationGateOverlay')) return;
    el.style.pointerEvents = 'none';
    el.style.opacity = '0.5';
    el.disabled = true;
  });

  const sidebar = document.querySelector('.sidebar, #sidebar, nav.sidebar');
  if (sidebar) {
    sidebar.style.pointerEvents = 'none';
    sidebar.style.opacity = '0.3';
  }

  const header = document.querySelector('.topbar, .header, header');
  if (header) {
    header.style.pointerEvents = 'none';
    header.style.opacity = '0.3';
  }
}

function attachGlobalBlockListeners() {
  if (maGlobalListenersAttached) return;
  maGlobalListenersAttached = true;

  document.addEventListener('click', (e) => {
    const overlay = document.getElementById('maLocationGateOverlay');
    if (!overlay || overlay.style.display === 'none') return;

    if (e.target.closest('#maLocationGateOverlay')) return;

    e.preventDefault();
    e.stopPropagation();
    ensureGateButtonVisible();
  }, true);

  document.addEventListener('touchstart', (e) => {
    const overlay = document.getElementById('maLocationGateOverlay');
    if (!overlay || overlay.style.display === 'none') return;

    if (e.target.closest('#maLocationGateOverlay')) return;

    e.preventDefault();
    e.stopPropagation();
    ensureGateButtonVisible();
  }, { capture: true, passive: false });

  document.addEventListener('keydown', (e) => {
    const overlay = document.getElementById('maLocationGateOverlay');
    if (!overlay || overlay.style.display === 'none') return;

    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

function ensureGateButtonVisible() {
  const overlay = document.getElementById('maLocationGateOverlay');
  if (!overlay) return;

  if (!document.getElementById('maGateAllowBtn')) {
    const container = document.querySelector('.ma-container');
    if (container) {
      renderLocationGate(container, {
        blocked: true,
        reason: 'unknown',
        message: 'اضغط على الزرار عشان تحاول تسمح بالموقع.'
      });
    }
  }
}

// ═══════════════════════════════════════════════════════
//   ⚡ Request Location Permission (مع مهلة أمان)
// ═══════════════════════════════════════════════════════

window.requestLocationPermission = async function() {
  const overlay = document.getElementById('maLocationGateOverlay');
  if (!overlay) return;

  overlay.innerHTML = `
    <div class="ma-location-gate-fullscreen">
      <div class="ma-location-gate-card">
        <div class="ma-location-gate-icon">⏳</div>
        <h2>جاري طلب صلاحية الموقع...</h2>
        <p>وافق على طلب المتصفح عشان نكمل.</p>
        <div class="ma-location-gate-spinner"></div>
      </div>
    </div>
  `;

  let finished = false;

  const safetyTimer = setTimeout(() => {
    if (finished) return;
    finished = true;

    const container = document.querySelector('.ma-container');
    if (container) {
      renderLocationGate(container, {
        blocked: true,
        reason: 'permission_denied',
        message: 'المتصفح مش قادر يطلب الصلاحية تاني. اتبع التعليمات تحت عشان تسمح بالموقع.'
      });
    }
  }, MA_GATE_TIMEOUT + 2000);

  try {
    const gateResult = await checkLocationGate();

    if (finished) return;
    finished = true;
    clearTimeout(safetyTimer);

    if (gateResult.blocked) {
      const container = document.querySelector('.ma-container');
      if (container) renderLocationGate(container, gateResult);
      return;
    }

    hideLocationGateOverlay();

    const container = document.querySelector('.ma-container');
    if (container) renderMyAttendanceContent(container);

  } catch (err) {
    if (finished) return;
    finished = true;
    clearTimeout(safetyTimer);

    const container = document.querySelector('.ma-container');
    if (container) {
      renderLocationGate(container, {
        blocked: true,
        reason: 'unknown',
        message: 'حدث خطأ أثناء طلب الموقع. حاول مرة أخرى.'
      });
    }
  }
};

function hideLocationGateOverlay() {
  const overlay = document.getElementById('maLocationGateOverlay');
  if (overlay) {
    overlay.style.display = 'none';
    overlay.innerHTML = '';
  }

  document.body.classList.remove('ma-gate-active');

  document.querySelectorAll('button, a, input, select, textarea').forEach(el => {
    el.style.pointerEvents = 'auto';
    el.style.opacity = '1';
    el.disabled = false;
  });

  const sidebar = document.querySelector('.sidebar, #sidebar, nav.sidebar');
  if (sidebar) {
    sidebar.style.pointerEvents = 'auto';
    sidebar.style.opacity = '1';
  }

  const header = document.querySelector('.topbar, .header, header');
  if (header) {
    header.style.pointerEvents = 'auto';
    header.style.opacity = '1';
  }
}

// ═══════════════════════════════════════════════════════
//   ⚡ Smart Accuracy & Radius
// ═══════════════════════════════════════════════════════

function getAccuracyLevel(accuracy) {
  const acc = Number(accuracy) || 0;
  if (acc <= MA_GOOD_ACCURACY) return 'good';
  if (acc <= MA_FAIR_ACCURACY) return 'fair';
  if (acc <= MA_MEDIUM_ACCURACY) return 'medium';
  if (acc <= MA_WEAK_ACCURACY) return 'weak';
  return 'rejected';
}

function getAccuracyLevelLabel(accuracy) {
  const level = getAccuracyLevel(accuracy);
  const labels = {
    'good': '🟢 ممتاز',
    'fair': '🟢 كويس',
    'medium': '🟡 متوسط',
    'weak': '🟠 ضعيف',
    'rejected': '🔴 ضعيف جداً'
  };
  return labels[level] || '❓';
}

function getAdjustedRadius(baseRadius, accuracy, strictMode = false) {
  const acc = Number(accuracy) || 0;

  if (strictMode) {
    return acc <= MA_GOOD_ACCURACY ? baseRadius : null;
  }

  if (acc <= MA_GOOD_ACCURACY) return baseRadius;
  if (acc <= MA_FAIR_ACCURACY) return baseRadius + Math.min(10, MA_MAX_RADIUS_EXPANSION);
  if (acc <= MA_MEDIUM_ACCURACY) return baseRadius + Math.min(20, MA_MAX_RADIUS_EXPANSION);
  if (acc <= MA_WEAK_ACCURACY) return baseRadius + Math.min(30, MA_MAX_RADIUS_EXPANSION);

  return null;
}

// ═══════════════════════════════════════════════════════
//   ⚡ GPS Spoofing Detection
// ═══════════════════════════════════════════════════════

async function checkGpsSpoofing(gpsLat, gpsLng, accuracy) {
  if (Number(accuracy) === 0) {
    return { suspicious: true, reason: 'accuracy_zero' };
  }

  try {
    if (!maIpLocationCache) {
      const res = await fetch('https://ipapi.co/json/', { cache: 'no-store' });
      if (!res.ok) return { suspicious: false };
      maIpLocationCache = await res.json();
    }

    if (maIpLocationCache && maIpLocationCache.latitude && maIpLocationCache.longitude) {
      const ipDistance = getDistance(
        gpsLat, gpsLng,
        maIpLocationCache.latitude, maIpLocationCache.longitude
      );

      if (ipDistance > 100000) {
        return {
          suspicious: true,
          reason: 'ip_mismatch',
          ipDistance: Math.round(ipDistance / 1000)
        };
      }
    }
  } catch (e) {
    console.warn('IP check failed:', e);
  }

  return { suspicious: false };
}

// ═══════════════════════════════════════════════════════
//   ⚡ Render My Attendance Content
// ═══════════════════════════════════════════════════════

function renderMyAttendanceContent(container) {
  const fullName = [
    maPerson.FirstName, maPerson.SecondName, maPerson.ThirdName, maPerson.FourthName
  ].filter(Boolean).join(' ');

  if (maEvents.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;margin-bottom:20px;">
        <h2 style="color:var(--text);margin-bottom:6px;">مرحبًا ${escapeHtml(fullName)}</h2>
      </div>
      <div class="ma-empty">
        <div class="ma-empty-icon">📅</div>
        <h2>لا يوجد أحداث مجدولة اليوم</h2>
        <p>سيظهر هنا الأحداث فور إضافتها، أو عُد غدًا.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div style="text-align:center;margin-bottom:20px;">
      <h2 style="color:var(--text);margin-bottom:6px;">مرحبًا ${escapeHtml(fullName)}</h2>
      <p style="color:var(--text-muted);font-size:14px;">سجّل حضورك بمسح QR النظام</p>
    </div>

    <div class="ma-step">
      <div class="ma-step-title">
        <span class="step-num">1</span>
        <span>اختر الحدث</span>
      </div>

      <select id="maEventSelect" class="ma-select">
        <option value="">-- اختر الحدث --</option>
        ${maEvents.map(e => {
          const endTime = getEventEndTime(e);
          const eventType = maAvailableEventTypes.find(t => t.id === e.EventTypeID);
          const typeIcon = eventType ? (eventType.Icon || '📅') : '📅';
          const continuationMark = e._isContinuation ? ' ⬅️ مستمر' : '';
          return `<option value="${e.id}">${typeIcon} ${escapeHtml(e.Title || '')} — ${e.Time || ''} - ${endTime}${continuationMark}</option>`;
        }).join('')}
      </select>

      <div id="maEventInfo" class="ma-meeting-info" style="display:none;"></div>
    </div>

    <div class="ma-step" id="maScanStep" style="display:none;">
      <div class="ma-step-title">
        <span class="step-num">2</span>
        <span>امسح QR النظام</span>
      </div>

      <p style="font-size:14px;color:var(--text-muted);margin-bottom:14px;line-height:1.6;">
        وجّه كاميرا الموبايل نحو QR المعلّق في المكان. تأكد من وجودك في نطاق المكان المسموح.
      </p>

      <button id="maScanBtn" class="ma-action-btn" disabled>
        📷 تشغيل الكاميرا
      </button>

      <div id="maLocationStatus" class="ma-location-status">
        <span class="dot"></span>
        <span>جاري التحقق من الموقع...</span>
      </div>
    </div>
  `;

  setupMyAttendanceEvents();
  checkLocation();
}

// ═══════════════════════════════════════════════════════
//   Events
// ═══════════════════════════════════════════════════════

function setupMyAttendanceEvents() {
  const select = document.getElementById('maEventSelect');
  const scanBtn = document.getElementById('maScanBtn');

  if (select) {
    select.onchange = () => {
      const eventId = select.value;

      if (!eventId) {
        maSelectedEvent = null;
        const info = document.getElementById('maEventInfo');
        const scanStep = document.getElementById('maScanStep');
        if (info) info.style.display = 'none';
        if (scanStep) scanStep.style.display = 'none';
        return;
      }

      maSelectedEvent = maEvents.find(e => e.id === eventId);
      if (maSelectedEvent) {
        renderEventInfo();
        const scanStep = document.getElementById('maScanStep');
        if (scanStep) scanStep.style.display = 'block';

        checkLocation();
      }
    };
  }

  if (scanBtn) {
    scanBtn.onclick = () => openScanner();
  }
}

// ═══════════════════════════════════════════════════════
//   Event Info
// ═══════════════════════════════════════════════════════

function renderEventInfo() {
  const info = document.getElementById('maEventInfo');
  if (!info || !maSelectedEvent) return;

  const type = String(maSelectedEvent.Type || 'once').toLowerCase();
  const endTime = getEventEndTime(maSelectedEvent);

  const eventType = maAvailableEventTypes.find(t => t.id === maSelectedEvent.EventTypeID);
  const eventTypeText = eventType ? `${eventType.Icon || '📅'} ${eventType.Name}` : '';

  let dayText = '';
  if (type === 'weekly') {
    const days = {Sunday:'الأحد',Monday:'الاثنين',Tuesday:'الثلاثاء',Wednesday:'الأربعاء',Thursday:'الخميس',Friday:'الجمعة',Saturday:'السبت'};
    dayText = 'كل ' + (days[maSelectedEvent.DayOfWeek] || '');
    if (maSelectedEvent._isContinuation) {
      dayText += ' (مستمر من اليوم السابق ⬅️)';
    }
  } else {
    dayText = maSelectedEvent.StartDate || maSelectedEvent.Date || '';
    if (maSelectedEvent.EndDate && maSelectedEvent.EndDate !== (maSelectedEvent.StartDate || maSelectedEvent.Date)) {
      dayText += ` → ${maSelectedEvent.EndDate}`;
    }
  }

  const isOpen = isEventOpenNow(maSelectedEvent);
  const timeStatus = isOpen
    ? { class: 'status-open', icon: '🟢', text: 'الحضور مفتوح الآن' }
    : { class: 'status-closed', icon: '🔴', text: 'الحضور مغلق حالياً' };

  const locMode = String(maSelectedEvent.LocationMode || 'any').toLowerCase();
  let locText = '';

  if (locMode === 'any') {
    locText = 'أي مكان مسجل';
  } else {
    const ids = Array.isArray(maSelectedEvent.LocationIds) ? maSelectedEvent.LocationIds : [];
    const names = ids.map(id => {
      const loc = maAvailableLocations.find(l => l.id === id);
      return loc ? loc.Name : null;
    }).filter(Boolean);

    locText = names.length > 0 ? names.join(' • ') : 'لم يتم تحديد أماكن';
  }

  info.innerHTML = `
    ${eventTypeText ? `
      <div class="ma-info-row">
        <span class="icon">📋</span>
        <span>${escapeHtml(eventTypeText)}</span>
      </div>
    ` : ''}
    <div class="ma-info-row">
      <span class="icon">${type === 'weekly' ? '🔄' : '📅'}</span>
      <span>${dayText}</span>
    </div>
    <div class="ma-info-row">
      <span class="icon">🕐</span>
      <span>${maSelectedEvent.Time || ''} - ${endTime}</span>
    </div>
    <div class="ma-info-row">
      <span class="icon">📍</span>
      <span>${escapeHtml(locText)}</span>
    </div>
    <div class="ma-info-row">
      <span class="icon">${timeStatus.icon}</span>
      <span class="${timeStatus.class}">${timeStatus.text}</span>
    </div>
  `;
  info.style.display = 'block';
}

// ═══════════════════════════════════════════════════════
//   ⚡ Check Location
// ═══════════════════════════════════════════════════════

function checkLocation() {
  const statusEl = document.getElementById('maLocationStatus');
  if (!statusEl) return;

  const locationEnabled = maSettings.LocationEnabled !== false;

  if (!locationEnabled) {
    statusEl.className = 'ma-location-status valid';
    statusEl.innerHTML = '<span class="dot"></span><span>التحقق من الموقع غير مفعّل</span>';
    updateScanButton();
    return;
  }

  if (!navigator.geolocation) {
    statusEl.className = 'ma-location-status invalid';
    statusEl.innerHTML = '<span class="dot"></span><span>متصفحك لا يدعم تحديد الموقع</span>';
    updateScanButton();
    return;
  }

  if (maUserLocation && maUserLocation.lat && maUserLocation.lng) {
    console.log('✅ Using location from gate:', maUserLocation);
    displayLocationStatus(statusEl, maUserLocation);
    updateScanButton();
    return;
  }

  stopLocationWatch();

  statusEl.className = 'ma-location-status checking';
  statusEl.innerHTML = '<span class="dot"></span><span>📡 جاري تحديد الموقع بدقة...</span>';

  let attempts = 0;
  let bestPosition = null;
  let bestAccuracy = Infinity;
  let resolved = false;

  const startTime = Date.now();

  maLocationWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      if (resolved) return;

      attempts++;
      const accuracy = pos.coords.accuracy;
      const elapsed = Date.now() - startTime;

      console.log(`📍 Location attempt ${attempts}: accuracy=${Math.round(accuracy)}m`);

      if (accuracy < bestAccuracy) {
        bestAccuracy = accuracy;
        bestPosition = pos;
      }

      const shouldStop =
        accuracy <= MA_GOOD_ACCURACY ||
        elapsed >= MA_LOCATION_TIMEOUT ||
        (attempts >= MA_MIN_ATTEMPTS && accuracy <= MA_REJECT_ACCURACY);

      if (shouldStop) {
        resolved = true;
        stopLocationWatch();
        finalizeLocationCheck(bestPosition, statusEl);
      } else {
        statusEl.className = 'ma-location-status checking';
        statusEl.innerHTML = `<span class="dot"></span><span>📡 تحسين الدقة... (${Math.round(accuracy)}م)</span>`;
      }
    },
    (err) => {
      if (resolved) return;

      if (bestPosition) {
        resolved = true;
        stopLocationWatch();
        finalizeLocationCheck(bestPosition, statusEl);
        return;
      }

      resolved = true;
      stopLocationWatch();

      let msg = 'فشل تحديد الموقع';
      if (err.code === 1) msg = 'لم تسمح بالوصول للموقع';
      else if (err.code === 2) msg = 'الموقع غير متاح';
      else if (err.code === 3) msg = 'انتهت مهلة تحديد الموقع';

      statusEl.className = 'ma-location-status invalid';
      statusEl.innerHTML = `<span class="dot"></span><span>❌ ${msg}</span>`;
      updateScanButton();
    },
    {
      enableHighAccuracy: true,
      timeout: MA_LOCATION_TIMEOUT,
      maximumAge: 0
    }
  );

  setTimeout(() => {
    if (resolved) return;
    resolved = true;
    stopLocationWatch();
    if (bestPosition) {
      finalizeLocationCheck(bestPosition, statusEl);
    } else {
      statusEl.className = 'ma-location-status invalid';
      statusEl.innerHTML = '<span class="dot"></span><span>❌ انتهت المهلة</span>';
      updateScanButton();
    }
  }, MA_LOCATION_TIMEOUT);
}

function stopLocationWatch() {
  if (maLocationWatchId !== null) {
    navigator.geolocation.clearWatch(maLocationWatchId);
    maLocationWatchId = null;
  }
}

function finalizeLocationCheck(position, statusEl) {
  if (!position) {
    statusEl.className = 'ma-location-status invalid';
    statusEl.innerHTML = '<span class="dot"></span><span>❌ فشل تحديد الموقع</span>';
    updateScanButton();
    return;
  }

  maUserLocation = {
    lat: position.coords.latitude,
    lng: position.coords.longitude,
    accuracy: position.coords.accuracy
  };

  displayLocationStatus(statusEl, maUserLocation);
  updateScanButton();
}

function displayLocationStatus(statusEl, loc) {
  const accuracy = Math.round(loc.accuracy || 0);
  const level = getAccuracyLevel(accuracy);
  const levelLabel = getAccuracyLevelLabel(accuracy);

  if (accuracy > MA_REJECT_ACCURACY) {
    statusEl.className = 'ma-location-status invalid';
    statusEl.innerHTML = `<span class="dot"></span><span>⚠️ دقة GPS ضعيفة جداً (${accuracy}م). اقترب من مكان مفتوح وحاول مجددًا.</span>`;
    return;
  }

  const check = validateLocation(loc);

  if (check.valid) {
    const locName = check.location ? check.location.Name : '';
    const distStr = check.distance ? ` (${Math.round(check.distance)}م)` : '';
    const accStr = ` [دقة: ${accuracy}م]`;

    let statusClass = 'valid';
    if (level === 'medium' || level === 'weak') statusClass = 'warning';

    let adjustedNote = '';
    if (check.isAdjusted) {
      adjustedNote = `<br><span style="font-size:12px;color:#f59e0b;">⚠️ GPS ${levelLabel} — تم توسيع النطاق لـ ${Math.round(check.adjustedRadius)}م</span>`;
    }

    statusEl.className = `ma-location-status ${statusClass}`;
    statusEl.innerHTML = `
      <span class="dot"></span>
      <span>${levelLabel} — داخل النطاق${locName ? ' — ' + escapeHtml(locName) : ''}${distStr}${accStr}</span>
      ${adjustedNote}
    `;
  } else {
    statusEl.className = 'ma-location-status invalid';

    let reasonText = 'أنت خارج النطاق المسموح';
    if (check.reason === 'no_locations') reasonText = 'الحدث غير مرتبط بأماكن';
    else if (check.reason === 'very_low_accuracy') reasonText = `دقة GPS ضعيفة جداً (${accuracy}م)`;
    else if (check.reason === 'out_of_range') {
      reasonText = `أنت على بعد ${check.distance ? Math.round(check.distance) + ' متر' : 'بعيد'} من المكان — اقترب أكتر`;
    }

    statusEl.innerHTML = `<span class="dot"></span><span>❌ ${reasonText}</span>`;
  }
}

// ═══════════════════════════════════════════════════════
//   Validate Location
// ═══════════════════════════════════════════════════════

function validateLocation(loc) {
  const locationEnabled = maSettings.LocationEnabled !== false;
  if (!locationEnabled) return { valid: true, location: null };

  if (!maSelectedEvent) {
    return { valid: false, location: null, reason: 'no_event' };
  }

  const accuracy = Number(loc.accuracy) || 0;
  const strictMode = maSettings.StrictLocationMode === true;

  if (accuracy > MA_REJECT_ACCURACY) {
    return { valid: false, location: null, reason: 'very_low_accuracy', accuracy };
  }

  const allowedLocations = getAllowedLocationsForEvent(maSelectedEvent);
  if (allowedLocations.length === 0) {
    return { valid: false, location: null, reason: 'no_locations' };
  }

  let bestMatch = null;
  let bestDistance = Infinity;
  let bestAdjustedRadius = null;

  for (const targetLoc of allowedLocations) {
    const distance = getDistance(loc.lat, loc.lng, targetLoc.Lat, targetLoc.Lng);
    const baseRadius = MA_STRICT_RADIUS
      ? (targetLoc.Radius || 4)
      : ((targetLoc.Radius || 4) + (targetLoc.Tolerance || 15));
    const adjustedRadius = getAdjustedRadius(baseRadius, accuracy, strictMode);

    if (adjustedRadius === null) continue;

    if (distance <= adjustedRadius) {
      if (distance < bestDistance) {
        bestDistance = distance;
        bestMatch = targetLoc;
        bestAdjustedRadius = adjustedRadius;
      }
    }
  }

  if (bestMatch) {
    const level = getAccuracyLevel(accuracy);
    const levelLabel = getAccuracyLevelLabel(accuracy);
    return {
      valid: true,
      location: bestMatch,
      distance: bestDistance,
      accuracy,
      level,
      levelLabel,
      adjustedRadius: bestAdjustedRadius,
      isAdjusted: bestAdjustedRadius !== null && accuracy > MA_GOOD_ACCURACY && !strictMode
    };
  }

  return { valid: false, location: null, reason: 'out_of_range', accuracy };
}

function getAllowedLocationsForEvent(event) {
  const mode = String(event.LocationMode || 'any').toLowerCase();
  if (mode === 'any') return maAvailableLocations;

  const ids = Array.isArray(event.LocationIds) ? event.LocationIds : [];
  if (ids.length === 0) return [];
  return maAvailableLocations.filter(loc => ids.includes(loc.id));
}

function getDistance(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const φ1 = lat1 * Math.PI / 180;
  const φ2 = lat2 * Math.PI / 180;
  const Δφ = (lat2 - lat1) * Math.PI / 180;
  const Δλ = (lon2 - lon1) * Math.PI / 180;

  const a = Math.sin(Δφ/2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ/2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

  return R * c;
}

// ═══════════════════════════════════════════════════════
//   Scan Button State
// ═══════════════════════════════════════════════════════

function updateScanButton() {
  const btn = document.getElementById('maScanBtn');
  if (!btn) return;

  const locationEnabled = maSettings.LocationEnabled !== false;
  const isOpen = isEventOpenNow(maSelectedEvent);

  let canScan = true;
  let reason = '';

  if (!maSelectedEvent) {
    canScan = false;
    reason = 'اختر حدث أولاً';
  } else if (!isOpen) {
    canScan = false;
    reason = 'الحضور مغلق حالياً';
  } else if (locationEnabled) {
    if (!maUserLocation) {
      canScan = false;
      reason = 'جاري التحقق من الموقع...';
    } else {
      const accuracy = Number(maUserLocation.accuracy) || 0;

      if (accuracy > MA_REJECT_ACCURACY) {
        canScan = false;
        reason = `دقة GPS ضعيفة جداً (${Math.round(accuracy)}م)`;
      } else {
        const check = validateLocation(maUserLocation);
        if (!check.valid) {
          canScan = false;
          if (check.reason === 'no_locations') reason = 'الحدث غير مرتبط بأماكن';
          else if (check.reason === 'very_low_accuracy') reason = `دقة GPS ضعيفة جداً`;
          else if (check.reason === 'out_of_range') reason = 'أنت خارج نطاق الأماكن';
          else reason = 'الموقع غير صالح';
        }
      }
    }
  }

  btn.disabled = !canScan;

  if (canScan) {
    const accuracy = Number(maUserLocation?.accuracy) || 0;
    const level = getAccuracyLevel(accuracy);
    if (level === 'medium' || level === 'weak') {
      btn.innerHTML = `📷 تشغيل الكاميرا ${getAccuracyLevelLabel(accuracy)} (${Math.round(accuracy)}م)`;
    } else {
      btn.innerHTML = '📷 تشغيل الكاميرا';
    }
  } else {
    btn.innerHTML = `⛔ ${reason}`;
  }
}

// ═══════════════════════════════════════════════════════
//   Scanner
// ═══════════════════════════════════════════════════════

async function openScanner() {
  if (!maSelectedEvent) { alert('اختر حدث أولاً'); return; }
  if (!isEventOpenNow(maSelectedEvent)) { alert('الحضور مغلق حالياً'); return; }

  const locationEnabled = maSettings.LocationEnabled !== false;
  if (locationEnabled) {
    if (!maUserLocation) { alert('جاري التحقق من الموقع، انتظر قليلاً'); return; }

    const accuracy = Number(maUserLocation.accuracy) || 0;
    if (accuracy > MA_REJECT_ACCURACY) {
      alert(`دقة GPS ضعيفة جداً (${Math.round(accuracy)} متر). اقترب من المكان وحاول مرة أخرى.`);
      return;
    }

    const check = validateLocation(maUserLocation);
    if (!check.valid) {
      alert('أنت خارج نطاق الأماكن المسموحة. اقترب من المكان وحاول مرة أخرى.');
      return;
    }
  }

  let scannerView = document.getElementById('maScannerView');
  if (!scannerView) {
    scannerView = document.createElement('div');
    scannerView.id = 'maScannerView';
    scannerView.className = 'ma-scanner-view';
    document.body.appendChild(scannerView);
  }

  scannerView.innerHTML = `
    <div class="ma-scanner-header">
      <h2>📷 امسح QR النظام</h2>
      <button class="ma-scanner-close" onclick="closeMyAttendanceScanner()">✕</button>
    </div>
    <div class="ma-scanner-body">
      <div id="maQrReader"></div>
      <div class="ma-scanner-hint">وجّه الكاميرا نحو QR المعلّق</div>
    </div>
  `;

  scannerView.style.display = 'flex';

  try {
    maHtml5QrCode = new Html5Qrcode('maQrReader');

    await maHtml5QrCode.start(
      { facingMode: 'environment' },
      {
        fps: 10,
        qrbox: (w, h) => {
          const min = Math.min(w, h);
          const size = Math.floor(min * 0.7);
          return { width: size, height: size };
        },
        aspectRatio: 1.0
      },
      onScanSuccess,
      () => {}
    );

    maIsScanning = true;
  } catch (err) {
    console.error('Camera error:', err);
    alert('تعذّر تشغيل الكاميرا: ' + (err.message || err));
    closeMyAttendanceScanner();
  }
}

async function onScanSuccess(decodedText) {
  const now = Date.now();
  if (now - maLastScanTime < MA_SCAN_COOLDOWN) return;
  maLastScanTime = now;

  if (maHtml5QrCode && maIsScanning) {
    try { await maHtml5QrCode.pause(true); } catch (e) {}
  }

  await processScan(decodedText);
}

// ═══════════════════════════════════════════════════════
//   Process Scan
// ═══════════════════════════════════════════════════════

async function processScan(scannedText) {
  try {
    if (!maPerson) {
      return showResult('error', 'لا يوجد ملف شخصي', 'تواصل مع المسؤول.');
    }

    if (String(maPerson.Status || '').toLowerCase() !== 'active') {
      return showResult('error', 'حساب معطل', 'تواصل مع المسؤول.');
    }

    if (!maSelectedEvent) {
      return showResult('error', 'لا يوجد حدث', 'اختر حدث أولاً.');
    }

    const occurrenceDate = getTodayOccurrence(maSelectedEvent);
    if (!occurrenceDate) {
      return showResult('error', 'لا يوجد موعد اليوم', 'لا يوجد حدث مجدول اليوم.');
    }

    const cancelled = maSelectedEvent.CanceledOccurrences || [];
    if (cancelled.includes(occurrenceDate)) {
      return showResult('error', 'الموعد ملغي', 'تم إلغاء هذا الموعد.');
    }

    if (!isEventOpenNow(maSelectedEvent)) {
      return showResult('error', 'الحضور مغلق', 'وقت التسجيل انتهى.');
    }

    const allowedLocations = getAllowedLocationsForEvent(maSelectedEvent);
    if (allowedLocations.length === 0) {
      return showResult('error', 'الحدث غير مرتبط بأماكن', 'تواصل مع المسؤول.');
    }

    const scannedLocation = allowedLocations.find(loc => loc.QRCode === scannedText);
    if (!scannedLocation) {
      return showResult('error', 'QR غير صالح', 'هذا QR ليس من الأماكن المسموحة لهذا الحدث.');
    }

    const locationEnabled = maSettings.LocationEnabled !== false;
    let finalCheck = null;
    let finalDistance = null;
    let finalAdjustedRadius = null;
    let suspiciousFlag = false;
    let suspiciousReason = null;

    if (locationEnabled) {
      if (!maUserLocation) {
        return showResult('error', 'لم يتم تحديد الموقع', 'اسمح بالوصول للموقع وحاول مرة أخرى.');
      }

      const accuracy = Number(maUserLocation.accuracy) || 0;

      if (accuracy > MA_REJECT_ACCURACY) {
        return showResult(
          'error',
          'دقة GPS ضعيفة جداً',
          `دقة الموقع ${Math.round(accuracy)} متر. اقترب من مكان مفتوح وحاول مرة أخرى.`
        );
      }

      const strictMode = maSettings.StrictLocationMode === true;
      const distance = getDistance(
        maUserLocation.lat,
        maUserLocation.lng,
        scannedLocation.Lat,
        scannedLocation.Lng
      );

      const baseRadius = MA_STRICT_RADIUS
        ? (scannedLocation.Radius || 4)
        : ((scannedLocation.Radius || 4) + (scannedLocation.Tolerance || 15));

      const adjustedRadius = getAdjustedRadius(baseRadius, accuracy, strictMode);

      if (adjustedRadius === null) {
        return showResult(
          'error',
          strictMode ? '🔒 الوضع الصارم' : 'دقة GPS ضعيفة جداً',
          strictMode
            ? `الوضع الصارم يتطلب دقة GPS عالية (≤ ${MA_GOOD_ACCURACY}م). دقتك الحالية: ${Math.round(accuracy)}م.`
            : `دقة الموقع ${Math.round(accuracy)} متر. اقترب من مكان مفتوح وحاول مرة أخرى.`
        );
      }

      if (distance > MA_MAX_ALLOWED_DISTANCE) {
        return showResult(
          'error',
          'خارج النطاق',
          `أنت على بعد ${Math.round(distance)} متر من "${scannedLocation.Name}". أقصى مسافة مسموحة ${MA_MAX_ALLOWED_DISTANCE} متر.`
        );
      }

      if (distance > adjustedRadius) {
        return showResult(
          'error',
          'خارج النطاق',
          `أنت على بعد ${Math.round(distance)} متر من "${scannedLocation.Name}". النطاق المسموح ${Math.round(adjustedRadius)} متر.`
        );
      }

      const spoofCheck = await checkGpsSpoofing(
        maUserLocation.lat,
        maUserLocation.lng,
        accuracy
      );

      if (spoofCheck.suspicious) {
        suspiciousFlag = true;
        suspiciousReason = spoofCheck.reason;
      }

      finalCheck = {
        accuracy,
        level: getAccuracyLevel(accuracy),
        levelLabel: getAccuracyLevelLabel(accuracy),
        isAdjusted: accuracy > MA_GOOD_ACCURACY && !strictMode
      };
      finalDistance = Math.round(distance);
      finalAdjustedRadius = Math.round(adjustedRadius);
    }

    const conflictCheck = await checkEventConflict(
      maPerson.id,
      maSelectedEvent.id,
      occurrenceDate,
      maSelectedEvent
    );

    if (conflictCheck.hasConflict) {
      const conflict = conflictCheck.conflicts[0];
      return showResult(
        'error',
        '⚠️ تعارض في المواعيد',
        `عندك تسجيل في "${conflict.eventTitle}" (${conflict.time} - ${conflict.endTime}) — نفس الوقت.`
      );
    }

    const isDup = await checkAlreadyRegistered(maPerson.id, maSelectedEvent.id, occurrenceDate);
    if (isDup) {
      return showResult('error', 'مسجّل بالفعل', 'سجّلت حضورك مسبقاً لهذا الحدث.');
    }

    await addDoc(collection(db, COLLECTIONS.ATTENDANCE), {
      PersonID: maPerson.id,
      PersonName: [maPerson.FirstName, maPerson.SecondName, maPerson.ThirdName, maPerson.FourthName].filter(Boolean).join(' '),
      EventID: maSelectedEvent.id,
      EventTitle: maSelectedEvent.Title || '',
      EventTypeID: maSelectedEvent.EventTypeID || '',
      OccurrenceDate: occurrenceDate,
      ScanTime: new Date().toISOString(),
      Status: 'present',
      ScannerEmail: maUser.email,
      ScannerName: maUser.name || maUser.email,
      Method: 'self',
      Location: {
        id: scannedLocation.id,
        name: scannedLocation.Name,
        lat: maUserLocation?.lat || null,
        lng: maUserLocation?.lng || null,
        accuracy: maUserLocation?.accuracy || null,
        baseRadius: Math.round((scannedLocation.Radius || 4) + (scannedLocation.Tolerance || 15)),
        adjustedRadius: finalAdjustedRadius,
        distance: finalDistance,
        accuracyLevel: finalCheck?.level || null,
        wasAdjusted: finalCheck?.isAdjusted || false,
        suspicious: suspiciousFlag,
        suspiciousReason: suspiciousReason
      },
      Notes: ''
    });

    playSound('success');

    let successMsg = `${maSelectedEvent.Title || ''} — ${scannedLocation.Name}`;
    if (finalCheck?.isAdjusted) {
      successMsg += `\n\n⚠️ تم توسيع النطاق لـ ${finalAdjustedRadius}م بسبب دقة GPS (${Math.round(finalCheck.accuracy)}م)`;
    }
    if (suspiciousFlag) {
      successMsg += `\n\n🔍 ملاحظة: تم تسجيل العملية للمراجعة`;
    }

    showResult('success', 'تم تسجيل حضورك', successMsg);

  } catch (err) {
    console.error('❌ Process scan error:', err);
    showResult('error', 'خطأ', err.message);
  }
}

async function checkAlreadyRegistered(personId, eventId, occurrenceDate) {
  try {
    const q = query(
      collection(db, COLLECTIONS.ATTENDANCE),
      where('PersonID', '==', personId),
      where('EventID', '==', eventId),
      where('OccurrenceDate', '==', occurrenceDate)
    );
    const snap = await getDocs(q);
    return !snap.empty;
  } catch (e) {
    return false;
  }
}

// ═══════════════════════════════════════════════════════
//   Result Popup
// ═══════════════════════════════════════════════════════

function showResult(type, title, message) {
  if (type === 'error') playSound('error');

  let overlay = document.getElementById('maResultOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'maResultOverlay';
    overlay.className = 'ma-result-overlay';
    document.body.appendChild(overlay);
  }

  const icon = type === 'success' ? '✅' : '❌';
  const btnText = type === 'success' ? 'حسنًا' : 'حاول مرة أخرى';

  overlay.innerHTML = `
    <div class="ma-result-card">
      <div class="ma-result-icon">${icon}</div>
      <div class="ma-result-title ${type}">${escapeHtml(title)}</div>
      <div class="ma-result-message">${escapeHtml(message)}</div>
      <button class="ma-result-btn" onclick="closeResultAndResume()">${btnText}</button>
    </div>
  `;

  if (type === 'success') {
    setTimeout(() => {
      const overlayEl = document.getElementById('maResultOverlay');
      if (overlayEl && overlayEl.parentNode) {
        overlayEl.parentNode.removeChild(overlayEl);
      }
      closeMyAttendanceScanner();
    }, 3000);
  }
}

window.closeResultAndResume = function() {
  const overlay = document.getElementById('maResultOverlay');
  if (overlay && overlay.parentNode) {
    overlay.parentNode.removeChild(overlay);
  }
  resumeScanner();
};

async function resumeScanner() {
  if (maHtml5QrCode && maIsScanning) {
    try { await maHtml5QrCode.resume(); } catch (e) {}
  } else {
    openScanner();
  }
}

window.closeMyAttendanceScanner = async function() {
  if (maHtml5QrCode && maIsScanning) {
    try {
      await maHtml5QrCode.stop();
      maHtml5QrCode.clear();
    } catch (e) {}
  }
  maIsScanning = false;
  maHtml5QrCode = null;

  const view = document.getElementById('maScannerView');
  if (view && view.parentNode) {
    view.parentNode.removeChild(view);
  }
};

// ═══════════════════════════════════════════════════════
//   Sounds
// ═══════════════════════════════════════════════════════

function playSound(type) {
  const enabled = type === 'success'
    ? maSettings.SuccessSound !== false
    : maSettings.ErrorSound !== false;

  if (!enabled) return;

  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.connect(gain);
    gain.connect(ctx.destination);

    if (type === 'success') {
      osc.frequency.setValueAtTime(600, ctx.currentTime);
      osc.frequency.setValueAtTime(900, ctx.currentTime + 0.1);
    } else {
      osc.frequency.setValueAtTime(400, ctx.currentTime);
      osc.frequency.setValueAtTime(200, ctx.currentTime + 0.15);
    }

    osc.type = 'sine';
    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);

    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.3);
  } catch (e) {}
}

// ═══════════════════════════════════════════════════════
//   Time Helpers (Overnight Events Support)
// ═══════════════════════════════════════════════════════

function getEventEndTime(event) {
  if (!event) return '';
  if (event.EndTime) return String(event.EndTime);

  const time = String(event.Time || '00:00');
  const [h, m] = time.split(':').map(Number);

  const totalMinutes = (h || 0) * 60 + (m || 0) + 120;
  const newH = Math.floor(totalMinutes / 60) % 24;
  const newM = totalMinutes % 60;

  return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;
}

function isEventOpenNow(event) {
  if (!event) return false;

  const occurrenceDate = getTodayOccurrence(event);
  if (!occurrenceDate) return false;

  const now = new Date();

  const eventStartTime = event.Time || '00:00';
  const eventEndTime = getEventEndTime(event);

  const [sh, sm] = String(eventStartTime).split(':').map(Number);
  const [eh, em] = String(eventEndTime).split(':').map(Number);

  const startMinutes = (sh || 0) * 60 + (sm || 0);
  const endMinutes = (eh || 0) * 60 + (em || 0);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();

  const openBefore = Number(maSettings.OpenBeforeMinutes || 30);
  const closeAfter = Number(maSettings.CloseAfterMinutes || 15);

  const isOvernight = endMinutes < startMinutes;

  if (isOvernight) {
    const openTime = startMinutes - openBefore;
    const closeTime = endMinutes + closeAfter;

    const inBeforeMidnight = nowMinutes >= openTime && nowMinutes <= 23 * 60 + 59;
    const inAfterMidnight = nowMinutes >= 0 && nowMinutes <= closeTime;

    return inBeforeMidnight || inAfterMidnight;
  } else {
    const openTime = startMinutes - openBefore;
    const closeTime = endMinutes + closeAfter;
    return nowMinutes >= openTime && nowMinutes <= closeTime;
  }
}

function getTodayOccurrence(event) {
  if (!event) return null;

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = formatDateISO(today);
  const type = String(event.Type || 'once').toLowerCase();

  if (type === 'weekly') {
    const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const todayJsDay = today.getDay();
    const startDayName = event.DayOfWeek;
    const endDayName = event.EndDayOfWeek || event.DayOfWeek;

    const startJsDay = days.indexOf(startDayName);
    const endJsDay = days.indexOf(endDayName);

    if (startJsDay === -1) return null;

    if (todayJsDay === startJsDay) return todayStr;

    if (startJsDay !== endJsDay && endJsDay !== -1) {
      const diffFromStart = (todayJsDay - startJsDay + 7) % 7;
      let totalSpan = (endJsDay - startJsDay + 7) % 7;
      if (totalSpan === 0) totalSpan = 7;

      if (diffFromStart > 0 && diffFromStart <= totalSpan) return todayStr;
    }

    return null;
  }

  if (type === 'once') {
    const startDateStr = event.StartDate || event.Date;
    if (!startDateStr) return null;

    const endDateStr = event.EndDate || startDateStr;
    if (todayStr >= startDateStr && todayStr <= endDateStr) return todayStr;
    return null;
  }

  return null;
}

function formatDateISO(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ═══════════════════════════════════════════════════════
//   Cleanup
// ═══════════════════════════════════════════════════════

window.addEventListener('beforeunload', () => {
  stopLocationWatch();
});

// ═══════════════════════════════════════════════════════
//   Expose
// ═══════════════════════════════════════════════════════

window.loadMyAttendancePage = loadMyAttendancePage;
window.stopLocationWatch = stopLocationWatch;
window.requestLocationPermission = requestLocationPermission;
window.openSiteLocationSettings = openSiteLocationSettings;
