// ═══════════════════════════════════════════════════════
//   ⚡ Event Conflict Checker
//   يمنع تسجيل شخص في حدثين متعارضين في نفس اليوم
//   ⚡ محدّث: دعم الأحداث الممتدة لليوم التالي (EndDayOffset)
// ═══════════════════════════════════════════════════════

import {
  collection,
  getDocs,
  query,
  where
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

import { db, COLLECTIONS } from './firebase-config.js';

// ═══════════════════════════════════════════════════════
//   ⚡ Check Conflict
//   @param {string} personId - ID الشخص
//   @param {string} eventId - ID الحدث الجديد
//   @param {string} dateISO - التاريخ (YYYY-MM-DD)
//   @param {Object} eventData - بيانات الحدث الجديد (اختياري)
//   @param {Object} options - { excludeRegistrationId }
//   @returns {Object} { hasConflict, conflicts: [{eventId, eventTitle, time, endTime, date}] }
// ═══════════════════════════════════════════════════════

export async function checkEventConflict(personId, eventId, dateISO, eventData = null, options = {}) {
  if (!personId || !eventId || !dateISO) {
    return { hasConflict: false, conflicts: [] };
  }

  try {
    // ═══ 1️⃣ اجلب الحدث الجديد (لو مش متوفر) ═══
    let newEvent = eventData;
    if (!newEvent) {
      newEvent = await getEvent(eventId);
      if (!newEvent) return { hasConflict: false, conflicts: [] };
    }

    const newStart = timeToMinutes(newEvent.Time || '00:00');
    const newEnd = timeToMinutes(newEvent.EndTime || newEvent.Time || '00:00') || newStart + 120;
    const newEndDayOffset = Number(newEvent.EndDayOffset) || 0;

    // ═══ 2️⃣ اجلب كل تسجيلات الشخص ═══
    const [attendanceSnap, registrationSnap, eventsSnap] = await Promise.all([
      getDocs(query(
        collection(db, COLLECTIONS.ATTENDANCE),
        where('PersonID', '==', personId)
      )).catch(() => ({ docs: [] })),
      getDocs(query(
        collection(db, 'eventRegistrations'),
        where('PersonID', '==', personId)
      )).catch(() => ({ docs: [] })),
      getDocs(collection(db, 'events')).catch(() => ({ docs: [] }))
    ]);

    const allEvents = {};
    eventsSnap.docs.forEach(d => {
      allEvents[d.id] = { id: d.id, ...d.data() };
    });

    const conflicts = [];

    // ═══ 3️⃣ فحص Attendance ═══
    attendanceSnap.docs.forEach(doc => {
      const att = doc.data();
      if (!att.EventID) return;
      if (att.EventID === eventId) return;
      if (options.excludeRegistrationId && doc.id === options.excludeRegistrationId) return;

      const otherEvent = allEvents[att.EventID];
      if (!otherEvent) return;

      const attDate = att.OccurrenceDate || getDateFromScanTime(att.ScanTime);
      if (!attDate) return;

      const conflict = checkTimeConflictWithExtension(
        newStart, newEnd, newEndDayOffset, dateISO,
        otherEvent, attDate
      );

      if (conflict) {
        conflicts.push({
          eventId: otherEvent.id,
          eventTitle: otherEvent.Title || '',
          time: otherEvent.Time || '',
          endTime: otherEvent.EndTime || '',
          date: attDate,
          conflictStart: conflict.conflictStart,
          conflictEnd: conflict.conflictEnd
        });
      }
    });

    // ═══ 4️⃣ فحص Registrations ═══
    registrationSnap.docs.forEach(doc => {
      const reg = doc.data();
      if (!reg.EventID) return;
      if (reg.EventID === eventId) return;
      if (options.excludeRegistrationId && doc.id === options.excludeRegistrationId) return;

      const status = String(reg.Status || '').toLowerCase();
      if (status === 'cancelled' || status === 'rejected') return;

      const otherEvent = allEvents[reg.EventID];
      if (!otherEvent) return;

      // ═══ احسب تاريخ الحدث التاني (لو مش متسجل) ═══
      const otherDate = reg.OccurrenceDate || getEventStartDateForDate(otherEvent, dateISO);
      if (!otherDate) return;

      const conflict = checkTimeConflictWithExtension(
        newStart, newEnd, newEndDayOffset, dateISO,
        otherEvent, otherDate
      );

      if (conflict) {
        conflicts.push({
          eventId: otherEvent.id,
          eventTitle: otherEvent.Title || '',
          time: otherEvent.Time || '',
          endTime: otherEvent.EndTime || '',
          date: otherDate,
          conflictStart: conflict.conflictStart,
          conflictEnd: conflict.conflictEnd
        });
      }
    });

    // ═══ 5️⃣ إزالة التكرار ═══
    const uniqueConflicts = [];
    const seen = new Set();
    conflicts.forEach(c => {
      const key = `${c.eventId}_${c.date}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueConflicts.push(c);
      }
    });

    return {
      hasConflict: uniqueConflicts.length > 0,
      conflicts: uniqueConflicts
    };

  } catch (err) {
    console.error('❌ checkEventConflict error:', err);
    return { hasConflict: false, conflicts: [], error: err.message };
  }
}

// ═══════════════════════════════════════════════════════
//   ⚡ Check Time Conflict with Extension
//   بيحسب التداخل بين حدثين مع دعم الامتداد لليوم التالي
// ═══════════════════════════════════════════════════════

function checkTimeConflictWithExtension(newStart, newEnd, newEndDayOffset, newDateISO, otherEvent, otherDateISO) {
  if (!otherDateISO) return null;

  const otherStart = timeToMinutes(otherEvent.Time || '00:00');
  const otherEnd = timeToMinutes(otherEvent.EndTime || otherEvent.Time || '00:00') || otherStart + 120;
  const otherEndDayOffset = Number(otherEvent.EndDayOffset) || 0;

  // ═══ تحويل كل حدث لـ"فترة" بالدقائق من تاريخ مرجعي (epoch) ═══
  const newStartAbs = dateToMinutes(newDateISO) + newStart;
  const newEndAbs = dateToMinutes(newDateISO) + newEndDayOffset * 1440 + newEnd;

  const otherStartAbs = dateToMinutes(otherDateISO) + otherStart;
  const otherEndAbs = dateToMinutes(otherDateISO) + otherEndDayOffset * 1440 + otherEnd;

  // ═══ فحص التداخل ═══
  if (newStartAbs < otherEndAbs && otherStartAbs < newEndAbs) {
    return {
      conflictStart: Math.max(newStartAbs, otherStartAbs),
      conflictEnd: Math.min(newEndAbs, otherEndAbs)
    };
  }

  return null;
}

// ═══════════════════════════════════════════════════════
//   ⚡ Get Person Day Schedule
// ═══════════════════════════════════════════════════════

export async function getPersonDaySchedule(personId, dateISO) {
  if (!personId || !dateISO) return [];

  try {
    const [attendanceSnap, eventsSnap] = await Promise.all([
      getDocs(query(
        collection(db, COLLECTIONS.ATTENDANCE),
        where('PersonID', '==', personId)
      )).catch(() => ({ docs: [] })),
      getDocs(collection(db, 'events')).catch(() => ({ docs: [] }))
    ]);

    const allEvents = {};
    eventsSnap.docs.forEach(d => {
      allEvents[d.id] = { id: d.id, ...d.data() };
    });

    const schedule = [];

    attendanceSnap.docs.forEach(doc => {
      const att = doc.data();
      if (!att.EventID) return;

      const attDate = att.OccurrenceDate || getDateFromScanTime(att.ScanTime);
      if (attDate !== dateISO) return;

      const event = allEvents[att.EventID];
      if (!event) return;

      schedule.push({
        eventId: att.EventID,
        eventTitle: event.Title || '',
        time: event.Time || '',
        endTime: event.EndTime || '',
        endDayOffset: Number(event.EndDayOffset) || 0,
        method: att.Method || 'scanner'
      });
    });

    return schedule;

  } catch (err) {
    console.error('❌ getPersonDaySchedule error:', err);
    return [];
  }
}

// ═══════════════════════════════════════════════════════
//   ⚡ Show Conflict Alert
// ═══════════════════════════════════════════════════════

export function showConflictAlert(conflicts, newEventTitle = '') {
  if (!conflicts || conflicts.length === 0) return;

  let msg = `⚠️ تعارض في المواعيد!\n\n`;
  msg += `الحدث الجديد: ${newEventTitle}\n\n`;
  msg += `📅 عندك تسجيل في:\n`;

  conflicts.forEach((c, idx) => {
    msg += `\n${idx + 1}. 🎯 ${c.eventTitle}\n`;
    msg += `   🕐 ${c.time} - ${c.endTime}\n`;
    if (c.date) msg += `   📅 ${c.date}\n`;
  });

  msg += `\n⚠️ لا يمكن التسجيل في حدثين متعارضين في نفس اليوم.`;
  msg += `\n\n💡 لو عايز تسجل في الحدث الجديد، لازم تلغي التسجيل القديم أولاً.`;

  alert(msg);
}

// ═══════════════════════════════════════════════════════
//   Helpers
// ═══════════════════════════════════════════════════════

async function getEvent(eventId) {
  try {
    const snap = await getDocs(collection(db, 'events'));
    const doc = snap.docs.find(d => d.id === eventId);
    return doc ? { id: doc.id, ...doc.data() } : null;
  } catch (e) {
    return null;
  }
}

function timeToMinutes(timeStr) {
  if (!timeStr) return 0;
  const [h, m] = String(timeStr).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function dateToMinutes(dateISO) {
  try {
    const d = new Date(dateISO + 'T00:00:00');
    return Math.floor(d.getTime() / (1000 * 60));
  } catch (e) {
    return 0;
  }
}

function hasTimeOverlap(start1, end1, start2, end2) {
  return start1 < end2 && start2 < end1;
}

function getDateFromScanTime(scanTime) {
  if (!scanTime) return '';
  try {
    const d = new Date(scanTime);
    if (isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
  } catch (e) {
    return '';
  }
}

function isEventOnDate(event, dateISO) {
  const type = String(event.Type || 'once').toLowerCase();
  const d = new Date(dateISO + 'T00:00:00');
  const dayName = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getDay()];

  if (type === 'weekly') {
    return event.DayOfWeek === dayName;
  }

  if (type === 'once') {
    return event.Date === dateISO;
  }

  return false;
}

function getEventStartDateForDate(event, referenceDateISO) {
  const type = String(event.Type || 'once').toLowerCase();
  if (type === 'once') return event.Date || referenceDateISO;

  if (type === 'weekly') {
    const refDate = new Date(referenceDateISO + 'T00:00:00');
    const refDayName = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][refDate.getDay()];

    if (event.DayOfWeek === refDayName) return referenceDateISO;

    const targetJsDay = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].indexOf(event.DayOfWeek);
    if (targetJsDay === -1) return null;

    const diff = (refDate.getDay() - targetJsDay + 7) % 7;
    const eventDate = new Date(refDate);
    eventDate.setDate(refDate.getDate() - diff);

    const y = eventDate.getFullYear();
    const m = String(eventDate.getMonth() + 1).padStart(2, '0');
    const dd = String(eventDate.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
  }

  return null;
}

function formatDateISO(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// ═══════════════════════════════════════════════════════
//   Expose to window
// ═══════════════════════════════════════════════════════

window.checkEventConflict = checkEventConflict;
window.getPersonDaySchedule = getPersonDaySchedule;
window.showConflictAlert = showConflictAlert;
